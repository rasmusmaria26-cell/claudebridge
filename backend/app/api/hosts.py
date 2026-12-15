import uuid
from typing import Annotated

from fastapi import APIRouter, Query, status

from app.api.deps import AnyPrincipal, CurrentHost, CurrentUser, DbSession, resolve_workspace_id
from app.schemas.hosts import (
    HostedAgentOut,
    HostedAgentTokenResponse,
    HostHeartbeatRequest,
    HostOut,
    HostRegisterRequest,
    HostRegisterResponse,
)
from app.services import host_service

router = APIRouter(tags=["hosts"])


@router.post("/hosts/register", response_model=HostRegisterResponse, status_code=status.HTTP_201_CREATED)
def register_host(body: HostRegisterRequest, user: CurrentUser, db: DbSession) -> HostRegisterResponse:
    host, token = host_service.create_host(
        db, user, workspace_id=body.workspace_id, name=body.name
    )
    return HostRegisterResponse(host=host_service.host_out(host), token=token)


@router.get("/hosts", response_model=list[HostOut])
def list_hosts(
    principal: AnyPrincipal,
    db: DbSession,
    workspace_id: Annotated[uuid.UUID | None, Query()] = None,
) -> list[HostOut]:
    ws = resolve_workspace_id(db, principal, workspace_id)
    return [host_service.host_out(h) for h in host_service.list_hosts(db, ws)]


@router.delete("/hosts/{host_id}", response_model=HostOut)
def revoke_host(host_id: uuid.UUID, user: CurrentUser, db: DbSession) -> HostOut:
    return host_service.host_out(host_service.revoke_host(db, user, host_id))


@router.post("/runner/host/heartbeat", response_model=HostOut)
def host_heartbeat(body: HostHeartbeatRequest, host: CurrentHost, db: DbSession) -> HostOut:
    updated, _adopted = host_service.host_heartbeat(
        db,
        host,
        installed_executors=list(body.installed_executors),
        configured_project_ids=body.configured_project_ids,
        runner_version=body.runner_version,
    )
    return host_service.host_out(updated)


@router.get("/runner/host/agents", response_model=list[HostedAgentOut])
def list_hosted_agents(host: CurrentHost, db: DbSession) -> list[HostedAgentOut]:
    rows = host_service.list_hosted_agents(db, host)
    return [
        HostedAgentOut(
            id=a.id,
            name=a.name,
            role=a.role,
            executor=a.executor,
            commander_id=a.commander_id,
            project_ids=pids,
        )
        for a, pids in rows
    ]


@router.post("/runner/host/agents/{agent_id}/token", response_model=HostedAgentTokenResponse)
def mint_hosted_token(
    agent_id: uuid.UUID, host: CurrentHost, db: DbSession
) -> HostedAgentTokenResponse:
    agent, token = host_service.mint_hosted_agent_token(db, host, agent_id)
    return HostedAgentTokenResponse(agent_id=agent.id, executor=agent.executor, token=token)
