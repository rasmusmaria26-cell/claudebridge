"""Workflow commands/queries with authorization. Orchestration logic is in core/workflow_engine."""

import logging
import uuid
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core import workflow_engine as engine
from app.database.session import SessionLocal
from app.models import Approval, Task, Workflow, WorkflowStep
from app.models.enums import WorkflowStatus, WorkspaceRole
from app.schemas.workflows import StepDef
from app.services import access, audit_service
from app.services.actor import Actor
from app.utils.errors import AppError, ConflictError, NotFoundError, PermissionDenied

log = logging.getLogger("claudebridge.workflows")
WS = WorkflowStatus


def _audit(db: Session, actor: Actor | None, wf: Workflow, action: str, meta: dict | None = None):
    audit_service.record(
        db,
        action=action,
        actor_type=actor.actor_type if actor else _system(),
        actor_id=actor.actor_id if actor else None,
        workspace_id=wf.workspace_id,
        resource_type="workflow",
        resource_id=wf.id,
        meta=meta,
    )


def _system():
    from app.models.enums import ActorType

    return ActorType.SYSTEM


def _can_manage(db: Session, actor: Actor, wf: Workflow) -> bool:
    if actor.agent is not None:
        return wf.created_by_agent_id == actor.agent.id
    role = access.user_role(db, actor.user, wf.workspace_id)
    return role is not None and role != WorkspaceRole.VIEWER


def _load(db: Session, actor: Actor, workflow_id: uuid.UUID, *, lock: bool = False) -> Workflow:
    wf = engine.lock_workflow(db, workflow_id) if lock else db.get(Workflow, workflow_id)
    if wf is None:
        raise NotFoundError("Workflow not found")
    access.project_for_actor(db, actor, wf.project_id, write=False)
    return wf


def create_workflow(
    db: Session,
    actor: Actor,
    *,
    project_id: uuid.UUID,
    name: str,
    steps: list[StepDef],
    description: str | None = None,
    sequential: bool = False,
    on_failure=None,
    auto_approve: bool = False,
    budget_usd: Decimal | None = None,
) -> Workflow:
    project = access.project_for_actor(db, actor, project_id, write=True)
    keys = [s.key for s in steps]
    if len(set(keys)) != len(keys):
        raise AppError("Step keys must be unique", code="invalid_workflow")
    deps: dict[str, list[str]] = {}
    for i, s in enumerate(steps):
        d = list(dict.fromkeys(s.depends_on))
        if sequential and i > 0 and keys[i - 1] not in d:
            d.append(keys[i - 1])
        deps[s.key] = d
    problem = engine.validate_graph(keys, deps)
    if problem:
        raise AppError(problem, code="invalid_workflow")
    if budget_usd is not None:
        for s in steps:
            if s.max_budget_usd is None:
                raise AppError(
                    f"Workflow has a budget, so step '{s.key}' needs max_budget_usd",
                    code="invalid_workflow",
                )
            if s.max_budget_usd > budget_usd:
                raise AppError(
                    f"Step '{s.key}' budget exceeds the workflow budget", code="invalid_workflow"
                )
    for s in steps:
        if s.assigned_agent_id:
            agent = access.get_agent_in_workspace(db, s.assigned_agent_id, project.workspace_id)
            if not access.agent_in_project(db, agent.id, project_id):
                raise PermissionDenied(f"Agent for step '{s.key}' is not a member of this project")
    wf = Workflow(
        workspace_id=project.workspace_id,
        project_id=project_id,
        name=name,
        description=description,
        auto_approve=auto_approve,
        budget_usd=budget_usd,
        created_by_agent_id=actor.agent_id,
        created_by_user_id=actor.user.id if actor.user else None,
    )
    if on_failure is not None:
        wf.on_failure = on_failure
    db.add(wf)
    db.flush()
    for i, s in enumerate(steps):
        db.add(
            WorkflowStep(
                workflow_id=wf.id,
                key=s.key,
                position=i,
                title=s.title,
                description=s.description,
                acceptance_criteria=s.acceptance_criteria,
                depends_on=deps[s.key],
                assigned_agent_id=s.assigned_agent_id,
                requires_approval=s.requires_approval,
                timeout_seconds=s.timeout_seconds,
                max_turns=s.max_turns,
                max_budget_usd=s.max_budget_usd,
                max_retries=s.max_retries,
            )
        )
    _audit(db, actor, wf, "workflow.created", {"steps": len(steps)})
    db.commit()
    return wf


def execute_workflow(db: Session, actor: Actor, workflow_id: uuid.UUID) -> Workflow:
    wf = _load(db, actor, workflow_id, lock=True)
    if not _can_manage(db, actor, wf):
        raise PermissionDenied("Only the workflow creator or a workspace member can run it")
    if wf.status == WS.RUNNING:
        engine.advance(db, wf)  # idempotent: re-running just re-evaluates
        db.commit()
        return wf
    if wf.status == WS.PAUSED:
        raise ConflictError("Workflow is paused; resume it instead", code="invalid_transition")
    if wf.status != WS.DRAFT:
        raise ConflictError(f"Workflow is already {wf.status.value}", code="invalid_transition")
    engine.start(db, wf)
    engine.advance(db, wf)
    _audit(db, actor, wf, "workflow.started")
    db.commit()
    return wf


