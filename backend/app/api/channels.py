"""Team chat: channels, private groups and direct messages (teammates and agents)."""

import uuid
from typing import Annotated

from fastapi import APIRouter, Query, Response, status

from app.api.deps import AnyPrincipal, DbSession, resolve_workspace_id
from app.schemas.channels import (
    ChannelCreateRequest,
    ChannelMessageOut,
    ChannelMessagePage,
    ChannelMessageSend,
    ChannelOut,
    Directory,
    DmRequest,
    ReadReceipt,
)
from app.services import channel_service

router = APIRouter(prefix="/channels", tags=["channels"])


@router.get("", response_model=list[ChannelOut])
def list_channels(
    principal: AnyPrincipal, db: DbSession, workspace_id: uuid.UUID | None = None
) -> list[ChannelOut]:
    """Public channels plus the groups and DMs the caller belongs to, with unread counts."""
    ws = resolve_workspace_id(db, principal, workspace_id)
    return channel_service.list_channels(db, principal, ws)


@router.post("", response_model=ChannelOut, status_code=status.HTTP_201_CREATED)
def create_channel(
    body: ChannelCreateRequest, principal: AnyPrincipal, db: DbSession
) -> ChannelOut:
    return channel_service.create_channel(
        db,
        principal,
        workspace_id=body.workspace_id,
        name=body.name,
        kind=body.kind,
        description=body.description,
        project_id=body.project_id,
        member_user_ids=body.member_user_ids,
        member_agent_ids=body.member_agent_ids,
    )


@router.post("/dm", response_model=ChannelOut)
def open_dm(
    body: DmRequest, principal: AnyPrincipal, db: DbSession, response: Response
) -> ChannelOut:
    """Finds or creates the 1:1 conversation with a teammate or an agent."""
    ws = resolve_workspace_id(db, principal, body.workspace_id)
    channel, created = channel_service.open_dm(
        db, principal, workspace_id=ws, user_id=body.user_id, agent_id=body.agent_id
    )
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK
    return channel


@router.get("/directory", response_model=Directory)
def directory(
    principal: AnyPrincipal, db: DbSession, workspace_id: uuid.UUID | None = None
) -> Directory:
    """Teammates and agents to start a DM, build a group or @mention (no emails)."""
    ws = resolve_workspace_id(db, principal, workspace_id)
    return channel_service.directory(db, principal, ws)


@router.get("/{channel_id}/messages", response_model=ChannelMessagePage)
def get_messages(
    channel_id: uuid.UUID,
    principal: AnyPrincipal,
    db: DbSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: str | None = None,
) -> ChannelMessagePage:
    """Newest first; pass next_cursor for older messages."""
    items, next_cursor = channel_service.channel_messages(
        db, principal, channel_id, limit=limit, cursor=cursor
    )
    return ChannelMessagePage(items=items, next_cursor=next_cursor)


@router.post(
    "/{channel_id}/messages", response_model=ChannelMessageOut, status_code=status.HTTP_201_CREATED
)
def post_message(
    channel_id: uuid.UUID,
    body: ChannelMessageSend,
    principal: AnyPrincipal,
    db: DbSession,
    response: Response,
) -> ChannelMessageOut:
    result = channel_service.post_message(
        db,
        principal,
        channel_id,
        text=body.text,
        in_reply_to_id=body.in_reply_to_id,
        idempotency_key=body.idempotency_key,
    )
    if result.deduplicated:
        response.status_code = status.HTTP_200_OK  # retried request: same message, no new row
    return result.message


@router.post("/{channel_id}/read", response_model=ReadReceipt)
def mark_read(channel_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> ReadReceipt:
    """Moves the caller's own read cursor to now (allowed for every role, viewers included)."""
    cid, when = channel_service.mark_read(db, principal, channel_id)
    return ReadReceipt(channel_id=cid, last_read_at=when, unread_count=0)
