"""Shared runner state and the heartbeat thread.

The server distinguishes: agent online, runner idle, runner executing, Claude process active,
agent disconnected. This module is the source of that information.
"""

import logging
import threading
import time

from . import __version__
from .api_client import ApiClient, ApiError, NetworkError

log = logging.getLogger("claudebridge.runner.heartbeat")


class RunnerState:
    """Thread-safe snapshot of what the runner is doing."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.state = "idle"  # idle | polling | executing | shutting_down | offline_server
        # True while the executor runs (any tool; the name is kept for compatibility).
        self.claude_active = False
        self.executor = "claude"  # which tool this runner drives: claude | codex | agy
        self.installed_executors: tuple[str, ...] = ()
        self.host_id: str | None = None
        self.branch: str | None = None  # git branch of the task being executed
        self.task_id: str | None = None
        self.job_id: str | None = None
        self.cancel = threading.Event()  # set => stop the current execution
        self.job_lost = False  # server no longer considers this job ours
        self.last_error: str | None = None

    def set(self, **kw) -> None:
        with self._lock:
            for k, v in kw.items():
                setattr(self, k, v)

    def begin_job(self, task_id: str, job_id: str) -> None:
        with self._lock:
            self.state = "executing"
            self.task_id, self.job_id = task_id, job_id
            self.cancel = threading.Event()
            self.job_lost = False

    def end_job(self) -> None:
        with self._lock:
            self.state = "idle"
            self.claude_active = False
            self.branch = None
            self.task_id = self.job_id = None

    def health(self) -> dict:
        with self._lock:
            out: dict = {
                "runner_state": self.state,
                "claude_active": self.claude_active,
                "executor": self.executor,
                "current_branch": self.branch,
                "current_task_id": self.task_id,
                "current_job_id": self.job_id,
                "last_error": self.last_error,
                "runner_version": __version__,
            }
            if self.installed_executors:
                out["installed_executors"] = list(self.installed_executors)
            if self.host_id:
                out["host_id"] = self.host_id
            return out

    def agent_status(self) -> str:
        with self._lock:
            if self.state == "executing":
                return "busy"
            if self.state == "shutting_down":
                return "offline"
            return "idle"


class HeartbeatThread(threading.Thread):
    """Sends agent heartbeats and, while a job runs, job heartbeats (which carry cancellation)."""

    def __init__(self, api: ApiClient, state: RunnerState, interval: float = 15.0) -> None:
        super().__init__(name="heartbeat", daemon=True)
        self._api, self._state, self.interval = api, state, interval
        self._halt = threading.Event()

    def stop(self) -> None:
        self._halt.set()

    def run(self) -> None:
        while not self._halt.is_set():
            self.beat()
            self._halt.wait(self.interval)

    def beat(self) -> None:
        job_id = self._state.job_id
        if job_id:
            try:
                resp = self._api.job_heartbeat(job_id)
                if resp.get("cancel_requested"):
                    log.warning("server requested cancellation of job %s", job_id)
                    self._state.cancel.set()
            except ApiError as exc:
                if exc.status in (404, 409):  # stale/finished/unknown job: stop working on it
                    log.warning("job %s is no longer ours (%s); stopping", job_id, exc.code)
                    self._state.set(job_lost=True)
                    self._state.cancel.set()
            except NetworkError as exc:
                log.warning("job heartbeat failed: %s", exc)
        try:
            self._api.agent_heartbeat(self._state.agent_status(), self._state.health())
        except (ApiError, NetworkError) as exc:
            self._state.set(last_error=str(exc)[:200])
            log.warning("agent heartbeat failed: %s", exc)


def now() -> float:  # indirection for tests
    return time.monotonic()
