"""Periodic dispatcher for due reminders and scheduled messages (see workflow_tick)."""

import logging

import anyio
import anyio.to_thread

from app.database.session import SessionLocal
from app.services import reminder_service, scheduled_service

log = logging.getLogger("claudebridge.reminder_tick")
INTERVAL_SECONDS = 15


def tick() -> tuple[int, int]:
    """One pass: (reminders fired, scheduled messages sent). Safe to call concurrently."""
    with SessionLocal() as db:
        fired = reminder_service.fire_due(db)
    with SessionLocal() as db:
        sent = scheduled_service.dispatch_due(db)
    return fired, sent


async def run_forever(interval: float = INTERVAL_SECONDS) -> None:
    while True:
        try:
            fired, sent = await anyio.to_thread.run_sync(tick)
            if fired or sent:
                log.info("fired %d reminder(s), sent %d scheduled message(s)", fired, sent)
        except Exception:  # never let maintenance kill the server
            log.exception("reminder tick failed")
        await anyio.sleep(interval)
