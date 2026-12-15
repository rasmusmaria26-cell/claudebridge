"""Multi-lane Host Runner: hosts N agent lanes inside one runner process with a single host token.

Security properties:
- Authenticates to `/runner/host/*` with `CLAUDEBRIDGE_HOST_TOKEN`.
- Only adopts agents whose declared `executor` is locally allowed & installed, whose projects
  (if any) overlap `config.projects`, and within `config.max_hosted_agents`.
- Mints per-agent credentials into memory only (never written to `state_dir` or logs).
- Enforces `config.max_parallel_jobs` before claiming tasks so unrunnable claims never sit idle.
"""

import json
import logging
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

from .api_client import ApiClient, ApiError, NetworkError
from .config import ConfigError, RunnerConfig
from .executor_probe import probe_installed_executors
from .heartbeat import HeartbeatThread, RunnerState
from .inbox_listener import TaskListener
from .result_reporter import ResultReporter
from .task_executor import TaskExecutor
from .workspace_manager import WorkspaceManager

log = logging.getLogger("claudebridge.runner.host")


@dataclass
class AgentLane:
    agent_id: str
    name: str
    executor_kind: str
    api: ApiClient
    state: RunnerState
    reporter: ResultReporter
    listener: TaskListener
    executor: TaskExecutor
    heartbeat: HeartbeatThread | None = None
    active: bool = False


def _default_confirm(agent: dict) -> bool:
    if not sys.stdin or not sys.stdin.isatty():
        log.warning(
            "skipping unapproved hosted agent %s (%s): host_new_agents='ask' requires a TTY or host_new_agents='auto'",
            agent.get("name"),
            agent.get("id"),
        )
        return False
    reply = input(
        f"Adopt hosted agent '{agent.get('name')}' (tool={agent.get('executor')}, role={agent.get('role')})? [y/N] "
    )
    return reply.strip().lower() in ("y", "yes")


