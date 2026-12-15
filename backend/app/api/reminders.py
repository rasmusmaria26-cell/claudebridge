"""Personal reminders and scheduled-message cancellation."""

import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Query, status

from app.api.deps import CurrentUser, DbSession, resolve_workspace_id
from app.schemas.channels import ReminderCreate, ReminderOut, ScheduledOut
from app.services import reminder_service, scheduled_service
from app.services.actor import Actor

router = APIRouter(tags=["reminders"])


@router.post("/reminders", response_model=ReminderOut, status_code=status.HTTP_201_CREATED)
def create_reminder(body: ReminderCreate, user: CurrentUser, db: DbSession) -> ReminderOut:
    ws = resolve_workspace_id(db, Actor(user=user), body.workspace_id)
    return reminder_service.create(db, user, ws, body)


@router.get("/reminders", response_model=list[ReminderOut])
def list_reminders(
    user: CurrentUser,
    db: DbSession,
    workspace_id: uuid.UUID,
    status: Annotated[Literal["pending", "fired", "dismissed", "active"], Query()] = "active",
) -> list[ReminderOut]:
    return reminder_service.list_for_user(db, user, workspace_id, status)


@router.post("/reminders/{reminder_id}/dismiss", response_model=ReminderOut)
def dismiss_reminder(reminder_id: uuid.UUID, user: CurrentUser, db: DbSession) -> ReminderOut:
    return reminder_service.dismiss(db, user, reminder_id)


@router.delete("/scheduled-messages/{scheduled_id}", response_model=ScheduledOut)
def cancel_scheduled(scheduled_id: uuid.UUID, user: CurrentUser, db: DbSession) -> ScheduledOut:
    return scheduled_service.cancel(db, user, scheduled_id)
