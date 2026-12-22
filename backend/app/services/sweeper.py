"""Background maintenance loop: recovers jobs whose runner stopped heartbeating.

Runs inside the API process. Each pass is idempotent and uses row locks with SKIP LOCKED, so
several API replicas can run it safely.
"""

import logging

import anyio
import anyio.to_thread

from app.database.session import SessionLocal
from app.services import pairing_service, runner_service

log = logging.getLogger("claudebridge.sweeper")
INTERVAL_SECONDS = 30


def sweep_once() -> int:
    with SessionLocal() as db:
        return runner_service.recover_stale_jobs(db)


def sweep_pairings_once() -> int:
    with SessionLocal() as db:
        return pairing_service.sweep(db)


async def run_forever(interval: float = INTERVAL_SECONDS) -> None:
    while True:
        try:
            recovered = await anyio.to_thread.run_sync(sweep_once)
            if recovered:
                log.warning("recovered %d stale runner job(s)", recovered)
            await anyio.to_thread.run_sync(sweep_pairings_once)
        except Exception:  # never let maintenance kill the server
            log.exception("sweeper pass failed")
        await anyio.sleep(interval)
