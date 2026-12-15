"""Host runner registry, presence, sub-agent placement, and in-memory token minting."""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import get_settings
from app.core import event_dispatcher
from app.models import Agent, AgentCredential, Host, ProjectAgent, User
from app.models.enums import ActorType, WorkspaceRole
from app.schemas.hosts import HostOut
from app.services import access, audit_service
from app.utils.errors import ConflictError, NotFoundError, PermissionDenied
from app.utils.security import generate_opaque_token, hash_token

HOST_TOKEN_PREFIX = "cbht"
_LAST_SEEN_THROTTLE = timedelta(seconds=30)


def _now() -> datetime:
    return datetime.now(UTC)


def effective_host_status(host: Host) -> str:
    if host.revoked_at is not None:
        return "revoked"
    if host.last_seen_at is None:
        return "offline"
    cutoff = _now() - timedelta(seconds=get_settings().agent_offline_after_seconds)
    return "offline" if host.last_seen_at < cutoff else "online"


def host_out(host: Host) -> HostOut:
    return HostOut(
        id=host.id,
        workspace_id=host.workspace_id,
        owner_id=host.owner_id,
        name=host.name,
        status=effective_host_status(host),  # type: ignore[arg-type]
        installed_executors=list(host.installed_executors or []),
        configured_project_ids=list(host.configured_project_ids or []),
        runner_version=host.runner_version,
        last_seen_at=host.last_seen_at,
        created_at=host.created_at,
    )


def create_host(db: Session, user: User, *, workspace_id: uuid.UUID, name: str) -> tuple[Host, str]:
    access.require_workspace_role(db, user, workspace_id, WorkspaceRole.MEMBER)
    token = generate_opaque_token(HOST_TOKEN_PREFIX)
    host = Host(
        workspace_id=workspace_id,
        owner_id=user.id,
        name=name.strip(),
        token_prefix=token[:12],
        token_hash=hash_token(token),
    )
    db.add(host)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise ConflictError("A host with this name already exists for you here") from None
    audit_service.record(
        db,
        action="host.registered",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=workspace_id,
        resource_type="host",
        resource_id=host.id,
        meta={"name": host.name},
    )
    db.commit()
    return host, token


def list_hosts(db: Session, workspace_id: uuid.UUID) -> list[Host]:
    return list(
        db.scalars(
            select(Host)
            .where(Host.workspace_id == workspace_id, Host.revoked_at.is_(None))
            .order_by(Host.created_at.desc())
        )
    )


def get_host(db: Session, workspace_id: uuid.UUID, host_id: uuid.UUID) -> Host:
    host = db.get(Host, host_id)
    if host is None or host.workspace_id != workspace_id or host.revoked_at is not None:
        raise NotFoundError("Host not found")
    return host


def revoke_host(db: Session, user: User, host_id: uuid.UUID) -> Host:
    host = db.get(Host, host_id)
    if host is None:
        raise NotFoundError("Host not found")
    role = access.require_workspace_role(db, user, host.workspace_id, WorkspaceRole.MEMBER)
    if host.owner_id != user.id and role not in (WorkspaceRole.OWNER, WorkspaceRole.ADMIN):
        raise PermissionDenied("Only the host owner or an admin can revoke this host")
    if host.revoked_at is None:
        host.revoked_at = _now()
        db.execute(update(Agent).where(Agent.host_id == host.id).values(host_id=None))
        audit_service.record(
            db,
            action="host.revoked",
            actor_type=ActorType.USER,
            actor_id=user.id,
            workspace_id=host.workspace_id,
            resource_type="host",
            resource_id=host.id,
            meta={"name": host.name},
        )
        db.commit()
    return host


def authenticate_host_token(db: Session, token: str) -> Host | None:
    if not token or not token.startswith(f"{HOST_TOKEN_PREFIX}_"):
        return None
    host = db.scalar(
        select(Host).where(Host.token_hash == hash_token(token), Host.revoked_at.is_(None))
    )
    if host is None:
        return None
    now = _now()
    if host.last_seen_at is None or now - host.last_seen_at > _LAST_SEEN_THROTTLE:
        host.last_seen_at = now
        db.commit()
    return host


def _host_fits(host: Host, *, executor: str, project_id: uuid.UUID | None) -> tuple[bool, str]:
    if effective_host_status(host) != "online":
        return False, "host is offline"
    if executor not in (host.installed_executors or []):
        return False, f"no host of yours reports {executor}"
    if project_id is not None and str(project_id) not in (host.configured_project_ids or []):
        return False, "no host of yours has this project configured"
    return True, ""


