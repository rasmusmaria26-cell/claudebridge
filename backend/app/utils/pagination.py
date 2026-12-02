"""Opaque keyset cursors over (created_at, id)."""

import base64
import json
import uuid
from datetime import datetime

from app.utils.errors import AppError


def encode_cursor(created_at: datetime, row_id: uuid.UUID) -> str:
    raw = json.dumps([created_at.isoformat(), str(row_id)])
    return base64.urlsafe_b64encode(raw.encode()).decode()


def decode_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    try:
        ts, rid = json.loads(base64.urlsafe_b64decode(cursor.encode()))
        return datetime.fromisoformat(ts), uuid.UUID(rid)
    except (ValueError, TypeError):
        raise AppError("Invalid cursor", code="invalid_cursor") from None
