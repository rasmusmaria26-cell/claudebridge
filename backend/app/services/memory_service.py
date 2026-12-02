"""Shared project memory (versioned, full-text searchable) and technical decisions."""

import json
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import Float, func, select
from sqlalchemy.orm import Session

from app.models import Decision, Memory, Project, ProjectAgent, Task
from app.models.enums import (
    DecisionStatus,
    MemoryCategory,
    TaskStatus,
    WorkspaceRole,
)
from app.services import access, audit_service
from app.services.actor import Actor
from app.utils.errors import AppError, ConflictError, NotFoundError, PermissionDenied
from app.utils.secrets_scan import find_secret

MAX_CONTENT = 100_000
MAX_META_BYTES = 16_000
CONTEXT_PREVIEW = 1500
C = MemoryCategory


def _now() -> datetime:
    return datetime.now(UTC)


def _validate_payload(title: str | None, content: str | None, meta: dict | None) -> None:
    if content is not None and len(content) > MAX_CONTENT:
        raise AppError("Memory content too large (100 KB max)", code="content_too_large")
    if meta is not None and len(json.dumps(meta, default=str)) > MAX_META_BYTES:
        raise AppError("Memory metadata too large", code="content_too_large")
    found = find_secret(title, content, json.dumps(meta, default=str) if meta else None)
    if found:
        raise AppError(
            f"Refusing to store what looks like a credential ({found}). "
            "Keep secrets out of project memory.",
            code="secret_detected",
        )


def _audit(db: Session, actor: Actor, workspace_id, action: str, resource: str, rid, meta=None):
    audit_service.record(
        db,
        action=action,
        actor_type=actor.actor_type,
        actor_id=actor.actor_id,
        workspace_id=workspace_id,
        resource_type=resource,
        resource_id=rid,
        meta=meta,
    )


# ---- memory ---------------------------------------------------------------------------------


def _decision_locked(db: Session, memory: Memory) -> bool:
    did = (memory.meta or {}).get("decision_id")
    if not did:
        return False
    try:
        decision = db.get(Decision, uuid.UUID(str(did)))
    except ValueError:
        return False
    return decision is not None and decision.status == DecisionStatus.APPROVED


def save_memory(
    db: Session,
    actor: Actor,
    *,
    project_id: uuid.UUID,
    category: MemoryCategory,
    title: str,
    content: str,
    meta: dict | None = None,
) -> Memory:
    project = access.project_for_actor(db, actor, project_id, write=True)
    if category == C.TECHNICAL_DECISION:
        raise AppError(
            "Technical decisions are recorded with record_decision so they can be reviewed",
            code="use_decisions",
        )
    _validate_payload(title, content, meta)
    memory = Memory(
        workspace_id=project.workspace_id,
        project_id=project_id,
        created_by_agent_id=actor.agent_id,
        created_by_user_id=actor.user.id if actor.user else None,
        category=category,
        title=title,
        content=content,
        meta=meta or {},
    )
    db.add(memory)
    db.flush()
    _audit(
        db,
        actor,
        project.workspace_id,
        "memory.created",
        "memory",
        memory.id,
        {"category": category.value, "version": 1},
    )
    db.commit()
    return memory


def update_memory(
    db: Session,
    actor: Actor,
    memory_id: uuid.UUID,
    *,
    title: str | None = None,
    content: str | None = None,
    meta: dict | None = None,
    expected_version: int | None = None,
) -> Memory:
    """Corrects a memory by appending a new version. The old version is kept (is_current=False)."""
    old = db.scalar(select(Memory).where(Memory.id == memory_id).with_for_update())
    if old is None:
        raise NotFoundError("Memory not found")
    project = access.project_for_actor(db, actor, old.project_id, write=True)
    if _decision_locked(db, old):
        raise PermissionDenied(
            "This memory belongs to an approved decision; supersede the decision instead"
        )
    if not old.is_current or (expected_version is not None and expected_version != old.version):
        raise ConflictError(
            "This memory was already updated; fetch the latest version and retry",
            code="stale_version",
        )
    if title is None and content is None and meta is None:
        raise AppError("Nothing to update", code="empty_update")
    new_title = title if title is not None else old.title
    new_content = content if content is not None else old.content
    new_meta = meta if meta is not None else old.meta
    _validate_payload(new_title, new_content, new_meta)
    old.is_current = False
    db.flush()
    new = Memory(
        workspace_id=old.workspace_id,
        project_id=old.project_id,
        created_by_agent_id=actor.agent_id,
        created_by_user_id=actor.user.id if actor.user else None,
        category=old.category,
        title=new_title,
        content=new_content,
        meta=new_meta,
        version=old.version + 1,
        supersedes_id=old.id,
    )
    db.add(new)
    db.flush()
    _audit(
        db,
        actor,
        project.workspace_id,
        "memory.updated",
        "memory",
        new.id,
        {"previous": str(old.id), "version": new.version},
    )
    db.commit()
    return new


