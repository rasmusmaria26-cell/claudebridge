import uuid
from typing import Any

from sqlalchemy.orm import Session

from app.core import event_dispatcher
from app.models import AuditLog
from app.models.enums import ActorType

_FORBIDDEN_KEYS = {"password", "token", "access_token", "refresh_token", "api_key", "secret"}


def _scrub(meta: dict[str, Any]) -> dict[str, Any]:
    """Defence in depth: never persist obviously secret-named fields."""
    return {k: ("[redacted]" if k.lower() in _FORBIDDEN_KEYS else v) for k, v in meta.items()}


def record(
    db: Session,
    *,
    action: str,
    actor_type: ActorType,
    actor_id: uuid.UUID | None = None,
    workspace_id: uuid.UUID | None = None,
    resource_type: str | None = None,
    resource_id: uuid.UUID | None = None,
    meta: dict[str, Any] | None = None,
    live_resource_id: bool = True,
) -> AuditLog:
    """Adds an audit row to the caller's transaction (caller commits).

    `live_resource_id=False` keeps the resource id out of the realtime event (the audit row still
    has it): used for private conversations, whose ids must not reach every workspace member."""
    entry = AuditLog(
        action=action,
        actor_type=actor_type,
        actor_id=actor_id,
        workspace_id=workspace_id,
        resource_type=resource_type,
        resource_id=resource_id,
        meta=_scrub(meta or {}),
    )
    db.add(entry)
    # Ids only; delivered to dashboards when (and only if) the transaction commits.
    event_dispatcher.notify(
        db,
        workspace_id,
        action,
        resource_type,
        resource_id if live_resource_id else None,
        {"actor_type": actor_type.value},
    )
    return entry
