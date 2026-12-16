"""Team chat: channels, private groups and direct messages (teammates and agents)."""

import uuid
from typing import Annotated

from fastapi import APIRouter, Query, Response, status

from app.api.deps import AnyPrincipal, CurrentUser, DbSession, resolve_workspace_id
from app.schemas.channels import (
    ChannelCreateRequest,
    ChannelMessageOut,
    ChannelMessagePage,
    ChannelMessageSend,
    ChannelOut,
    Directory,
    DmRequest,
    EditRequest,
    PinRequest,
    Reaction,
    ReactRequest,
    ReadReceipt,
    ScheduledOut,
    ScheduleRequest,
    TypingRequest,
    ViewingRequest,
)
from app.services import channel_service, scheduled_service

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
    items, next_cursor, readers = channel_service.channel_messages_with_readers(
        db, principal, channel_id, limit=limit, cursor=cursor
    )
    return ChannelMessagePage(items=items, next_cursor=next_cursor, readers=readers)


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
        snippet=body.snippet,
    )
    if result.deduplicated:
        response.status_code = status.HTTP_200_OK  # retried request: same message, no new row
    return result.message


@router.post("/{channel_id}/typing", status_code=status.HTTP_204_NO_CONTENT)
def set_typing(
    channel_id: uuid.UUID, body: TypingRequest, principal: AnyPrincipal, db: DbSession
) -> Response:
    """Live "typing…" / "processing…" signal (ephemeral: nothing is stored or audited)."""
    channel_service.set_typing(db, principal, channel_id, body.state)


@router.post("/{channel_id}/viewing", status_code=status.HTTP_204_NO_CONTENT)
def set_viewing(
    channel_id: uuid.UUID, body: ViewingRequest, principal: AnyPrincipal, db: DbSession
) -> None:
    """Live "in chat" signal: the caller has this conversation open (read-level, ephemeral)."""
    channel_service.set_viewing(db, principal, channel_id, body.state)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/{channel_id}/schedule", response_model=ScheduledOut, status_code=status.HTTP_201_CREATED
)
def schedule_message(
    channel_id: uuid.UUID, body: ScheduleRequest, user: CurrentUser, db: DbSession
) -> ScheduledOut:
    return scheduled_service.schedule(
        db,
        user,
        channel_id,
        text=body.text,
        snippet=body.snippet,
        in_reply_to_id=body.in_reply_to_id,
        send_at=body.send_at,
    )


@router.get("/{channel_id}/scheduled", response_model=list[ScheduledOut])
def list_scheduled(
    channel_id: uuid.UUID, principal: AnyPrincipal, db: DbSession
) -> list[ScheduledOut]:
    return scheduled_service.list_for_channel(db, principal, channel_id)


@router.post("/{channel_id}/messages/{message_id}/react", response_model=list[Reaction])
def react(
    channel_id: uuid.UUID,
    message_id: uuid.UUID,
    body: ReactRequest,
    principal: AnyPrincipal,
    db: DbSession,
) -> list[Reaction]:
    """Adds (`on: true`) or removes (`on: false`) the caller's emoji reaction; idempotent."""
    return channel_service.react(db, principal, channel_id, message_id, body.emoji, body.on)


@router.post("/{channel_id}/read", response_model=ReadReceipt)
def mark_read(channel_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> ReadReceipt:
    """Moves the caller's own read cursor to now (allowed for every role, viewers included)."""
    cid, when = channel_service.mark_read(db, principal, channel_id)
    return ReadReceipt(channel_id=cid, last_read_at=when, unread_count=0)


@router.patch("/{channel_id}/messages/{message_id}", response_model=ChannelMessageOut)
def edit_message(
    channel_id: uuid.UUID,
    message_id: uuid.UUID,
    body: EditRequest,
    principal: AnyPrincipal,
    db: DbSession,
) -> ChannelMessageOut:
    """Edits the caller's own message (shown with an "(edited)" label)."""
    return channel_service.edit_message(db, principal, channel_id, message_id, body.text)


@router.delete("/{channel_id}/messages/{message_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_message(
    channel_id: uuid.UUID, message_id: uuid.UUID, principal: AnyPrincipal, db: DbSession
) -> None:
    """Deletes the caller's own message (a tombstone remains so replies keep their place)."""
    channel_service.delete_message(db, principal, channel_id, message_id)


@router.post("/{channel_id}/messages/{message_id}/pin", response_model=ChannelMessageOut)
def pin_message(
    channel_id: uuid.UUID,
    message_id: uuid.UUID,
    body: PinRequest,
    principal: AnyPrincipal,
    db: DbSession,
) -> ChannelMessageOut:
    """Pins (`on: true`) or unpins a message for everyone in the conversation; idempotent."""
    return channel_service.pin_message(db, principal, channel_id, message_id, body.on)


@router.get("/{channel_id}/pins", response_model=list[ChannelMessageOut])
def pinned_messages(
    channel_id: uuid.UUID, principal: AnyPrincipal, db: DbSession
) -> list[ChannelMessageOut]:
    return channel_service.pinned_messages(db, principal, channel_id)
