"""Personal reminders ("remind me about this") on a chat message, task or approval.

A reminder belongs to one user and is only ever visible to them (even to viewers, who may set
their own). When it falls due the dispatcher marks it fired and emits an id-only event that is
delivered to that user alone; the ORCA worker then refetches it over REST.
"""

import logging
import uuid
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core import event_dispatcher
from app.models import Approval, Message, Project, Reminder, Task, User
from app.schemas.channels import ReminderCreate, ReminderOut
from app.services import access, channel_service
from app.services.actor import Actor
from app.services.scheduled_service import future_time
from app.utils.errors import AppError, ConflictError, NotFoundError

log = logging.getLogger("claudebridge.reminders")
MAX_ACTIVE_PER_USER = 200
BATCH = 100


def _out(r: Reminder) -> ReminderOut:
    return ReminderOut(
        id=r.id,
        resource_type=r.resource_type,
        resource_id=r.resource_id,
        channel_id=r.channel_id,
        note=r.note,
        remind_at=r.remind_at,
        status=r.status,
        fired_at=r.fired_at,
        created_at=r.created_at,
    )


def _check_resource(db: Session, user: User, workspace_id: uuid.UUID, body: ReminderCreate) -> None:
    """The caller must be able to see what they ask to be reminded about; otherwise 404."""
    if body.resource_type == "channel_message":
        if body.channel_id is None:
            raise AppError("channel_id is required for a message reminder", code="bad_request")
        channel, _ = channel_service._load_visible(db, Actor(user=user), body.channel_id)
        msg = db.get(Message, body.resource_id)
        if channel.workspace_id != workspace_id or msg is None or msg.channel_id != channel.id:
            raise NotFoundError("Message not found")
    elif body.resource_type == "task":
        ws = db.scalar(
            select(Project.workspace_id)
            .join(Task, Task.project_id == Project.id)
            .where(Task.id == body.resource_id)
        )
        if ws != workspace_id:
            raise NotFoundError("Task not found")
    else:
        approval = db.get(Approval, body.resource_id)
        if approval is None or approval.workspace_id != workspace_id:
            raise NotFoundError("Approval not found")


def create(db: Session, user: User, workspace_id: uuid.UUID, body: ReminderCreate) -> ReminderOut:
    access.require_workspace_role(db, user, workspace_id)  # any member, viewers included
    when = future_time(body.remind_at, what="remind_at")
    _check_resource(db, user, workspace_id, body)
    active = db.scalar(
        select(Reminder.id)
        .where(
            Reminder.user_id == user.id,
            Reminder.workspace_id == workspace_id,
            Reminder.status.in_(("pending", "fired")),
        )
        .offset(MAX_ACTIVE_PER_USER - 1)
        .limit(1)
    )
    if active is not None:
        raise ConflictError("Too many active reminders; dismiss some first", code="too_many")
    row = Reminder(
        workspace_id=workspace_id,
        user_id=user.id,
        resource_type=body.resource_type,
        resource_id=body.resource_id,
        channel_id=body.channel_id if body.resource_type == "channel_message" else None,
        note=body.note,
        remind_at=when,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return _out(row)


def list_for_user(
    db: Session, user: User, workspace_id: uuid.UUID, status: str = "active"
) -> list[ReminderOut]:
    access.require_workspace_role(db, user, workspace_id)
    q = select(Reminder).where(Reminder.user_id == user.id, Reminder.workspace_id == workspace_id)
    if status == "active":
        q = q.where(Reminder.status.in_(("pending", "fired")))
    else:
        q = q.where(Reminder.status == status)
    return [_out(r) for r in db.scalars(q.order_by(Reminder.remind_at, Reminder.id).limit(200))]


def dismiss(db: Session, user: User, reminder_id: uuid.UUID) -> ReminderOut:
    row = db.get(Reminder, reminder_id, with_for_update=True)
    if row is None or row.user_id != user.id:
        raise NotFoundError("Reminder not found")
    if access.user_role(db, user, row.workspace_id) is None:
        raise NotFoundError("Reminder not found")
    row.status = "dismissed"
    db.commit()
    return _out(row)


def fire_due(db: Session) -> int:
    """Marks due reminders fired and tells their owners. Idempotent: a fired row is never picked
    again, and SKIP LOCKED keeps concurrent dispatchers from firing one twice."""
    fired = 0
    while True:
        rows = list(
            db.scalars(
                select(Reminder)
                .where(Reminder.status == "pending", Reminder.remind_at <= datetime.now(UTC))
                .order_by(Reminder.remind_at)
                .limit(BATCH)
                .with_for_update(skip_locked=True)
            )
        )
        if not rows:
            db.rollback()
            return fired
        now = datetime.now(UTC)
        for r in rows:
            r.status = "fired"
            r.fired_at = now
            # Ids only, and only to the owner.
            event_dispatcher.notify(
                db, r.workspace_id, "reminder.due", "reminder", r.id, audience=[r.user_id]
            )
        db.commit()
        fired += len(rows)
        if len(rows) < BATCH:
            return fired