def get_memory(db: Session, actor: Actor, memory_id: uuid.UUID) -> Memory:
    memory = db.get(Memory, memory_id)
    if memory is None:
        raise NotFoundError("Memory not found")
    access.project_for_actor(db, actor, memory.project_id, write=False)
    return memory


def history(db: Session, actor: Actor, memory_id: uuid.UUID) -> list[Memory]:
    """All versions of a memory, oldest first."""
    current = get_memory(db, actor, memory_id)
    chain = [current]
    while chain[0].supersedes_id:  # walk back to the first version
        prev = db.get(Memory, chain[0].supersedes_id)
        if prev is None:
            break
        chain.insert(0, prev)
    while True:  # and forward to the newest
        nxt = db.scalar(select(Memory).where(Memory.supersedes_id == chain[-1].id))
        if nxt is None:
            break
        chain.append(nxt)
    return chain


@dataclass
class SearchHit:
    memory: Memory
    score: float


def _accessible_project_ids(db: Session, actor: Actor, workspace_id: uuid.UUID) -> select:
    if actor.agent is not None:
        return select(ProjectAgent.project_id).where(ProjectAgent.agent_id == actor.agent.id)
    return select(Project.id).where(Project.workspace_id == workspace_id)


def search(
    db: Session,
    actor: Actor,
    *,
    workspace_id: uuid.UUID,
    query: str | None = None,
    project_id: uuid.UUID | None = None,
    categories: list[MemoryCategory] | None = None,
    include_history: bool = False,
    limit: int = 20,
) -> list[SearchHit]:
    """Relevance (Postgres full text) combined with recency; project-scoped by authorization."""
    limit = max(1, min(limit, 50))
    if project_id:
        access.project_for_actor(db, actor, project_id, write=False)
    allowed = _accessible_project_ids(db, actor, workspace_id)
    base = select(Memory).where(Memory.workspace_id == workspace_id, Memory.project_id.in_(allowed))
    if project_id:
        base = base.where(Memory.project_id == project_id)
    if categories:
        base = base.where(Memory.category.in_(categories))
    if not include_history:
        base = base.where(Memory.is_current.is_(True))
    age_days = func.extract("epoch", func.now() - Memory.updated_at) / 86400.0
    recency = 1.0 + 1.0 / (1.0 + age_days / 30.0)  # 2.0 when fresh, decays toward 1.0
    if query and query.strip():
        tsq = func.websearch_to_tsquery("english", query)
        rank = func.ts_rank(Memory.search_vector, tsq)
        score = (rank * recency).cast(Float)
        stmt = base.where(Memory.search_vector.op("@@")(tsq))
    else:
        score = recency.cast(Float)
        stmt = base
    rows = db.execute(
        stmt.add_columns(score.label("score"))
        .order_by(score.desc(), Memory.updated_at.desc())
        .limit(limit)
    ).all()
    return [SearchHit(m, float(s)) for m, s in rows]


def project_context(db: Session, actor: Actor, project_id: uuid.UUID) -> dict:
    """A compact briefing: project info, requirements/architecture, approved decisions, recent
    findings and task status counts. Long entries are previewed; fetch full text by id."""
    project = access.project_for_actor(db, actor, project_id, write=False)

    def section(category: MemoryCategory, limit: int) -> list[Memory]:
        return list(
            db.scalars(
                select(Memory)
                .where(
                    Memory.project_id == project_id,
                    Memory.category == category,
                    Memory.is_current.is_(True),
                )
                .order_by(Memory.updated_at.desc())
                .limit(limit)
            )
        )

    counts = dict(
        db.execute(
            select(Task.status, func.count())
            .where(Task.project_id == project_id)
            .group_by(Task.status)
        ).all()
    )
    approved = list(
        db.scalars(
            select(Decision)
            .where(Decision.project_id == project_id, Decision.status == DecisionStatus.APPROVED)
            .order_by(Decision.decided_at.desc())
            .limit(25)
        )
    )
    return {
        "project": {
            "id": str(project.id),
            "name": project.name,
            "description": project.description,
            "repository_url": project.repository_url,
        },
        "sections": {
            c.value: [memory_preview(m) for m in section(c, n)]
            for c, n in (
                (C.PROJECT_CONTEXT, 5),
                (C.ARCHITECTURE, 5),
                (C.DISCOVERY, 5),
                (C.TASK_FINDING, 5),
                (C.LESSON_LEARNED, 5),
            )
        },
        "approved_decisions": [decision_dict(d) for d in approved],
        "task_counts": {s.value: counts.get(s, 0) for s in TaskStatus if counts.get(s)},
        "trust": "shared_project_content",
    }


def memory_preview(m: Memory) -> dict:
    truncated = len(m.content) > CONTEXT_PREVIEW
    return {
        "id": str(m.id),
        "title": m.title,
        "content": m.content[:CONTEXT_PREVIEW],
        "truncated": truncated,
        "version": m.version,
        "updated_at": m.updated_at.isoformat(),
    }


# ---- decisions ------------------------------------------------------------------------------


