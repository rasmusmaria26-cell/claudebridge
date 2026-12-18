import uuid
from collections.abc import Iterator
from typing import Annotated

from fastapi import Depends
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from app.database.session import SessionLocal
from app.models import Agent, Host, User
from app.services import access, agent_service, auth_service, host_service, presence
from app.services.actor import Actor
from app.utils.errors import AuthenticationError, PermissionDenied
from app.utils.security import decode_access_claims

_bearer = HTTPBearer(auto_error=False)


def get_db() -> Iterator[Session]:
    # Services own their transactions and commit explicitly.
    with SessionLocal() as session:
        yield session


DbSession = Annotated[Session, Depends(get_db)]


Principal = Actor  # the authenticated caller (user or agent); built only from a verified credential


def get_principal(
    db: DbSession,
    creds: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
) -> Principal:
    if creds is None:
        raise AuthenticationError("Missing bearer token")
    token = creds.credentials
    if token.startswith(f"{agent_service.AGENT_TOKEN_PREFIX}_"):
        agent = agent_service.authenticate_token(db, token)
        if agent is None:
            raise AuthenticationError("Invalid, expired or revoked agent token")
        return Principal(agent=agent)
    claims = decode_access_claims(token)
    user = auth_service.get_user(db, claims.user_id) if claims else None
    # The user row is loaded anyway, so checking the version costs no extra query.
    if user is None or claims.version != user.token_version:
        raise AuthenticationError("Invalid or expired token")
    presence.touch(user.id)
    return Principal(user=user)


AnyPrincipal = Annotated[Principal, Depends(get_principal)]


def get_current_user(principal: AnyPrincipal) -> User:
    if principal.user is None:
        raise PermissionDenied("This endpoint requires a user token")
    return principal.user


def get_current_agent(principal: AnyPrincipal) -> Agent:
    if principal.agent is None:
        raise PermissionDenied("This endpoint requires an agent token")
    return principal.agent


CurrentUser = Annotated[User, Depends(get_current_user)]
CurrentAgent = Annotated[Agent, Depends(get_current_agent)]


def get_current_host(
    db: DbSession,
    creds: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
) -> Host:
    if creds is None:
        raise AuthenticationError("Missing bearer token")
    token = creds.credentials
    if token.startswith(f"{host_service.HOST_TOKEN_PREFIX}_"):
        host = host_service.authenticate_host_token(db, token)
        if host is None:
            raise AuthenticationError("Invalid or revoked host token")
        return host
    if token.startswith(f"{agent_service.AGENT_TOKEN_PREFIX}_"):
        agent = agent_service.authenticate_token(db, token)
        if agent is None:
            raise AuthenticationError("Invalid, expired or revoked agent token")
        raise PermissionDenied("This endpoint requires a host credential")
    claims = decode_access_claims(token)
    user = auth_service.get_user(db, claims.user_id) if claims else None
    if user is None or claims.version != user.token_version:
        raise AuthenticationError("Invalid or expired token")
    raise PermissionDenied("This endpoint requires a host credential")


CurrentHost = Annotated[Host, Depends(get_current_host)]


def resolve_workspace_id(
    db: Session, principal: Principal, workspace_id: uuid.UUID | None
) -> uuid.UUID:
    """Agents are pinned to their own workspace; users must name one they belong to."""
    if principal.agent is not None:
        if workspace_id is not None and workspace_id != principal.agent.workspace_id:
            raise PermissionDenied("Agent token is not valid for that workspace")
        return principal.agent.workspace_id
    if workspace_id is None:
        raise PermissionDenied("workspace_id is required")
    access.require_workspace_role(db, principal.user, workspace_id)
    return workspace_id
