"""Real-time dashboard events.

Publishing uses PostgreSQL `pg_notify` inside the caller's transaction, so an event is delivered
only if (and when) the change commits, and it reaches every API process. Each process runs one
listener that fans events out to its connected WebSocket clients. Payloads carry ids only (never
message content or secrets); clients refetch what they need through the normal authorized API.
"""

import asyncio
import json
import logging
import threading
import uuid
from datetime import UTC, datetime
from typing import Any

import anyio
import psycopg
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from app.config import get_settings

log = logging.getLogger("claudebridge.events")
CHANNEL = "cb_events"
MAX_PAYLOAD = 7000  # pg_notify limit is 8000 bytes
QUEUE_SIZE = 200


def notify(
    db: Session,
    workspace_id: uuid.UUID | None,
    kind: str,
    resource_type: str | None = None,
    resource_id: uuid.UUID | None = None,
    data: dict[str, Any] | None = None,
    *,
    audience: list[uuid.UUID] | None = None,
) -> None:
    """Queues an event on the current transaction. Events without a workspace are dropped.

    `audience` restricts delivery to those user ids (private chat, personal reminders); the list
    is stripped before the event reaches a client."""
    if workspace_id is None:
        return
    payload = {
        "workspace_id": str(workspace_id),
        "kind": kind,
        "resource_type": resource_type,
        "resource_id": str(resource_id) if resource_id else None,
        "data": data or {},
        "ts": datetime.now(UTC).isoformat(),
    }
    if audience is not None:
        payload["audience"] = [str(u) for u in audience]
    raw = json.dumps(payload, default=str)
    if len(raw.encode()) > MAX_PAYLOAD:
        payload["data"] = {}
        raw = json.dumps(payload, default=str)
    db.execute(text("SELECT pg_notify(:channel, :payload)"), {"channel": CHANNEL, "payload": raw})


class Subscription:
    def __init__(self, workspace_id: uuid.UUID, user_id: uuid.UUID | None = None) -> None:
        self.workspace_id = workspace_id
        self.user_id = user_id
        self.queue: asyncio.Queue[dict] = asyncio.Queue(maxsize=QUEUE_SIZE)
        self.overflowed = False


class Hub:
    """Per-process fan-out from the Postgres listener to WebSocket subscribers."""

    def __init__(self) -> None:
        self._subs: dict[uuid.UUID, set[Subscription]] = {}

    def subscribe(self, workspace_id: uuid.UUID, user_id: uuid.UUID | None = None) -> Subscription:
        sub = Subscription(workspace_id, user_id)
        self._subs.setdefault(workspace_id, set()).add(sub)
        return sub

    def unsubscribe(self, sub: Subscription) -> None:
        subs = self._subs.get(sub.workspace_id)
        if subs:
            subs.discard(sub)
            if not subs:
                self._subs.pop(sub.workspace_id, None)

    def publish(self, event: dict) -> None:
        try:
            ws_id = uuid.UUID(event["workspace_id"])
        except (KeyError, ValueError):
            return
        audience = event.get("audience")
        if audience is not None:
            event = {k: v for k, v in event.items() if k != "audience"}
        for sub in list(self._subs.get(ws_id, ())):
            if audience is not None and (sub.user_id is None or str(sub.user_id) not in audience):
                continue
            try:
                sub.queue.put_nowait(event)
            except asyncio.QueueFull:
                # A slow client must not stall others: drop its backlog and tell it to resync.
                sub.overflowed = True
                while not sub.queue.empty():
                    sub.queue.get_nowait()

    @property
    def subscriber_count(self) -> int:
        return sum(len(s) for s in self._subs.values())


hub = Hub()


def _dsn() -> str:
    url = make_url(get_settings().database_url).set(drivername="postgresql")
    return url.render_as_string(hide_password=False)


def _listen_blocking(loop: asyncio.AbstractEventLoop, stop: threading.Event) -> None:
    """Blocking LISTEN loop (runs in a thread so it works on any event loop, including the
    Windows Proactor loop that psycopg's async mode cannot use)."""
    backoff = 1.0
    while not stop.is_set():
        try:
            with psycopg.connect(_dsn(), autocommit=True) as conn:
                conn.execute(f"LISTEN {CHANNEL}")
                backoff = 1.0
                while not stop.is_set():
                    for note in conn.notifies(timeout=1.0):
                        try:
                            event = json.loads(note.payload)
                        except ValueError:
                            log.warning("dropped malformed event payload")
                            continue
                        loop.call_soon_threadsafe(hub.publish, event)
                        if stop.is_set():
                            break
        except Exception:
            if stop.is_set():
                return
            log.exception("event listener lost its connection; retrying in %.0fs", backoff)
            stop.wait(backoff)
            backoff = min(backoff * 2, 30.0)


async def run_listener() -> None:
    """Keeps a dedicated LISTEN connection open (reconnecting with backoff) and feeds the hub."""
    loop = asyncio.get_running_loop()
    stop = threading.Event()
    thread = threading.Thread(
        target=_listen_blocking, args=(loop, stop), name="cb-event-listener", daemon=True
    )
    thread.start()
    try:
        await anyio.sleep_forever()
    finally:
        stop.set()