def resume_workflow(
    db: Session, actor: Actor, workflow_id: uuid.UUID, budget_usd: Decimal | None = None
) -> Workflow:
    wf = _load(db, actor, workflow_id, lock=True)
    if not _can_manage(db, actor, wf):
        raise PermissionDenied("Only the workflow creator or a workspace member can resume it")
    if wf.status != WS.PAUSED:
        raise ConflictError("Only paused workflows can be resumed", code="invalid_transition")
    if budget_usd is not None:
        if actor.user is None:
            raise PermissionDenied("Only a human can change a workflow budget")
        wf.budget_usd = budget_usd
    wf.status = WS.RUNNING
    wf.status_reason = None
    engine.advance(db, wf)
    _audit(db, actor, wf, "workflow.resumed", {"budget": str(wf.budget_usd)})
    db.commit()
    return wf


def cancel_workflow(
    db: Session, actor: Actor, workflow_id: uuid.UUID, reason: str | None = None
) -> Workflow:
    wf = _load(db, actor, workflow_id, lock=True)
    if not _can_manage(db, actor, wf):
        raise PermissionDenied("Only the workflow creator or a workspace member can cancel it")
    if wf.status == WS.CANCELLED:
        return wf  # idempotent
    if wf.status in (WS.COMPLETED, WS.FAILED):
        raise ConflictError(f"Workflow is already {wf.status.value}", code="invalid_transition")
    engine.cancel(db, wf, reason or "cancelled by user")
    _audit(db, actor, wf, "workflow.cancelled", {"reason": reason})
    db.commit()
    return wf


def get_workflow(db: Session, actor: Actor, workflow_id: uuid.UUID) -> Workflow:
    return _load(db, actor, workflow_id)


def status_view(db: Session, wf: Workflow) -> tuple[list[dict], dict[str, int]]:
    out = []
    counts: dict[str, int] = {}
    for step in engine.load_steps(db, wf):
        task = db.get(Task, step.task_id) if step.task_id else None
        approval = db.get(Approval, step.approval_id) if step.approval_id else None
        out.append(
            {
                "step": step,
                "task_status": task.status if task else None,
                "approval_status": approval.status if approval else None,
            }
        )
        counts[step.status.value] = counts.get(step.status.value, 0) + 1
    return out, counts


def list_workflows(
    db: Session,
    actor: Actor,
    *,
    workspace_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
    statuses: list[WorkflowStatus] | None = None,
    limit: int = 50,
) -> list[Workflow]:
    q = select(Workflow).where(Workflow.workspace_id == workspace_id)
    if actor.agent is not None:
        from app.models import ProjectAgent

        q = q.where(
            Workflow.project_id.in_(
                select(ProjectAgent.project_id).where(ProjectAgent.agent_id == actor.agent.id)
            )
        )
    if project_id:
        access.project_for_actor(db, actor, project_id, write=False)
        q = q.where(Workflow.project_id == project_id)
    if statuses:
        q = q.where(Workflow.status.in_(statuses))
    return list(db.scalars(q.order_by(Workflow.created_at.desc()).limit(max(1, min(limit, 100)))))


# ---- triggers -------------------------------------------------------------------------------


def advance_workflow(db: Session, workflow_id: uuid.UUID) -> bool:
    """Advances one workflow in its own transaction (system action, no actor)."""
    wf = engine.lock_workflow(db, workflow_id, skip_locked=True)
    if wf is None:
        db.rollback()
        return False
    changed = engine.advance(db, wf)
    if changed:
        _audit(db, None, wf, "workflow.advanced", {"status": wf.status.value})
    db.commit()
    return changed


def advance_for_task(task_id: uuid.UUID, db: Session | None = None) -> bool:
    """Call after a task reaches a state that may unlock the workflow (completed, failed,
    cancelled, submitted). A no-op for tasks that are not part of a workflow. Never raises:
    the periodic tick is the safety net."""
    own = db is None
    session = SessionLocal() if own else db
    try:
        wf_id = session.scalar(
            select(WorkflowStep.workflow_id).where(WorkflowStep.task_id == task_id)
        )
        if wf_id is None:
            return False
        return advance_workflow(session, wf_id)
    except Exception:
        session.rollback()
        log.exception("advance_for_task failed for task %s", task_id)
        return False
    finally:
        if own:
            session.close()


def advance_for_approval(db: Session, approval_id: uuid.UUID) -> bool:
    wf_id = db.scalar(
        select(WorkflowStep.workflow_id).where(WorkflowStep.approval_id == approval_id)
    )
    return advance_workflow(db, wf_id) if wf_id else False


def tick_once(db: Session | None = None) -> int:
    """Advances every running workflow. Used by the periodic tick and at startup (recovery)."""
    own = db is None
    session = SessionLocal() if own else db
    advanced = 0
    try:
        ids = list(session.scalars(select(Workflow.id).where(Workflow.status == WS.RUNNING)))
        session.rollback()
        for wf_id in ids:
            try:
                if advance_workflow(session, wf_id):
                    advanced += 1
            except Exception:
                session.rollback()
                log.exception("workflow %s failed to advance", wf_id)
        return advanced
    finally:
        if own:
            session.close()
