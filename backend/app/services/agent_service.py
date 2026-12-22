import uuid
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import get_settings
from app.core import event_dispatcher
from app.models import Agent, AgentCredential, AuditLog, Host, ProjectAgent, Task, User
from app.models.enums import ActorType, AgentStatus, TaskStatus, WorkspaceRole
from app.services import access, audit_service
from app.utils.errors import AppError, ConflictError, NotFoundError, PermissionDenied
from app.utils.security import generate_opaque_token, hash_token

AGENT_TOKEN_PREFIX = "cbat"
_LAST_USED_THROTTLE = timedelta(seconds=60)


def _now() -> datetime:
    return datetime.now(UTC)


def effective_status(agent: Agent) -> AgentStatus:
    """Stored status, downgraded to offline when heartbeats have stopped."""
    if agent.last_seen_at is None:
        return AgentStatus.OFFLINE
    cutoff = _now() - timedelta(seconds=get_settings().agent_offline_after_seconds)
    return AgentStatus.OFFLINE if agent.last_seen_at < cutoff else agent.status


def _issue_credential(db: Session, agent: Agent) -> str:
    token = generate_opaque_token(AGENT_TOKEN_PREFIX)
    db.add(
        AgentCredential(agent_id=agent.id, token_prefix=token[:12], token_hash=hash_token(token))
    )
    return token


def _revoke_all(db: Session, agent_id: uuid.UUID) -> int:
    result = db.execute(
        update(AgentCredential)
        .where(AgentCredential.agent_id == agent_id, AgentCredential.revoked_at.is_(None))
        .values(revoked_at=_now())
    )
    return result.rowcount


def _check_commander(
    db: Session, workspace_id: uuid.UUID, agent: Agent | None, commander_id: uuid.UUID | None
) -> None:
    """A commander must be another agent of the same workspace, and units are two levels deep."""
    if commander_id is None:
        return
    if agent is not None and commander_id == agent.id:
        raise ConflictError(
            "An agent cannot be its own commander; leave the commander empty instead"
        )
    commander = db.get(Agent, commander_id)
    if commander is None or commander.workspace_id != workspace_id:
        raise NotFoundError("Commander not found")
    if commander.commander_id is not None:
        raise ConflictError("That agent is itself commanded; choose the lead of its unit")
    if agent is not None:
        commands_others = db.scalar(
            select(func.count()).select_from(Agent).where(Agent.commander_id == agent.id)
        )
        if commands_others:
            raise ConflictError(
                "This agent commands other agents; move them to another commander first"
            )


def create_agent(
    db: Session,
    user: User,
    *,
    workspace_id: uuid.UUID,
    name: str,
    role: str,
    description: str | None,
    capabilities: dict,
    commander_id: uuid.UUID | None = None,
    executor: str | None = None,
    host_id: uuid.UUID | None = None,
) -> tuple[Agent, str]:
    """Registers an agent for a user and returns the one-time plaintext credential."""
    access.require_workspace_role(db, user, workspace_id, WorkspaceRole.MEMBER)
    _check_commander(db, workspace_id, None, commander_id)
    if host_id is not None:
        host = db.get(Host, host_id)
        if host is None or host.workspace_id != workspace_id or host.revoked_at is not None:
            raise NotFoundError("Host not found")
        if host.owner_id != user.id:
            raise PermissionDenied("You may only bind agents to your own host")
    agent = Agent(
        workspace_id=workspace_id,
        owner_id=user.id,
        name=name,
        role=role,
        description=description,
        capabilities=capabilities,
        commander_id=commander_id,
        executor=executor,
        host_id=host_id,
    )
    db.add(agent)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise ConflictError("An agent with this name already exists in the workspace") from None
    token = _issue_credential(db, agent)
    audit_service.record(
        db,
        action="agent.registered",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=workspace_id,
        resource_type="agent",
        resource_id=agent.id,
        meta={
            "name": name,
            **({"executor": executor} if executor else {}),
            **({"host_id": str(host_id)} if host_id else {}),
        },
    )
    db.commit()
    return agent, token


