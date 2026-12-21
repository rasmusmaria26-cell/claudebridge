"""Local liveness and control files in state_dir, for `service status|stop` and the watcher thread.

- `status.json`: written every few seconds by a watcher thread. It proves the runner PROCESS is alive
  (pid, version, mode, last update); the server-side host status is the authority on whether the poll
  loop is healthy.
- `runner.stop`: a sentinel. Windows cannot deliver SIGTERM to another process, and `schtasks /End` is a
  hard kill that would orphan a running coding CLI, so `service stop` creates this file and the runner
  performs its normal graceful shutdown (stop the task, hand it back to the server).
"""

import json
import os
import threading
import time
from collections.abc import Callable
from pathlib import Path

STATUS_NAME = "status.json"
STOP_NAME = "runner.stop"
FRESH_SECONDS = 30.0


def status_path(state_dir: Path) -> Path:
    return state_dir / STATUS_NAME


def stop_path(state_dir: Path) -> Path:
    return state_dir / STOP_NAME


def write_status(state_dir: Path, data: dict) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    tmp = state_dir / (STATUS_NAME + ".tmp")
    tmp.write_text(json.dumps(data), encoding="utf-8")
    os.replace(tmp, status_path(state_dir))


def read_status(state_dir: Path) -> dict | None:
    try:
        data = json.loads(status_path(state_dir).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def is_fresh(status: dict | None, now: float | None = None) -> bool:
    if not status:
        return False
    updated = status.get("updated_at")
    return isinstance(updated, int | float) and (now or time.time()) - updated <= FRESH_SECONDS


def clear_status(state_dir: Path) -> None:
    for p in (status_path(state_dir), stop_path(state_dir)):
        try:
            p.unlink()
        except OSError:
            pass


def request_stop(state_dir: Path) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    stop_path(state_dir).write_text(str(time.time()), encoding="utf-8")


class ControlWatcher(threading.Thread):
    """Polls for the stop sentinel (1 s) and refreshes status.json (5 s) until halted."""

    def __init__(
        self,
        state_dir: Path,
        on_stop: Callable[[], None],
        describe: Callable[[], dict],
        *,
        interval: float = 1.0,
        status_every: float = 5.0,
    ) -> None:
        super().__init__(name="control-watcher", daemon=True)
        self._dir = state_dir
        self._on_stop = on_stop
        self._describe = describe
        self._interval = interval
        self._status_every = status_every
        self._halt = threading.Event()
        self._t0 = time.time()

    def halt(self) -> None:
        self._halt.set()

    def _publish(self) -> None:
        try:
            write_status(
                self._dir,
                {
                    "pid": os.getpid(),
                    "started_at": self._t0,
                    "updated_at": time.time(),
                    **self._describe(),
                },
            )
        except OSError:
            pass  # a full disk must not take the runner down

    def run(self) -> None:
        last = float("-inf")
        while not self._halt.is_set():
            if stop_path(self._dir).exists():
                try:
                    stop_path(self._dir).unlink()
                except OSError:
                    pass
                self._on_stop()
                return
            if time.monotonic() - last >= self._status_every:
                last = time.monotonic()
                self._publish()
            self._halt.wait(self._interval)
