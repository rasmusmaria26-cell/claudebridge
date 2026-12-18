"""Read endpoints that feed the web dashboard (all authorized per workspace/project)."""

import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

from fastapi import APIRouter, Query
from pydantic import BaseModel
from sqlalchemy import and_, func, or_, select

from app.api.deps import AnyPrincipal, DbSession, resolve_workspace_id
from app.config import get_settings
from app.models import (
    Agent,
    Approval,
    AuditLog,
    Message,
    Project,
    ProjectAgent,
    Task,
    Workflow,
)
from app.models.enums import (
    AgentStatus,
    ApprovalStatus,
    ProjectStatus,
    TaskStatus,
    WorkflowStatus,
)
from app.schemas.messages import MessageOut, MessagePage
from app.services import access, channel_service
from app.services.actor import Actor
from app.services.presenters import agent_out
from app.utils.errors import NotFoundError, PermissionDenied
from app.utils.pagination import decode_cursor, encode_cursor

router = APIRouter(tags=["dashboard"])


def _user_workspace(db, principal, workspace_id):
    """Dashboard data is for humans; agents have their own scoped APIs."""
    if principal.user is None:
        raise PermissionDenied("This endpoint requires a user token")
    return resolve_workspace_id(db, principal, workspace_id)


class AgentCounts(BaseModel):
    total: int
    online: int
    busy: int
    idle: int
    error: int
    offline: int


class Overview(BaseModel):
    agents: AgentCounts
    active_projects: int
    tasks_by_status: dict[str, int]
    running_tasks: int
    pending_approvals: int
    running_workflows: int
    messages_last_24h: int


@router.get("/overview", response_model=Overview)
def overview(
    principal: AnyPrincipal, db: DbSession, workspace_id: uuid.UUID | None = None
) -> Overview:
    ws = _user_workspace(db, principal, workspace_id)
    # Agent counts in SQL: same rule as agent_service.effective_status (never seen or silent for
    # longer than the offline window counts as offline, whatever status it last reported).
    cutoff = datetime.now(UTC) - timedelta(seconds=get_settings().agent_offline_after_seconds)
    silent = or_(Agent.last_seen_at.is_(None), Agent.last_seen_at < cutoff)
    counts = {s.value: 0 for s in AgentStatus}
    for is_silent, stored, n in db.execute(
        select(silent, Agent.status, func.count())
        .where(Agent.workspace_id == ws)
        .group_by(silent, Agent.status)
    ):
        counts[(AgentStatus.OFFLINE if is_silent else stored).value] += n
    by_status = dict(
        db.execute(
            select(Task.status, func.count())
            .join(Project, Project.id == Task.project_id)
            .where(Project.workspace_id == ws)
            .group_by(Task.status)
        ).all()
    )
    since = datetime.now(UTC) - timedelta(hours=24)
    active_projects, pending_approvals, running_workflows, messages_24h = db.execute(
        select(
            select(func.count())
            .select_from(Project)
            .where(Project.workspace_id == ws, Project.status == ProjectStatus.ACTIVE)
            .scalar_subquery(),
            select(func.count())
            .select_from(Approval)
            .where(Approval.workspace_id == ws, Approval.status == ApprovalStatus.PENDING)
            .scalar_subquery(),
            select(func.count())
            .select_from(Workflow)
            .where(Workflow.workspace_id == ws, Workflow.status == WorkflowStatus.RUNNING)
            .scalar_subquery(),
            select(func.count())
            .select_from(Message)
            .where(
                Message.workspace_id == ws,
                Message.channel_id.is_(None),  # agent mail; chat has its own counts
                Message.created_at >= since,
            )
            .scalar_subquery(),
        )
    ).one()
    return Overview(
        agents=AgentCounts(total=sum(counts.values()), **counts),
        active_projects=active_projects,
        tasks_by_status={s.value: n for s, n in by_status.items()},
        running_tasks=by_status.get(TaskStatus.RUNNING, 0),
        pending_approvals=pending_approvals,
        running_workflows=running_workflows,
        messages_last_24h=messages_24h,
    )


class ActivityItem(BaseModel):
    id: uuid.UUID
    action: str
    actor_type: str
    actor_id: uuid.UUID | None
    resource_type: str | None
    resource_id: uuid.UUID | None
    metadata: dict[str, Any]
    created_at: datetime