def register_subagent(
    db: Session,
    commander: Agent,
    *,
    name: str,
    role: str,
    description: str | None,
    capabilities: dict,
    project_id: uuid.UUID | None,
    executor: str | None = None,
) -> tuple[Agent, str | None, str, str]:
    """A unit's commander registers a new agent under itself.

    Returns ``(agent, token_or_none, hosting_status, reason)``.
    When ``executor`` is specified, selects an owner-matched Host Runner and returns no plaintext
    token (the host mints its own in-memory lane token). If no matching host is active, the agent
    is created as ``unhosted`` without returning a token unless fallback is explicitly enabled.
    Legacy calls without ``executor`` keep returning a one-time token for manual setup.
    """
    settings = get_settings()
    if not settings.agent_self_registration_enabled:
        raise PermissionDenied("This server does not let agents register other agents")
    if commander.commander_id is not None:
        raise PermissionDenied("Only a unit's commander can register sub-agents")
    existing = db.scalar(
        select(func.count()).select_from(Agent).where(Agent.commander_id == commander.id)
    )
    if existing >= settings.max_subagents_per_commander:
        raise ConflictError(
            f"A commander may have at most {settings.max_subagents_per_commander} sub-agents"
        )
    hour_ago = _now() - timedelta(hours=1)
    recent_regs = db.scalar(
        select(func.count())
        .select_from(AuditLog)
        .where(
            AuditLog.action == "agent.registered",
            AuditLog.actor_type == ActorType.AGENT,
            AuditLog.actor_id == commander.id,
            AuditLog.created_at >= hour_ago,
        )
    )
    if recent_regs >= settings.max_subagent_registrations_per_hour:
        raise AppError(
            "Sub-agent registration hourly rate limit exceeded for this commander",
            status_code=429,
            code="rate_limit_exceeded",
        )
    if project_id is not None:
        access.require_agent_project_access(db, commander, project_id)

    host_id: uuid.UUID | None = None
    hosting = "manual"
    reason = ""
    if executor is not None:
        from app.services import host_service

        host, reason = host_service.select_host_for_agent(
            db,
            workspace_id=commander.workspace_id,
            owner_id=commander.owner_id,
            executor=executor,
            project_id=project_id,
        )
        if host is not None:
            host_id = host.id
            hosting = "hosted"
        else:
            hosting = "unhosted"

    agent = Agent(
        workspace_id=commander.workspace_id,
        owner_id=commander.owner_id,
        name=name,
        role=role,
        description=description,
        capabilities=capabilities,
        commander_id=commander.id,
        host_id=host_id,
        executor=executor,
    )
    db.add(agent)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise ConflictError("An agent with this name already exists in the workspace") from None

    token: str | None = None
    if executor is None or (hosting == "unhosted" and settings.subagent_token_fallback_enabled):
        token = _issue_credential(db, agent)

    if project_id is not None:
        db.add(ProjectAgent(project_id=project_id, agent_id=agent.id, permissions={}))
    audit_service.record(
        db,
        action="agent.registered",
        actor_type=ActorType.AGENT,
        actor_id=commander.id,
        workspace_id=agent.workspace_id,
        resource_type="agent",
        resource_id=agent.id,
        meta={
            "name": name,
            "registered_by_commander": str(commander.id),
            "project_id": str(project_id) if project_id else None,
            "executor": executor,
            "hosting": hosting,
            **({"host_id": str(host_id)} if host_id else {}),
        },
    )
    event_dispatcher.notify(
        db, agent.workspace_id, "agent.registered", "agent", agent.id, {"name": name}
    )
    db.commit()
    return agent, token, hosting, reason


def set_commander(
    db: Session, user: User, agent_id: uuid.UUID, commander_id: uuid.UUID | None
) -> Agent:
    """Moves an agent into another commander's unit, or makes it its own commander (None)."""
    agent = _managed_agent(db, user, agent_id)
    _check_commander(db, agent.workspace_id, agent, commander_id)
    previous = agent.commander_id
    agent.commander_id = commander_id
    audit_service.record(
        db,
        action="agent.commander_changed",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=agent.workspace_id,
        resource_type="agent",
        resource_id=agent.id,
        meta={
            "from": str(previous) if previous else None,
            "to": str(commander_id) if commander_id else None,
        },
    )
    event_dispatcher.notify(
        db,
        agent.workspace_id,
        "agent.updated",
        "agent",
        agent.id,
        {"commander_id": str(commander_id) if commander_id else None},
    )
    db.commit()
    return agent


def rotate_credential(db: Session, user: User, agent_id: uuid.UUID) -> tuple[Agent, str]:
    agent = _managed_agent(db, user, agent_id)
    _revoke_all(db, agent.id)
    token = _issue_credential(db, agent)
    audit_service.record(
        db,
        action="agent.credential_rotated",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=agent.workspace_id,
        resource_type="agent",
        resource_id=agent.id,
    )
    db.commit()
    return agent, token


def revoke_credentials(db: Session, user: User, agent_id: uuid.UUID) -> int:
    agent = _managed_agent(db, user, agent_id)
    count = _revoke_all(db, agent.id)
    audit_service.record(
        db,
        action="agent.credential_revoked",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=agent.workspace_id,
        resource_type="agent",
        resource_id=agent.id,
        meta={"revoked": count},
    )
    db.commit()
    return count


def delete_agent(db: Session, user: User, agent_id: uuid.UUID) -> None:
    """Deletes an agent, clears active task assignments back to pending, and records an audit event."""
    agent = _managed_agent(db, user, agent_id)
    # Release incomplete tasks back to pending before ON DELETE SET NULL clears assigned_agent_id.
    db.execute(
        update(Task)
        .where(
            Task.assigned_agent_id == agent.id,
            Task.status.in_([TaskStatus.ASSIGNED, TaskStatus.ACCEPTED, TaskStatus.RUNNING]),
        )
        .values(assigned_agent_id=None, status=TaskStatus.PENDING, started_at=None)
    )
    audit_service.record(
        db,
        action="agent.deleted",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=agent.workspace_id,
        resource_type="agent",
        resource_id=agent.id,
        meta={"name": agent.name},
    )
    event_dispatcher.notify(
        db, agent.workspace_id, "agent.deleted", "agent", agent.id, {"name": agent.name}
    )
    db.delete(agent)
    db.commit()


