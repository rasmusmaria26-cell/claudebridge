"""Scheduled channel messages: queued by a teammate, posted later through the normal send path.

The dispatcher (`reminder_tick`) calls `dispatch_due`, which posts via `channel_service.post_message`
so mention resolution, audit, events and the write rules are identical to a message sent by hand.
Visibility and role are re-checked at send time: if the author lost access the message fails
instead of posting.
"""

import logging
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Message, ScheduledMessage, User
from app.schemas.channels import ScheduledOut, Snippet
from app.services import channel_service
from app.services.actor import Actor
from app.utils.errors import AppError, ConflictError, NotFoundError

log = logging.getLogger("claudebridge.scheduled")
MAX_AHEAD = timedelta(days=366)
MAX_PENDING_PER_USER = 50
BATCH = 25


def _out(row: ScheduledMessage) -> ScheduledOut:
    return ScheduledOut(
        id=row.id,
        channel_id=row.channel_id,
        text=row.text,
        snippet=Snippet(**row.snippet) if row.snippet else None,
        in_reply_to_id=row.in_reply_to_id,
        send_at=row.send_at,
        status=row.status,
        error=row.error,
        created_at=row.created_at,
        sent_at=row.sent_at,
    )


def future_time(when: datetime, *, what: str) -> datetime:
    """A timezone-aware instant strictly in the future and at most a year ahead."""
    if when.tzinfo is None:
        raise AppError(
            f"{what} needs a time zone (use UTC, e.g. 2026-01-01T09:00:00Z)", code="bad_time"
        )
    now = datetime.now(UTC)
    if when <= now:
        raise AppError(f"{what} must be in the future", code="bad_time")
    if when > now + MAX_AHEAD:
        raise AppError(f"{what} must be within a year", code="bad_time")
    return when.astimezone(UTC)


def schedule(
    db: Session,
    user: User,
    channel_id: uuid.UUID,
    *,
    text: str,
    snippet: Snippet | None,
    in_reply_to_id: uuid.UUID | None,
    send_at: datetime,
) -> ScheduledOut:
    actor = Actor(user=user)
    channel, role = channel_service._load_visible(db, actor, channel_id)  # 404 when not visible
    channel_service._require_writer(role)
    when = future_time(send_at, what="send_at")
    if in_reply_to_id is not None:
        parent = db.get(Message, in_reply_to_id)
        if parent is None or parent.channel_id != channel.id:
            raise NotFoundError("Message not found")
    pending = db.scalar(
        select(ScheduledMessage.id)
        .where(ScheduledMessage.sender_user_id == user.id, ScheduledMessage.status == "pending")
        .offset(MAX_PENDING_PER_USER - 1)
        .limit(1)
    )
    if pending is not None:
        raise ConflictError("Too many scheduled messages; cancel one first", code="too_many")
    row = ScheduledMessage(
        workspace_id=channel.workspace_id,
        channel_id=channel.id,
        sender_user_id=user.id,
        text=text,
        snippet=snippet.model_dump() if snippet else None,
        in_reply_to_id=in_reply_to_id,
        send_at=when,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return _out(row)


def list_for_channel(db: Session, actor: Actor, channel_id: uuid.UUID) -> list[ScheduledOut]:
    channel_service._load_visible(db, actor, channel_id)
    if actor.user is None:
        return []  # agents do not schedule
    rows = db.scalars(
        select(ScheduledMessage)
        .where(
            ScheduledMessage.channel_id == channel_id,
            ScheduledMessage.sender_user_id == actor.user.id,
            ScheduledMessage.status.in_(("pending", "failed")),
        )
        .order_by(ScheduledMessage.send_at)
    )
    return [_out(r) for r in rows]


def cancel(db: Session, user: User, scheduled_id: uuid.UUID) -> ScheduledOut:
    row = db.get(ScheduledMessage, scheduled_id, with_for_update=True)
    if row is None or row.sender_user_id != user.id:
        raise NotFoundError("Scheduled message not found")
    if row.status != "pending":
        raise ConflictError(f"Already {row.status}", code="conflict")
    row.status = "cancelled"
    db.commit()
    return _out(row)


def dispatch_due(db: Session) -> int:
    """Posts every due message once. `FOR UPDATE SKIP LOCKED` lets several API processes run the
    dispatcher without ever sending the same message twice."""
    sent = 0
    while True:
        rows = list(
            db.scalars(
                select(ScheduledMessage)
                .where(
                    ScheduledMessage.status == "pending",
                    ScheduledMessage.send_at <= datetime.now(UTC),
                )
                .order_by(ScheduledMessage.send_at)
                .limit(BATCH)
                .with_for_update(skip_locked=True)
            )
        )
        if not rows:
            db.rollback()
            return sent
        for row in rows:
            sent += _send_one(db, row)
        if len(rows) < BATCH:
            return sent


def _send_one(db: Session, row: ScheduledMessage) -> int:
    row_id = row.id
    try:
        user = db.get(User, row.sender_user_id)
        if user is None:
            raise NotFoundError("Sender not found")
        result = channel_service.post_message(
            db,
            Actor(user=user),
            row.channel_id,
            text=row.text,
            in_reply_to_id=row.in_reply_to_id,
            idempotency_key=f"scheduled:{row.id}",
            snippet=Snippet(**row.snippet) if row.snippet else None,
        )
        del result
    except Exception as exc:  # one bad message must not block the rest of the batch
        db.rollback()
        row = db.get(ScheduledMessage, row_id, with_for_update=True)
        if row is not None and row.status == "pending":
            row.status = "failed"
            row.error = (str(exc) if isinstance(exc, AppError) else "Could not send")[:300]
            db.commit()
        log.warning("scheduled message %s failed: %s", row_id, type(exc).__name__)
        return 0
    # post_message committed; the lock was released with it, so re-take it to record the outcome.
    row = db.get(ScheduledMessage, row_id, with_for_update=True)
    if row is not None and row.status == "pending":
        row.status = "sent"
        row.sent_at = datetime.now(UTC)
        db.commit()
    return 1
