import uuid
from typing import Annotated

from fastapi import APIRouter, Query, Response, status

from app.api.deps import AnyPrincipal, CurrentAgent, CurrentUser, DbSession, resolve_workspace_id
from app.models import Agent
from app.models.enums import ActorType
from app.schemas.agents import (
    AgentOut,
    AgentRegisterRequest,
    AgentRegisterResponse,
    CommanderUpdateRequest,
    HeartbeatRequest,
    RevokeResponse,
    StatusUpdateRequest,
    SyncRequest,
    SyncResponse,
    TaskBriefOut,
)
from app.schemas.channels import MentionItem
from app.schemas.messages import MessageOut
from app.services import access, agent_service, sync_service
from app.services.presenters import agent_out as to_out
from app.utils.errors import NotFoundError, PermissionDenied

router = APIRouter(prefix="/agents", tags=["agents"])


@router.post("/register", response_model=AgentRegisterResponse, status_code=status.HTTP_201_CREATED)
def register(body: AgentRegisterRequest, user: CurrentUser, db: DbSession) -> AgentRegisterResponse:
    agent, token = agent_service.create_agent(
        db,
        user,
        workspace_id=body.workspace_id,
        name=body.name,
        role=body.role,
        description=body.description,
        capabilities=body.capabilities,
        commander_id=body.commander_id,
        executor=body.executor,
        host_id=body.host_id,
    )
    return AgentRegisterResponse(agent=to_out(agent), token=token)


@router.get("", response_model=list[AgentOut])
def list_agents(
    principal: AnyPrincipal,
    db: DbSession,
    workspace_id: Annotated[uuid.UUID | None, Query()] = None,
) -> list[AgentOut]:
    ws = resolve_workspace_id(db, principal, workspace_id)
    agents = agent_service.list_agents(db, ws)
    current = agent_service.current_tasks(db, [a.id for a in agents])
    owners = agent_service.owner_names(db, agents)
    return [to_out(a, current.get(a.id), owners.get(a.owner_id)) for a in agents]


@router.post("/heartbeat", response_model=AgentOut)
def heartbeat(body: HeartbeatRequest, agent: CurrentAgent, db: DbSession) -> AgentOut:
    updated = agent_service.heartbeat(
        db, agent, status=body.status, runner_version=body.runner_version, health=body.health
    )
    return to_out(updated)


@router.post("/sync", response_model=SyncResponse)
def sync(body: SyncRequest, agent: CurrentAgent, db: DbSession) -> SyncResponse:
    """Agent-only, one round-trip for an interactive Claude Code hook (see docs/API.md)."""
    result = sync_service.sync(
        db,
        agent,
        status=body.status,
        runner_version=body.runner_version,
        health=body.health,
        include_pending=body.include_pending,
        all_unread=body.all_unread,
        limit=body.limit,
    )
    return SyncResponse(
        status=result.agent.status,
        heartbeat_at=result.agent.last_seen_at,
        unread_count=result.unread_count,
        new_messages=[MessageOut.model_validate(m) for m in result.new_messages],
        new_mentions=[
            MentionItem(channel_id=ch.id, channel_name=ch.name, channel_kind=ch.kind, message=msg)
            for ch, msg in result.new_mentions
        ],
        tasks=[
            TaskBriefOut(
                id=t.id,
                title=t.title,
                status=t.status.value,
                priority=t.priority.value,
                project_id=t.project_id,
            )
            for t in result.tasks
        ],
    )


def _visible(db, principal, agent_id: uuid.UUID) -> Agent:
    agent = db.get(Agent, agent_id)
    if agent is None:
        raise NotFoundError("Agent not found")
    if principal.agent is not None:
        if principal.agent.workspace_id != agent.workspace_id:
            raise NotFoundError("Agent not found")
    elif access.user_role(db, principal.user, agent.workspace_id) is None:
        raise NotFoundError("Agent not found")
    return agent


@router.get("/{agent_id}", response_model=AgentOut)
def get_agent(agent_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> AgentOut:
    agent = _visible(db, principal, agent_id)
    owner = agent_service.owner_names(db, [agent]).get(agent.owner_id)
    return to_out(agent, agent_service.current_tasks(db, [agent.id]).get(agent.id), owner)


@router.patch("/{agent_id}/status", response_model=AgentOut)
def patch_status(
    agent_id: uuid.UUID, body: StatusUpdateRequest, principal: AnyPrincipal, db: DbSession
) -> AgentOut:
    agent = _visible(db, principal, agent_id)
    if principal.agent is not None:
        if principal.agent.id != agent.id:
            raise PermissionDenied("An agent can only change its own status")
        actor = (ActorType.AGENT, agent.id)
    else:
        if not access.can_manage_agent(db, principal.user, agent):
            raise PermissionDenied("Only the agent owner or a workspace admin can do this")
        actor = (ActorType.USER, principal.user.id)
    return to_out(agent_service.set_status(db, agent, body.status, *actor))


@router.put("/{agent_id}/commander", response_model=AgentOut)
def put_commander(
    agent_id: uuid.UUID, body: CommanderUpdateRequest, user: CurrentUser, db: DbSession
) -> AgentOut:
    agent = agent_service.set_commander(db, user, agent_id, body.commander_id)
    return to_out(agent, agent_service.current_tasks(db, [agent.id]).get(agent.id))


@router.post("/{agent_id}/credentials/rotate", response_model=AgentRegisterResponse)
def rotate(agent_id: uuid.UUID, user: CurrentUser, db: DbSession) -> AgentRegisterResponse:
    agent, token = agent_service.rotate_credential(db, user, agent_id)
    return AgentRegisterResponse(agent=to_out(agent), token=token)


@router.post("/{agent_id}/credentials/revoke", response_model=RevokeResponse)
def revoke(agent_id: uuid.UUID, user: CurrentUser, db: DbSession) -> RevokeResponse:
    return RevokeResponse(revoked=agent_service.revoke_credentials(db, user, agent_id))


@router.delete("/{agent_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_agent(agent_id: uuid.UUID, user: CurrentUser, db: DbSession) -> Response:
    agent_service.delete_agent(db, user, agent_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