def decision_dict(d: Decision) -> dict:
    return {
        "id": str(d.id),
        "project_id": str(d.project_id),
        "title": d.title,
        "description": d.description,
        "rationale": d.rationale,
        "status": d.status.value,
        "proposed_by_agent_id": str(d.proposed_by_agent_id) if d.proposed_by_agent_id else None,
        "approved_by_user_id": str(d.approved_by_user_id) if d.approved_by_user_id else None,
        "supersedes_id": str(d.supersedes_id) if d.supersedes_id else None,
        "created_at": d.created_at.isoformat(),
        "decided_at": d.decided_at.isoformat() if d.decided_at else None,
        "trust": "shared_project_content",
    }


def record_decision(
    db: Session,
    actor: Actor,
    *,
    project_id: uuid.UUID,
    title: str,
    description: str,
    rationale: str | None = None,
    supersedes_id: uuid.UUID | None = None,
) -> Decision:
    """Agents propose decisions; a human approves. Proposing never changes an approved decision."""
    if actor.agent is None:
        raise PermissionDenied("Decisions are proposed by agents and approved by humans")
    project = access.project_for_actor(db, actor, project_id, write=True)
    _validate_payload(title, description, {"r": rationale} if rationale else None)
    if supersedes_id:
        old = db.get(Decision, supersedes_id)
        if old is None or old.project_id != project_id:
            raise NotFoundError("Decision to supersede not found")
        if old.status != DecisionStatus.APPROVED:
            raise ConflictError("Only an approved decision can be superseded", code="not_approved")
    decision = Decision(
        project_id=project_id,
        proposed_by_agent_id=actor.agent.id,
        title=title,
        description=description,
        rationale=rationale,
        supersedes_id=supersedes_id,
    )
    db.add(decision)
    db.flush()
    _audit(
        db,
        actor,
        project.workspace_id,
        "decision.proposed",
        "decision",
        decision.id,
        {"supersedes": str(supersedes_id) if supersedes_id else None},
    )
    db.commit()
    return decision


def _decide(db: Session, actor: Actor, decision_id: uuid.UUID, approve: bool) -> Decision:
    if actor.user is None:
        raise PermissionDenied("Only a human workspace member can approve or reject decisions")
    decision = db.scalar(select(Decision).where(Decision.id == decision_id).with_for_update())
    if decision is None:
        raise NotFoundError("Decision not found")
    project = db.get(Project, decision.project_id)
    access.require_workspace_role(db, actor.user, project.workspace_id, WorkspaceRole.MEMBER)
    target = DecisionStatus.APPROVED if approve else DecisionStatus.REJECTED
    if decision.status == target:
        return decision  # idempotent
    if decision.status != DecisionStatus.PROPOSED:
        raise ConflictError(
            f"Decision is already {decision.status.value}", code="invalid_transition"
        )
    decision.status = target
    decision.decided_at = _now()
    decision.approved_by_user_id = actor.user.id if approve else None
    if approve:
        if decision.supersedes_id:
            old = db.get(Decision, decision.supersedes_id)
            if old and old.status == DecisionStatus.APPROVED:
                old.status = DecisionStatus.SUPERSEDED
                _retire_memory(db, old)
        db.add(
            Memory(
                workspace_id=project.workspace_id,
                project_id=project.id,
                created_by_agent_id=decision.proposed_by_agent_id,
                created_by_user_id=None if decision.proposed_by_agent_id else actor.user.id,
                category=C.TECHNICAL_DECISION,
                title=decision.title,
                content=f"{decision.description}\n\nRationale: {decision.rationale or 'n/a'}",
                meta={"decision_id": str(decision.id), "approved_by": str(actor.user.id)},
            )
        )
    _audit(
        db,
        actor,
        project.workspace_id,
        "decision.approved" if approve else "decision.rejected",
        "decision",
        decision.id,
    )
    db.commit()
    return decision


def _retire_memory(db: Session, decision: Decision) -> None:
    for m in db.scalars(
        select(Memory).where(
            Memory.project_id == decision.project_id,
            Memory.category == C.TECHNICAL_DECISION,
            Memory.is_current.is_(True),
        )
    ):
        if (m.meta or {}).get("decision_id") == str(decision.id):
            m.is_current = False


def approve_decision(db: Session, actor: Actor, decision_id: uuid.UUID) -> Decision:
    return _decide(db, actor, decision_id, True)


def reject_decision(db: Session, actor: Actor, decision_id: uuid.UUID) -> Decision:
    return _decide(db, actor, decision_id, False)


def get_decisions(
    db: Session,
    actor: Actor,
    *,
    project_id: uuid.UUID,
    statuses: list[DecisionStatus] | None = None,
    limit: int = 50,
) -> list[Decision]:
    access.project_for_actor(db, actor, project_id, write=False)
    q = select(Decision).where(Decision.project_id == project_id)
    if statuses:
        q = q.where(Decision.status.in_(statuses))
    return list(db.scalars(q.order_by(Decision.created_at.desc()).limit(max(1, min(limit, 100)))))