class ActivityPage(BaseModel):
    items: list[ActivityItem]
    next_cursor: str | None


@router.get("/activity", response_model=ActivityPage)
def activity(
    principal: AnyPrincipal,
    db: DbSession,
    workspace_id: uuid.UUID | None = None,
    resource_type: str | None = None,
    action_prefix: str | None = Query(default=None, max_length=50),
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: str | None = None,
) -> ActivityPage:
    """Audit trail (agent activity, task events, messages, workflow transitions, errors)."""
    ws = _user_workspace(db, principal, workspace_id)
    q = select(AuditLog).where(AuditLog.workspace_id == ws)
    # Private groups and DMs stay private: their audit rows (who, when, which channel) are only
    # listed to participants, like the conversation itself.
    q = q.where(
        or_(
            AuditLog.resource_type.is_distinct_from("channel"),
            AuditLog.resource_id.in_(
                channel_service.visible_channel_ids(Actor(user=principal.user), ws)
            ),
        )
    )
    if resource_type:
        q = q.where(AuditLog.resource_type == resource_type)
    if action_prefix:
        escaped = action_prefix.replace("%", r"\%").replace("_", r"\_")
        q = q.where(AuditLog.action.like(f"{escaped}%", escape="\\"))
    if cursor:
        ts, rid = decode_cursor(cursor)
        q = q.where(
            or_(AuditLog.created_at < ts, and_(AuditLog.created_at == ts, AuditLog.id < rid))
        )
    rows = list(
        db.scalars(q.order_by(AuditLog.created_at.desc(), AuditLog.id.desc()).limit(limit + 1))
    )
    more = len(rows) > limit
    rows = rows[:limit]
    items = [
        ActivityItem(
            id=r.id,
            action=r.action,
            actor_type=r.actor_type.value,
            actor_id=r.actor_id,
            resource_type=r.resource_type,
            resource_id=r.resource_id,
            metadata=r.meta or {},
            created_at=r.created_at,
        )
        for r in rows
    ]
    return ActivityPage(
        items=items, next_cursor=encode_cursor(rows[-1].created_at, rows[-1].id) if more else None
    )


@router.get("/messages", response_model=MessagePage)
def workspace_messages(
    principal: AnyPrincipal,
    db: DbSession,
    workspace_id: uuid.UUID | None = None,
    agent_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: str | None = None,
) -> MessagePage:
    """Message monitoring for humans. (Agents read their own mail through /messages/inbox.)"""
    ws = _user_workspace(db, principal, workspace_id)
    # Team chat (channels, groups, DMs) has its own visibility rules and is read through /channels.
    q = select(Message).where(Message.workspace_id == ws, Message.channel_id.is_(None))
    if agent_id:
        q = q.where(or_(Message.sender_agent_id == agent_id, Message.receiver_agent_id == agent_id))
    if project_id:
        q = q.where(Message.project_id == project_id)
    if cursor:
        ts, mid = decode_cursor(cursor)
        q = q.where(or_(Message.created_at < ts, and_(Message.created_at == ts, Message.id < mid)))
    rows = list(
        db.scalars(q.order_by(Message.created_at.desc(), Message.id.desc()).limit(limit + 1))
    )
    more = len(rows) > limit
    rows = rows[:limit]
    return MessagePage(
        items=[MessageOut.model_validate(m) for m in rows],
        next_cursor=encode_cursor(rows[-1].created_at, rows[-1].id) if more else None,
    )


class MemberOut(BaseModel):
    agent: Any
    permissions: dict[str, Any]


@router.get("/projects/{project_id}/members")
def project_members(project_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> list[dict]:
    """Agents on a project with their per-project permissions (e.g. can_review)."""
    project = db.get(Project, project_id)
    if project is None:
        raise NotFoundError("Project not found")
    if principal.agent is not None:
        access.require_agent_project_access(db, principal.agent, project_id)
    else:
        access.require_workspace_role(db, principal.user, project.workspace_id)
    rows = db.execute(
        select(Agent, ProjectAgent.permissions)
        .join(ProjectAgent, ProjectAgent.agent_id == Agent.id)
        .where(ProjectAgent.project_id == project_id)
        .order_by(Agent.name)
    ).all()
    return [
        {"agent": agent_out(a).model_dump(mode="json"), "permissions": perms or {}}
        for a, perms in rows
    ]