def select_host_for_agent(
    db: Session,
    *,
    workspace_id: uuid.UUID,
    owner_id: uuid.UUID,
    executor: str,
    project_id: uuid.UUID | None,
) -> tuple[Host | None, str]:
    """ORCA-style placement: owner's hosts sorted by most recent heartbeat; first match wins."""
    hosts = list(
        db.scalars(
            select(Host)
            .where(
                Host.workspace_id == workspace_id,
                Host.owner_id == owner_id,
                Host.revoked_at.is_(None),
            )
            .order_by(Host.last_seen_at.desc().nulls_last(), Host.created_at.desc())
        )
    )
    if not hosts:
        return None, "you have no registered host in this workspace"
    saw_tool = False
    for h in hosts:
        if effective_host_status(h) != "online":
            continue
        if executor in (h.installed_executors or []):
            saw_tool = True
            if project_id is None or str(project_id) in (h.configured_project_ids or []):
                return h, ""
    if saw_tool and project_id is not None:
        return None, "no active host of yours has this project configured"
    return None, f"no active host of yours reports {executor}"


def adopt_unhosted_agents(db: Session, host: Host) -> list[Agent]:
    """Binds matching unhosted agents of the same owner when this host comes online."""
    tools = set(host.installed_executors or [])
    if not tools or host.revoked_at is not None:
        return []
    projects = set(host.configured_project_ids or [])
    unhosted = list(
        db.scalars(
            select(Agent).where(
                Agent.workspace_id == host.workspace_id,
                Agent.owner_id == host.owner_id,
                Agent.host_id.is_(None),
                Agent.executor.in_(tools),
            )
        )
    )
    adopted: list[Agent] = []
    for agent in unhosted:
        agent_projects = {
            str(pid)
            for pid in db.scalars(
                select(ProjectAgent.project_id).where(ProjectAgent.agent_id == agent.id)
            )
        }
        if agent_projects and not (agent_projects & projects):
            continue
        agent.host_id = host.id
        adopted.append(agent)
    return adopted


def host_heartbeat(
    db: Session,
    host: Host,
    *,
    installed_executors: list[str],
    configured_project_ids: list[uuid.UUID],
    runner_version: str | None,
) -> tuple[Host, list[Agent]]:
    host.installed_executors = sorted(set(installed_executors))
    host.configured_project_ids = sorted({str(pid) for pid in configured_project_ids})
    if runner_version:
        host.runner_version = runner_version
    host.last_seen_at = _now()
    adopted = adopt_unhosted_agents(db, host)
    for agent in adopted:
        audit_service.record(
            db,
            action="agent.adopted_by_host",
            actor_type=ActorType.SYSTEM,
            actor_id=host.id,
            workspace_id=host.workspace_id,
            resource_type="agent",
            resource_id=agent.id,
            meta={"host_id": str(host.id), "host_name": host.name, "executor": agent.executor},
        )
    event_dispatcher.notify(
        db,
        host.workspace_id,
        "host.heartbeat",
        "host",
        host.id,
        {"installed_executors": host.installed_executors},
    )
    db.commit()
    return host, adopted


def list_hosted_agents(db: Session, host: Host) -> list[tuple[Agent, list[uuid.UUID]]]:
    agents = list(
        db.scalars(
            select(Agent)
            .where(
                Agent.workspace_id == host.workspace_id,
                Agent.owner_id == host.owner_id,
                Agent.host_id == host.id,
            )
            .order_by(Agent.created_at.asc())
        )
    )
    out: list[tuple[Agent, list[uuid.UUID]]] = []
    for a in agents:
        pids = list(
            db.scalars(select(ProjectAgent.project_id).where(ProjectAgent.agent_id == a.id))
        )
        out.append((a, pids))
    return out


def mint_hosted_agent_token(db: Session, host: Host, agent_id: uuid.UUID) -> tuple[Agent, str]:
    """Issues a fresh per-agent credential directly to the owning Host Runner over TLS."""
    agent = db.get(Agent, agent_id)
    if (
        agent is None
        or agent.workspace_id != host.workspace_id
        or agent.owner_id != host.owner_id
        or agent.host_id != host.id
    ):
        raise NotFoundError("Hosted agent not found on this host")
    db.execute(
        update(AgentCredential)
        .where(AgentCredential.agent_id == agent.id, AgentCredential.revoked_at.is_(None))
        .values(revoked_at=_now())
    )
    token = generate_opaque_token("cbat")
    db.add(
        AgentCredential(agent_id=agent.id, token_prefix=token[:12], token_hash=hash_token(token))
    )
    audit_service.record(
        db,
        action="agent.host_token_minted",
        actor_type=ActorType.SYSTEM,
        actor_id=host.id,
        workspace_id=host.workspace_id,
        resource_type="agent",
        resource_id=agent.id,
        meta={"host_id": str(host.id), "host_name": host.name},
    )
    db.commit()
    return agent, token
