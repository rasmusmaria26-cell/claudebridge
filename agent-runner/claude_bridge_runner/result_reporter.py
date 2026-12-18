"""Reports job outcomes to the server, spooling them to disk if the server is unreachable.

Reports are idempotent on the server (completing/failing an already-finished job returns the stored
outcome), so retrying after a network failure is always safe.
"""

import json
import logging
import os
import re
import tempfile
from pathlib import Path

from .api_client import ApiClient, ApiError, NetworkError

log = logging.getLogger("claudebridge.runner.reporter")

REPORTED = "reported"
SPOOLED = "spooled"
REJECTED = "rejected"  # the server refused it (job stale/unknown): never retry

_WAF_HTML_RE = re.compile(r"<[^>]{0,200}>")


def _is_waf_block(exc: ApiError) -> bool:
    """Edge/Cloudflare WAF blocks HTML/CSS in summaries with non-JSON 403 pages."""
    return exc.status == 403 and exc.code != "forbidden"


def _strip_markup(text: str) -> str:
    cleaned = _WAF_HTML_RE.sub(" ", text).replace("<", "").replace(">", "")
    return re.sub(r"[ \t]+", " ", cleaned).strip() or "Completed (summary sanitized)."


def _sanitize_complete_body(body: dict, *, minimal: bool = False) -> dict:
    out = dict(body)
    if minimal:
        out["summary"] = (
            "Task completed (summary omitted because upstream WAF blocked its content; "
            "inspect the branch diff for details)."
        )
    elif isinstance(out.get("summary"), str):
        out["summary"] = (
            _strip_markup(out["summary"])
            + "\n\n(Note: HTML/markup stripped from summary after upstream WAF block.)"
        )[:5000]
    return out


class ResultReporter:
    def __init__(self, api: ApiClient, state_dir: Path) -> None:
        self._api = api
        self._dir = Path(state_dir) / "pending"

    def _send(self, kind: str, job_id: str, body: dict) -> dict:
        if kind == "complete":
            return self._api.job_complete(job_id, body)
        return self._api.job_fail(job_id, body)

    def _send_with_waf_fallback(self, kind: str, job_id: str, body: dict) -> dict:
        try:
            return self._send(kind, job_id, body)
        except ApiError as exc:
            if kind != "complete" or not _is_waf_block(exc):
                raise
            log.warning(
                "complete for job %s hit upstream 403 WAF block; retrying with stripped summary",
                job_id,
            )
            try:
                return self._send(kind, job_id, _sanitize_complete_body(body))
            except ApiError as exc2:
                if not _is_waf_block(exc2):
                    raise
                log.warning(
                    "stripped summary still blocked for job %s; retrying with minimal summary",
                    job_id,
                )
                return self._send(kind, job_id, _sanitize_complete_body(body, minimal=True))

    def report(self, kind: str, job_id: str, body: dict) -> str:
        try:
            self._send_with_waf_fallback(kind, job_id, body)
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
                self._send_with_waf_fallback(item["kind"], item["job_id"], item["body"])
            except NetworkError:
                break
            except (ApiError, ValueError, KeyError) as exc:
                log.warning("dropping spooled report %s: %s", path.name, exc)
            path.unlink(missing_ok=True)
            sent += 1
        return sent