def _managed_agent(db: Session, user: User, agent_id: uuid.UUID) -> Agent:
    agent = db.get(Agent, agent_id)
    # Hide agents in workspaces the user cannot see.
    if agent is None or access.user_role(db, user, agent.workspace_id) is None:
        from app.utils.errors import NotFoundError

        raise NotFoundError("Agent not found")
    if not access.can_manage_agent(db, user, agent):
        raise PermissionDenied("Only the agent owner or a workspace admin can do this")
    return agent


def authenticate_token(db: Session, token: str) -> Agent | None:
    """Resolves a plaintext agent token to its agent, or None if unknown/revoked/expired."""
    cred = db.scalar(select(AgentCredential).where(AgentCredential.token_hash == hash_token(token)))
    if cred is None or cred.revoked_at is not None:
        return None
    if cred.expires_at is not None and cred.expires_at <= _now():
        return None
    if cred.last_used_at is None or _now() - cred.last_used_at > _LAST_USED_THROTTLE:
        cred.last_used_at = _now()
        db.commit()
    return db.get(Agent, cred.agent_id)


def update_profile(
    db: Session,
    agent: Agent,
    *,
    name: str | None,
    role: str | None,
    capabilities: dict | None,
    runner_version: str | None,
) -> Agent:
    """Lets the authenticated agent describe itself (MCP `register_agent`)."""
    if name:
        agent.name = name
    if role:
        agent.role = role
    if capabilities is not None:
        agent.capabilities = capabilities
    if runner_version:
        agent.runner_version = runner_version
    agent.last_seen_at = _now()
    if agent.status == AgentStatus.OFFLINE:
        agent.status = AgentStatus.ONLINE
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise ConflictError("An agent with this name already exists in the workspace") from None
    audit_service.record(
        db,
        action="agent.profile_updated",
        actor_type=ActorType.AGENT,
        actor_id=agent.id,
        workspace_id=agent.workspace_id,
        resource_type="agent",
        resource_id=agent.id,
    )
    db.commit()
    return agent


def heartbeat(
    db: Session,
    agent: Agent,
    *,
    status: AgentStatus,
    runner_version: str | None,
    health: dict,
) -> Agent:
    # status=offline is the runner's graceful-shutdown signal: the agent is marked offline at once
    # instead of waiting for the heartbeat timeout.
    agent.status = status
    agent.last_seen_at = _now()
    agent.runner_health = health
    if runner_version:
        agent.runner_version = runner_version
    event_dispatcher.notify(
        db, agent.workspace_id, "agent.heartbeat", "agent", agent.id, {"status": status.value}
    )
    db.commit()
    return agent


def set_status(
    db: Session, agent: Agent, status: AgentStatus, actor_type: ActorType, actor_id
) -> Agent:
    agent.status = status
    if status != AgentStatus.OFFLINE:
        agent.last_seen_at = _now()
    audit_service.record(
        db,
        action="agent.status_changed",
        actor_type=actor_type,
        actor_id=actor_id,
        workspace_id=agent.workspace_id,
        resource_type="agent",
        resource_id=agent.id,
        meta={"status": status.value},
    )
    db.commit()
    return agent


def list_agents(db: Session, workspace_id: uuid.UUID) -> list[Agent]:
    return list(
        db.scalars(select(Agent).where(Agent.workspace_id == workspace_id).order_by(Agent.name))
    )


def owner_names(db: Session, agents: Sequence[Agent]) -> dict[uuid.UUID, str]:
    """Display names (never emails) of the agents' owners, in one query for the whole list."""
    ids = {a.owner_id for a in agents}
    if not ids:
        return {}
    rows = db.execute(select(User.id, User.display_name).where(User.id.in_(ids)))
    return {uid: name for uid, name in rows}


def get_agent(db: Session, workspace_id: uuid.UUID, agent_id: uuid.UUID) -> Agent:
    return access.get_agent_in_workspace(db, agent_id, workspace_id)


def current_tasks(db: Session, agent_ids: list[uuid.UUID]) -> dict[uuid.UUID, Task]:
    """The task each agent is working on right now (running first, then accepted)."""
    if not agent_ids:
        return {}
    rows = db.scalars(
        select(Task)
        .where(
            Task.assigned_agent_id.in_(agent_ids),
            Task.status.in_([TaskStatus.RUNNING, TaskStatus.ACCEPTED]),
        )
        .order_by(Task.started_at.desc().nullslast(), Task.created_at.desc())
    )
    out: dict[uuid.UUID, Task] = {}
    for task in rows:
        current = out.get(task.assigned_agent_id)
        if current is None or (
            current.status != TaskStatus.RUNNING and task.status == TaskStatus.RUNNING
        ):
            out[task.assigned_agent_id] = task
    return out
