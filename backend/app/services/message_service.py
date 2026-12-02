"""Persistent agent-to-agent messaging. Used by both REST routes and MCP tools."""

import json
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import and_, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import Agent, Message
from app.models.enums import ActorType, DeliveryStatus, Priority
from app.services import access, audit_service
from app.utils.errors import AppError, NotFoundError, PermissionDenied
from app.utils.pagination import decode_cursor, encode_cursor

MAX_CONTENT_BYTES = 64 * 1024
MAX_PAGE = 100
MAX_BROADCAST_RECIPIENTS = 50


def _now() -> datetime:
    return datetime.now(UTC)


@dataclass
class SendResult:
    message: Message
    deduplicated: bool = False


def normalize_content(content: dict | str) -> dict:
    data = {"text": content} if isinstance(content, str) else content
    if len(json.dumps(data, default=str).encode()) > MAX_CONTENT_BYTES:
        raise AppError("Message content too large (64 KiB max)", code="content_too_large")
    return data


def _authorize_pair(db: Session, sender: Agent, receiver_id: uuid.UUID, project_id) -> Agent:
    receiver = db.get(Agent, receiver_id)
    # Cross-workspace recipients are indistinguishable from nonexistent ones.
    if receiver is None or receiver.workspace_id != sender.workspace_id:
        raise NotFoundError("Recipient agent not found")
    if receiver.id == sender.id:
        raise AppError("Cannot send a message to yourself", code="invalid_recipient")
    if project_id is not None:
        access.require_agent_project_access(db, sender, project_id)
        if not access.agent_in_project(db, receiver.id, project_id):
            raise PermissionDenied("Recipient is not a member of this project")
    return receiver


def send(
    db: Session,
    sender: Agent,
    *,
    recipient_agent_id: uuid.UUID,
    content: dict | str,
    project_id: uuid.UUID | None = None,
    subject: str | None = None,
    message_type: str = "text",
    priority: Priority = Priority.NORMAL,
    correlation_id: str | None = None,
    idempotency_key: str | None = None,
    in_reply_to_id: uuid.UUID | None = None,
    commit: bool = True,
) -> SendResult:
    data = normalize_content(content)
    if idempotency_key:
        existing = _find_by_key(db, sender.id, idempotency_key)
        if existing:
            return SendResult(existing, deduplicated=True)
    receiver = _authorize_pair(db, sender, recipient_agent_id, project_id)
    msg = Message(
        workspace_id=sender.workspace_id,
        project_id=project_id,
        sender_agent_id=sender.id,
        receiver_agent_id=receiver.id,
        in_reply_to_id=in_reply_to_id,
        message_type=message_type,
        subject=subject,
        content=data,
        priority=priority,
        correlation_id=correlation_id,
        idempotency_key=idempotency_key,
    )
    db.add(msg)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        existing = _find_by_key(db, sender.id, idempotency_key) if idempotency_key else None
        if existing:
            return SendResult(existing, deduplicated=True)
        raise
    # Audit metadata deliberately excludes message content.
    audit_service.record(
        db,
        action="message.sent",
        actor_type=ActorType.AGENT,
        actor_id=sender.id,
        workspace_id=sender.workspace_id,
        resource_type="message",
        resource_id=msg.id,
        meta={"receiver": str(receiver.id), "type": message_type},
    )
    if commit:
        db.commit()
    return SendResult(msg)


def _find_by_key(db: Session, sender_id: uuid.UUID, key: str) -> Message | None:
    return db.scalar(
        select(Message).where(Message.sender_agent_id == sender_id, Message.idempotency_key == key)
    )


def broadcast(
    db: Session,
    sender: Agent,
    *,
    recipient_agent_ids: list[uuid.UUID],
    content: dict | str,
    project_id: uuid.UUID | None = None,
    message_type: str = "text",
    subject: str | None = None,
) -> list[Message]:
    """All-or-nothing: every recipient is authorized before anything is written."""
    ids = list(dict.fromkeys(recipient_agent_ids))
    if not ids:
        raise AppError("No recipients", code="invalid_recipient")
    if len(ids) > MAX_BROADCAST_RECIPIENTS:
        raise AppError(f"At most {MAX_BROADCAST_RECIPIENTS} recipients", code="too_many_recipients")
    for rid in ids:
        _authorize_pair(db, sender, rid, project_id)
    msgs = [
        send(
            db,
            sender,
            recipient_agent_id=rid,
            content=content,
            project_id=project_id,
            message_type=message_type,
            subject=subject,
            commit=False,
        ).message
        for rid in ids
    ]
    db.commit()
    return msgs


def reply(
    db: Session,
    agent: Agent,
    *,
    original_message_id: uuid.UUID,
    content: dict | str,
    message_type: str = "text",
) -> Message:
    original = get_for_agent(db, agent, original_message_id)
    if original.receiver_agent_id != agent.id:
        raise PermissionDenied("Only the recipient can reply to a message")
    result = send(
        db,
        agent,
        recipient_agent_id=original.sender_agent_id,
        content=content,
        project_id=original.project_id,
        subject=f"Re: {original.subject}" if original.subject else None,
        message_type=message_type,
        correlation_id=original.correlation_id or str(original.id),
        in_reply_to_id=original.id,
        commit=False,
    )
    _mark_read(db, agent, [original.id])
    db.commit()
    return result.message


