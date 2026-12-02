"""Periodic workflow advancement. The first pass runs at startup, which is what recovers
workflows after a backend restart: all state is in PostgreSQL, so advancing is enough."""

import logging

import anyio
import anyio.to_thread

from app.services import workflow_service

log = logging.getLogger("claudebridge.workflow_tick")
INTERVAL_SECONDS = 5


async def run_forever(interval: float = INTERVAL_SECONDS) -> None:
    while True:
        try:
            advanced = await anyio.to_thread.run_sync(workflow_service.tick_once)
            if advanced:
                log.info("advanced %d workflow(s)", advanced)
        except Exception:  # never let maintenance kill the server
            log.exception("workflow tick failed")
        await anyio.sleep(interval)
