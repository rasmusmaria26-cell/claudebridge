"""Who is online: a cheap, throttled "last seen" stamp on users.

Any authenticated user request and the dashboard WebSocket's keep-alive `ping` frames call `touch`.
An in-process throttle keeps this to roughly one tiny UPDATE per user per 30 seconds, and the UPDATE
itself is conditional, so several API processes never write the same row more than needed.
"""

import threading
import time
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import text

from app.database.session import SessionLocal

TOUCH_EVERY_SECONDS = 30
ONLINE_WINDOW_SECONDS = 90  # a ping every 30s means three missed beats before "offline"
_last: dict[uuid.UUID, float] = {}
_lock = threading.Lock()


def touch(user_id: uuid.UUID) -> None:
    """Records that the user is active now. Never raises: presence must not break a request."""
    now = time.monotonic()
    with _lock:
        if now - _last.get(user_id, -1e9) < TOUCH_EVERY_SECONDS:
            return
        _last[user_id] = now
        if len(_last) > 10_000:  # bound the map; entries only matter for 30s
            for k in [k for k, t in _last.items() if now - t > TOUCH_EVERY_SECONDS]:
                del _last[k]
    try:
        with SessionLocal() as db:
            db.execute(
                text(
                    "UPDATE users SET last_seen_at = now() WHERE id = :id AND "
                    "(last_seen_at IS NULL OR last_seen_at < now() - make_interval(secs => :s))"
                ),
                {"id": user_id, "s": TOUCH_EVERY_SECONDS - 5},
            )
            db.commit()
    except Exception:  # best effort
        with _lock:
            _last.pop(user_id, None)


def is_online(last_seen_at: datetime | None) -> bool:
    if last_seen_at is None:
        return False
    return datetime.now(UTC) - last_seen_at < timedelta(seconds=ONLINE_WINDOW_SECONDS)
