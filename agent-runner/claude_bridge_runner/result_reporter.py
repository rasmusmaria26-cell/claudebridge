"""Reports job outcomes to the server, spooling them to disk if the server is unreachable.

Reports are idempotent on the server (completing/failing an already-finished job returns the stored
outcome), so retrying after a network failure is always safe.
"""

import json
import logging
import os
import tempfile
from pathlib import Path

from .api_client import ApiClient, ApiError, NetworkError

log = logging.getLogger("claudebridge.runner.reporter")

REPORTED = "reported"
SPOOLED = "spooled"
REJECTED = "rejected"  # the server refused it (job stale/unknown): never retry


class ResultReporter:
    def __init__(self, api: ApiClient, state_dir: Path) -> None:
        self._api = api
        self._dir = Path(state_dir) / "pending"

    def _send(self, kind: str, job_id: str, body: dict) -> dict:
        if kind == "complete":
            return self._api.job_complete(job_id, body)
        return self._api.job_fail(job_id, body)

    def report(self, kind: str, job_id: str, body: dict) -> str:
        try:
            self._send(kind, job_id, body)
            return REPORTED
        except ApiError as exc:
            log.warning("server rejected %s for job %s: %s", kind, job_id, exc)
            return REJECTED
        except NetworkError as exc:
            log.error("could not report %s for job %s (%s); spooling to disk", kind, job_id, exc)
            self._spool(kind, job_id, body)
            return SPOOLED

    def _spool(self, kind: str, job_id: str, body: dict) -> None:
        self._dir.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self._dir, suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump({"kind": kind, "job_id": job_id, "body": body}, fh)
        os.replace(tmp, self._dir / f"{job_id}.{kind}.json")

    def flush_spool(self) -> int:
        """Retries spooled reports. Stops at the first network failure. Returns how many were sent."""
        if not self._dir.is_dir():
            return 0
        sent = 0
        for path in sorted(self._dir.glob("*.json")):
            try:
                item = json.loads(path.read_text(encoding="utf-8"))
                self._send(item["kind"], item["job_id"], item["body"])
            except NetworkError:
                break
            except (ApiError, ValueError, KeyError) as exc:
                log.warning("dropping spooled report %s: %s", path.name, exc)
            path.unlink(missing_ok=True)
            sent += 1
        return sent