def get_for_agent(db: Session, agent: Agent, message_id: uuid.UUID) -> Message:
    msg = db.get(Message, message_id)
    if msg is None or agent.id not in (msg.sender_agent_id, msg.receiver_agent_id):
        raise NotFoundError("Message not found")
    return msg


def _encode_cursor(msg: Message) -> str:
    return encode_cursor(msg.created_at, msg.id)


_decode_cursor = decode_cursor


@dataclass
class Page:
    items: list[Message]
    next_cursor: str | None


def inbox(
    db: Session,
    agent: Agent,
    *,
    unread_only: bool = True,
    limit: int = 50,
    cursor: str | None = None,
    message_types: list[str] | None = None,
    correlation_id: str | None = None,
    mark_delivered: bool = True,
) -> Page:
    """Oldest-first queue (page forward with next_cursor). Fetching marks queued -> delivered."""
    limit = max(1, min(limit, MAX_PAGE))
    q = select(Message).where(Message.receiver_agent_id == agent.id)
    if unread_only:
        q = q.where(Message.delivery_status.in_([DeliveryStatus.QUEUED, DeliveryStatus.DELIVERED]))
    if message_types:
        q = q.where(Message.message_type.in_(message_types))
    if correlation_id:
        q = q.where(Message.correlation_id == correlation_id)
    if cursor:
        ts, mid = _decode_cursor(cursor)
        q = q.where(or_(Message.created_at > ts, and_(Message.created_at == ts, Message.id > mid)))
    rows = list(db.scalars(q.order_by(Message.created_at, Message.id).limit(limit + 1)))
    has_more = len(rows) > limit
    rows = rows[:limit]
    if mark_delivered and rows:
        ids = [m.id for m in rows if m.delivery_status == DeliveryStatus.QUEUED]
        if ids:
            db.execute(
                update(Message)
                .where(Message.id.in_(ids), Message.delivery_status == DeliveryStatus.QUEUED)
                .values(delivery_status=DeliveryStatus.DELIVERED, delivered_at=_now())
            )
            audit_service.record(
                db,
                action="message.delivered",
                actor_type=ActorType.AGENT,
                actor_id=agent.id,
                workspace_id=agent.workspace_id,
                resource_type="message",
                meta={"count": len(ids)},
            )
            db.commit()
            for m in rows:
                db.refresh(m)
    return Page(rows, _encode_cursor(rows[-1]) if has_more else None)


def _mark_read(db: Session, agent: Agent, ids: list[uuid.UUID]) -> None:
    db.execute(
        update(Message)
        .where(
            Message.id.in_(ids),
            Message.receiver_agent_id == agent.id,
            Message.delivery_status != DeliveryStatus.READ,
        )
        .values(
            delivery_status=DeliveryStatus.READ,
            read_at=_now(),
            delivered_at=_now(),
        )
    )
    audit_service.record(
        db,
        action="message.read",
        actor_type=ActorType.AGENT,
        actor_id=agent.id,
        workspace_id=agent.workspace_id,
        resource_type="message",
        meta={"count": len(ids)},
    )


def mark_read(db: Session, agent: Agent, message_id: uuid.UUID) -> Message:
    msg = get_for_agent(db, agent, message_id)
    if msg.receiver_agent_id != agent.id:
        raise PermissionDenied("Only the recipient can acknowledge a message")
    _mark_read(db, agent, [msg.id])
    db.commit()
    db.refresh(msg)
    return msg


def conversation(
    db: Session,
    agent: Agent,
    *,
    other_agent_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
    limit: int = 50,
    cursor: str | None = None,
) -> Page:
    """Newest-first history between the caller and another agent."""
    limit = max(1, min(limit, MAX_PAGE))
    other = db.get(Agent, other_agent_id)
    if other is None or other.workspace_id != agent.workspace_id:
        raise NotFoundError("Agent not found")
    q = select(Message).where(
        or_(
            and_(Message.sender_agent_id == agent.id, Message.receiver_agent_id == other.id),
            and_(Message.sender_agent_id == other.id, Message.receiver_agent_id == agent.id),
        )
    )
    if project_id:
        access.require_agent_project_access(db, agent, project_id)
        q = q.where(Message.project_id == project_id)
    if cursor:
        ts, mid = _decode_cursor(cursor)
        q = q.where(or_(Message.created_at < ts, and_(Message.created_at == ts, Message.id < mid)))
    rows = list(
        db.scalars(q.order_by(Message.created_at.desc(), Message.id.desc()).limit(limit + 1))
    )
    has_more = len(rows) > limit
    rows = rows[:limit]
    return Page(rows, _encode_cursor(rows[-1]) if has_more else None)
