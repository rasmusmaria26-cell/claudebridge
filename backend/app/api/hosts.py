import uuid
from typing import Annotated

from fastapi import APIRouter, Query, Request, status
from fastapi.responses import JSONResponse

from app.api.deps import AnyPrincipal, CurrentHost, CurrentUser, DbSession, resolve_workspace_id
from app.schemas.hosts import (
    HostedAgentOut,
    HostedAgentTokenResponse,
    HostHeartbeatRequest,
    HostOut,
    HostRegisterRequest,
    HostRegisterResponse,
    PairApproveRequest,
    PairApproveResponse,
    PairClientOut,
    PairDenyRequest,
    PairDenyResponse,
    PairHostRef,
    PairLookupOut,
    PairStartRequest,
    PairStartResponse,
    PairTokenRequest,
)
from app.services import host_service, pairing_service

router = APIRouter(tags=["hosts"])


@router.post(
    "/hosts/register", response_model=HostRegisterResponse, status_code=status.HTTP_201_CREATED
)
def register_host(
    body: HostRegisterRequest, user: CurrentUser, db: DbSession
) -> HostRegisterResponse:
    host, token = host_service.create_host(db, user, workspace_id=body.workspace_id, name=body.name)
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


# -- browser device-code pairing (the host token is returned once, from /hosts/pair/token) -----
@router.post("/hosts/pair/start", response_model=PairStartResponse, status_code=201)
def pair_start(body: PairStartRequest, request: Request, db: DbSession) -> PairStartResponse:
    secret, code, uri, uri_complete = pairing_service.start(
        db,
        ip=pairing_service.client_ip(request),
        client_name=body.client_name,
        os_name=body.os,
        runner_version=body.runner_version,
        loopback_port=body.loopback_port,
        host_name=body.host_name,
    )
    return PairStartResponse(
        device_secret=secret,
        user_code=code,
        verification_uri=uri,
        verification_uri_complete=uri_complete,
        expires_in=pairing_service.EXPIRES_IN,
        interval=pairing_service.INTERVAL,
    )


@router.get("/hosts/pair/lookup", response_model=PairLookupOut)
def pair_lookup(
    user: CurrentUser, db: DbSession, code: Annotated[str, Query(min_length=4, max_length=16)]
) -> PairLookupOut:
    row, hosts = pairing_service.lookup(db, user, code)
    info = row.client_info or {}
    return PairLookupOut(
        user_code=pairing_service.format_code(pairing_service.normalize_code(code)),
        status=row.status,
        client=PairClientOut(
            client_name=info.get("client_name"),
            os=info.get("os"),
            runner_version=info.get("runner_version"),
            requested_host_name=row.requested_host_name,
            ip=row.start_ip,
            created_at=row.created_at,
        ),
        loopback_port=row.loopback_port,
        hosts=[PairHostRef(id=h.id, workspace_id=h.workspace_id, name=h.name) for h in hosts],
    )


@router.post("/hosts/pair/approve", response_model=PairApproveResponse)
def pair_approve(body: PairApproveRequest, user: CurrentUser, db: DbSession) -> PairApproveResponse:
    bind = pairing_service.approve(
        db,
        user,
        user_code=body.user_code,
        workspace_id=body.workspace_id,
        host_name=body.host_name,
        replace_host_id=body.replace_host_id,
    )
    return PairApproveResponse(status="approved", bind_token=bind)


@router.post("/hosts/pair/deny", response_model=PairDenyResponse)
def pair_deny(body: PairDenyRequest, user: CurrentUser, db: DbSession) -> PairDenyResponse:
    pairing_service.deny(db, user, user_code=body.user_code)
    return PairDenyResponse(status="denied")


@router.post(
    "/hosts/pair/token",
    response_model=HostRegisterResponse,
    responses={202: {"description": "Still pending: {status, interval}"}},
)
def pair_token(body: PairTokenRequest, db: DbSession):
    state, host, token = pairing_service.exchange(
        db, device_secret=body.device_secret, bind=body.bind
    )
    if state == "pending":
        return JSONResponse(
            {"status": "pending", "interval": pairing_service.INTERVAL}, status_code=202
        )
    return HostRegisterResponse(host=host_service.host_out(host), token=token)