class HostRunner:
    HOST_SYNC_INTERVAL_SECONDS = 15.0

    def __init__(
        self,
        config: RunnerConfig,
        *,
        host_api: ApiClient | None = None,
        client_factory: Callable[[str], ApiClient] | None = None,
        confirm: Callable[[dict], bool] | None = None,
        probe: Callable[[RunnerConfig], tuple[str, ...]] | None = None,
    ) -> None:
        if not config.host_token:
            raise ConfigError("HostRunner requires CLAUDEBRIDGE_HOST_TOKEN")
        self.config = config
        self.host_api = host_api or ApiClient(config, token=config.host_token)
        self._make_client = client_factory or (lambda tok: ApiClient(config, token=tok))
        self._confirm = confirm or _default_confirm
        self._probe = probe or probe_installed_executors
        self.shutdown = threading.Event()
        self.poll_interval = config.poll_interval_seconds
        self._heartbeat_interval = 15.0
        self.installed_executors: tuple[str, ...] = ()
        self.host_id: str | None = None
        self.lanes: dict[str, AgentLane] = {}
        self._declined: set[str] = set()
        self._lanes_lock = threading.Lock()
        self._slots = threading.Semaphore(config.max_parallel_jobs)
        self._active_threads: list[threading.Thread] = []
        self._rr_index = 0
        self._last_sync = float("-inf")
        self._adopted_file = config.state_dir / "adopted_agents.json"

    def request_shutdown(self, *_: object) -> None:
        log.info("host shutdown requested")
        self.shutdown.set()
        with self._lanes_lock:
            for lane in self.lanes.values():
                if lane.state.state != "executing":
                    lane.state.set(state="shutting_down")
                lane.state.cancel.set()

    def _approved_ids(self) -> set[str]:
        try:
            data = json.loads(self._adopted_file.read_text(encoding="utf-8"))
            return {str(x) for x in data} if isinstance(data, list) else set()
        except (OSError, ValueError):
            return set()

    def _remember_approved(self, agent_id: str) -> None:
        ids = self._approved_ids() | {agent_id}
        self._adopted_file.parent.mkdir(parents=True, exist_ok=True)
        self._adopted_file.write_text(json.dumps(sorted(ids)), encoding="utf-8")

    def _allow_adoption(self, agent: dict) -> bool:
        aid = str(agent["id"])
        policy = self.config.host_new_agents
        if policy == "auto":
            return True
        if policy == "never":
            return False
        if aid in self._approved_ids():
            return True
        if aid in self._declined:
            return False
        if self._confirm(agent):
            self._remember_approved(aid)
            return True
        self._declined.add(aid)
        return False

    def _eligible(self, agent: dict) -> str | None:
        kind = agent.get("executor")
        if kind not in self.config.effective_allowed_executors() or kind not in self.installed_executors:
            return None
        pids = [str(p) for p in (agent.get("project_ids") or [])]
        if pids and not any(pid in self.config.projects for pid in pids):
            return None
        return str(kind)

    def start(self) -> None:
        self.installed_executors = self._probe(self.config)
        try:
            host = self.host_api.host_heartbeat(
                list(self.installed_executors), list(self.config.projects.keys())
            )
            self.host_id = str(host.get("id")) if host.get("id") else None
        except ApiError as exc:
            if exc.status in (401, 403):
                raise ConfigError(f"The server rejected the host token: {exc.message}") from None
            log.warning("initial host heartbeat failed: %s", exc)
        except NetworkError as exc:
            log.warning("host heartbeat unreachable on startup: %s", exc)
        self.sync_lanes(force=True)

    def sync_lanes(self, *, force: bool = False) -> int:
        now = time.monotonic()
        if not force and now - self._last_sync < self.HOST_SYNC_INTERVAL_SECONDS:
            return 0
        self._last_sync = now
        try:
            self.host_api.host_heartbeat(
                list(self.installed_executors), list(self.config.projects.keys())
            )
            agents = self.host_api.list_hosted_agents()
        except (ApiError, NetworkError) as exc:
            log.warning("host sync skipped: %s", exc)
            return 0

        added = 0
        for agent in agents:
            aid = str(agent.get("id") or "")
            if not aid:
                continue
            with self._lanes_lock:
                if aid in self.lanes:
                    continue
                if len(self.lanes) >= self.config.max_hosted_agents:
                    log.warning(
                        "max_hosted_agents (%d) reached; ignoring %s",
                        self.config.max_hosted_agents,
                        agent.get("name"),
                    )
                    break
            kind = self._eligible(agent)
            if kind is None or not self._allow_adoption(agent):
                continue
            try:
                minted = self.host_api.mint_hosted_agent_token(aid)
                token = str(minted["token"])
            except (ApiError, NetworkError, KeyError) as exc:
                log.warning("could not mint token for hosted agent %s: %s", aid, exc)
                continue

            lane = self._build_lane(agent, kind, token)
            if added == 0 and not self.lanes:
                try:
                    remote = lane.api.runner_config()
                    self.poll_interval = max(
                        self.poll_interval, float(remote["poll_interval_seconds"])
                    )
                    self._heartbeat_interval = float(remote["heartbeat_interval_seconds"])
                except (ApiError, NetworkError, KeyError):
                    pass
            hb = HeartbeatThread(lane.api, lane.state, self._heartbeat_interval)
            hb.start()
            lane.heartbeat = hb
            sent = lane.reporter.flush_spool()
            if sent:
                log.info("lane %s flushed %d spooled report(s)", lane.name, sent)
            with self._lanes_lock:
                self.lanes[aid] = lane
            added += 1
        return added

    def _build_lane(self, agent: dict, kind: str, token: str) -> AgentLane:
        aid = str(agent["id"])
        name = str(agent.get("name") or aid[:8])
        api = self._make_client(token)
        state = RunnerState()
        state.set(
            executor=kind,
            installed_executors=self.installed_executors,
            host_id=self.host_id,
        )
        spool_dir = self.config.state_dir / "lanes" / aid
        reporter = ResultReporter(api, spool_dir)
        listener = TaskListener(api)
        workspaces = WorkspaceManager(self.config, agent_name=name)
        executor = TaskExecutor(
            self.config,
            api,
            state,
            reporter,
            workspaces=workspaces,
            executor_kind=kind,
        )
        return AgentLane(
            agent_id=aid,
            name=name,
            executor_kind=kind,
            api=api,
            state=state,
            reporter=reporter,
            listener=listener,
            executor=executor,
        )

    def _run_lane_job(self, lane: AgentLane, claim: dict) -> None:
        try:
            lane.executor.execute(claim)
        finally:
            with self._lanes_lock:
                lane.active = False
            self._slots.release()

    def run_once(self) -> bool:
        """Polls eligible idle lanes up to `max_parallel_jobs`. Returns True if any job started."""
        self.sync_lanes()
        with self._lanes_lock:
            lanes = list(self.lanes.values())
        if not lanes:
            return False

        started_any = False
        n = len(lanes)
        start_idx = self._rr_index % n
        self._rr_index = (start_idx + 1) % n
        ordered = lanes[start_idx:] + lanes[:start_idx]

        for lane in ordered:
            if self.shutdown.is_set():
                break
            with self._lanes_lock:
                if lane.active:
                    continue
            if not self._slots.acquire(blocking=False):
                break
            claimed = False
            try:
                lane.state.set(state="polling")
                lane.reporter.flush_spool()
                claim = lane.listener.poll_task()
                if claim is None:
                    lane.state.set(state="idle")
                    continue
                claimed = True
                lane.state.set(last_error=None)
                with self._lanes_lock:
                    lane.active = True
                if self.config.max_parallel_jobs == 1:
                    try:
                        lane.executor.execute(claim)
                    finally:
                        with self._lanes_lock:
                            lane.active = False
                        self._slots.release()
                else:
                    t = threading.Thread(
                        target=self._run_lane_job, args=(lane, claim), daemon=True
                    )
                    t.start()
                    self._active_threads.append(t)
                started_any = True
                if self.config.max_parallel_jobs == 1:
                    break
            except (NetworkError, ApiError) as exc:
                lane.state.set(state="idle", last_error=str(exc)[:200])
                log.warning("lane %s poll failed: %s", lane.name, exc)
            finally:
                if not claimed:
                    self._slots.release()

        self._active_threads = [t for t in self._active_threads if t.is_alive()]
        return started_any

    def run_forever(self) -> None:
        self.start()
        try:
            while not self.shutdown.is_set():
                if not self.run_once():
                    self.shutdown.wait(self.poll_interval)
        finally:
            self.stop()

    def stop(self) -> None:
        self.shutdown.set()
        for t in list(self._active_threads):
            t.join(timeout=self.config.kill_grace_seconds + 2)
        with self._lanes_lock:
            lanes = list(self.lanes.values())
        for lane in lanes:
            lane.state.set(state="shutting_down")
            if lane.heartbeat:
                lane.heartbeat.stop()
            try:
                lane.api.agent_heartbeat("offline", lane.state.health())
            except (ApiError, NetworkError):
                pass
            lane.api.close()
        self.host_api.close()
