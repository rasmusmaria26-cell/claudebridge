"""Runner entry point: IDLE -> POLL -> CLAIM -> execute -> report -> IDLE, until shut down."""

import argparse
import logging
import signal
import sys
import threading
import time

from . import __version__, runlog
from .api_client import ApiClient, ApiError, NetworkError
from .config import ConfigError, RunnerConfig, load_config
from .heartbeat import HeartbeatThread, RunnerState
from .inbox_listener import TaskListener
from .result_reporter import ResultReporter
from .status_file import ControlWatcher, clear_status
from .task_executor import TaskExecutor

log = logging.getLogger("claudebridge.runner")


class SingleInstance:
    """Refuses to start twice for the same state dir (OS-level lock, released if we crash)."""

    def __init__(self, state_dir) -> None:
        state_dir.mkdir(parents=True, exist_ok=True)
        self._fh = open(state_dir / "runner.lock", "a+b")  # noqa: SIM115 - held for process life
        try:
            if sys.platform == "win32":
                import msvcrt

                self._fh.seek(0)
                msvcrt.locking(self._fh.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(self._fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise ConfigError(
                "Another runner is already using this state_dir; refusing to start a second one"
            ) from None


class Runner:
    def __init__(self, config: RunnerConfig, api: ApiClient | None = None) -> None:
        self.config = config
        self.api = api or ApiClient(config)
        self.state = RunnerState()
        self.state.set(executor=config.executor)
        self.shutdown = threading.Event()
        self.reporter = ResultReporter(self.api, config.state_dir)
        self.listener = TaskListener(self.api)
        self.executor = TaskExecutor(config, self.api, self.state, self.reporter)
        self.heartbeat: HeartbeatThread | None = None
        self.poll_interval = config.poll_interval_seconds
        self._failures = 0
        self._last_ci_watch = float("-inf")

    def request_shutdown(self, *_: object) -> None:
        """Graceful: stop polling; an executing task is stopped and handed back to the server."""
        log.info("shutdown requested")
        self.shutdown.set()
        if self.state.state != "executing":
            self.state.set(state="shutting_down")
        self.state.cancel.set()  # no-op when idle; stops Claude if a task is running

    def start(self) -> None:
        try:
            remote = self.api.runner_config()
            self.poll_interval = max(self.poll_interval, float(remote["poll_interval_seconds"]))
            interval = float(remote["heartbeat_interval_seconds"])
        except (ApiError, NetworkError, KeyError) as exc:
            if isinstance(exc, ApiError) and exc.status in (401, 403):
                raise ConfigError(f"The server rejected the agent token: {exc.message}") from None
            log.warning("could not fetch server runner config (%s); using defaults", exc)
            interval = 15.0
        self.heartbeat = HeartbeatThread(self.api, self.state, interval)
        self.heartbeat.start()
        sent = self.reporter.flush_spool()
        if sent:
            log.info("delivered %d spooled report(s) from a previous run", sent)

    def run_once(self) -> bool:
        """One poll cycle. Returns True if a task was executed."""
        self.state.set(state="polling")
        self.reporter.flush_spool()  # deliver anything left over from an outage (cheap no-op)
        try:
            claim = self.listener.poll_task()
        except NetworkError as exc:
            self._failures += 1
            delay = min(
                self.config.backoff_max_seconds,
                self.config.backoff_base_seconds * 2**self._failures,
            )
            log.warning("server unreachable (%s); retrying in %.0fs", exc, delay)
            self.state.set(state="idle", last_error=str(exc)[:200])
            self.shutdown.wait(delay)
            return False
        except ApiError as exc:
            log.error("claim rejected: %s", exc)
            self.state.set(state="idle", last_error=str(exc)[:200])
            self.shutdown.wait(self.poll_interval)
            return False
        self._failures = 0
        self.state.set(last_error=None)
        if claim is None:
            self.state.set(state="idle")
            self.sync_pull_requests()
            return False
        self.executor.execute(claim)
        return True

    CI_WATCH_INTERVAL_SECONDS = 30.0

    def sync_pull_requests(self) -> int:
        """While idle, re-reads pull requests the server wants CI for (and merges approved ones).

        Throttled, and a no-op unless some project opted in to GitHub delivery. Never raises.
        """
        if not any(p.github for p in self.config.projects.values()):
            return 0
        now = time.monotonic()
        if now - self._last_ci_watch < self.CI_WATCH_INTERVAL_SECONDS:
            return 0
        self._last_ci_watch = now
        sent = 0
        try:
            items = self.api.ci_watch()
        except (ApiError, NetworkError) as exc:
            log.debug("CI sync skipped: %s", exc)
            return 0
        for (
            item
        ) in items:  # one bad item (e.g. a task that just went back to assigned) skips only itself
            try:
                snap = self.executor.github.process_watch_item(item)
                if snap is not None:
                    self.api.report_ci(str(item["task_id"]), *snap)
                    sent += 1
            except (ApiError, NetworkError) as exc:
                log.debug("CI report for task %s skipped: %s", item.get("task_id"), exc)
            except Exception:  # GitHub trouble must never stop the runner loop
                log.exception("CI sync failed for task %s", item.get("task_id"))
        return sent

    def run_forever(self) -> None:
        self.start()
        try:
            while not self.shutdown.is_set():
                if not self.run_once():
                    self.shutdown.wait(self.poll_interval)
        finally:
            self.stop()

    def stop(self) -> None:
        self.state.set(state="shutting_down")
        if self.heartbeat:
            self.heartbeat.stop()
        try:
            self.api.agent_heartbeat("offline", self.state.health())
        except (ApiError, NetworkError):
            pass
        self.api.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="claude-bridge-runner")
    parser.add_argument("--config", default="runner.toml")
    parser.add_argument("--log-level", default="INFO")
    parser.add_argument("--once", action="store_true", help="poll once, run a task if any, exit")
    parser.add_argument("--version", action="version", version=__version__)
    args = parser.parse_args(argv)
    runlog.setup_logging(args.log_level)  # console only until the state dir is known
    try:
        config = load_config(args.config)
        lock = SingleInstance(config.state_dir)  # noqa: F841 - must stay referenced
        runlog.setup_logging(args.log_level, config.state_dir)  # adds the rotating file log
        clear_status(config.state_dir)  # a stale stop sentinel from a previous run must not stop us
        if config.host_token:
            from .host_runner import HostRunner

            runner: Runner | HostRunner = HostRunner(config)
        else:
            runner = Runner(config)
    except ConfigError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return 2
    signal.signal(signal.SIGINT, runner.request_shutdown)
    signal.signal(signal.SIGTERM, runner.request_shutdown)
    watcher = ControlWatcher(
        config.state_dir,
        runner.request_shutdown,
        lambda: {
            "version": __version__,
            "mode": "host" if config.host_token else "single",
            "server_url": config.server_url,
            "host_name": config.host_name,
            "state": getattr(getattr(runner, "state", None), "state", "hosting"),
        },
    )
    watcher.start()
    try:
        if args.once:
            runner.start()
            try:
                runner.run_once()
            finally:
                runner.stop()
        else:
            runner.run_forever()
    except ConfigError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        log.error("configuration error: %s", exc)
        return 2
    finally:
        watcher.halt()
        clear_status(config.state_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
