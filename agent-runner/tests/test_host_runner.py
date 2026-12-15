import threading
import time
from types import SimpleNamespace

from claude_bridge_runner.config import HOST_TOKEN_ENV, build_config
from claude_bridge_runner.host_runner import HostRunner


def _config(tmp_path, **extra):
    repo = tmp_path / "repo"
    wt = tmp_path / "wt"
    repo.mkdir(exist_ok=True)
    wt.mkdir(exist_ok=True)
    raw = {
        "server_url": "http://127.0.0.1:8010",
        "host_name": "laptop-1",
        "approved_roots": [str(tmp_path)],
        "worktrees_dir": str(wt),
        "state_dir": str(tmp_path / "state"),
        "projects": [{"id": "11111111-1111-4111-8111-111111111111", "path": str(repo)}],
        "allowed_executors": ["claude", "codex", "agy"],
        "host_new_agents": "auto",
        "require_git": False,
    }
    raw.update(extra)
    return build_config(raw, {HOST_TOKEN_ENV: "cbht_test_host"})


class FakeHostApi:
    def __init__(self, agents):
        self.agents = agents
        self.heartbeats = []
        self.minted = []
        self.closed = False

    def host_heartbeat(self, installed, project_ids):
        self.heartbeats.append((installed, project_ids))
        return {"id": "host-1"}

    def list_hosted_agents(self):
        return list(self.agents)

    def mint_hosted_agent_token(self, agent_id):
        tok = f"cbat_mem_{agent_id}"
        self.minted.append((agent_id, tok))
        return {"agent_id": agent_id, "token": tok}

    def close(self):
        self.closed = True


class FakeLaneApi:
    def __init__(self, token, claims):
        self.token = token
        self.claims = list(claims)
        self.heartbeats = []
        self.completed = []
        self.closed = False

    def runner_config(self):
        return {"poll_interval_seconds": 1.0, "heartbeat_interval_seconds": 60.0}

    def agent_heartbeat(self, status, health):
        self.heartbeats.append((status, health))

    def claim(self):
        return self.claims.pop(0) if self.claims else None

    def job_complete(self, job_id, body):
        self.completed.append((job_id, body))
        return {"id": job_id}

    def job_fail(self, job_id, body):
        self.completed.append((job_id, body))
        return {"id": job_id}

    def close(self):
        self.closed = True


def _claim(task_id: str, title: str):
    return {
        "job_id": f"job-{task_id}",
        "attempt_number": 1,
        "task": {
            "id": task_id,
            "project_id": "11111111-1111-4111-8111-111111111111",
            "title": title,
            "description": "do work",
        },
        "limits": {"timeout_seconds": 30, "max_turns": 5},
    }


def test_host_runner_adopts_lanes_keeps_tokens_in_memory_only(tmp_path):
    cfg = _config(tmp_path)
    agents = [
        {"id": "a1", "name": "codex-1", "role": "backend", "executor": "codex", "project_ids": ["11111111-1111-4111-8111-111111111111"]},
        {"id": "a2", "name": "agy-1", "role": "frontend", "executor": "agy", "project_ids": []},
        {"id": "a3", "name": "other-proj", "role": "x", "executor": "claude", "project_ids": ["22222222-2222-4222-8222-222222222222"]},
    ]
    host_api = FakeHostApi(agents)
    lane_clients = {}
    hr = HostRunner(
        cfg,
        host_api=host_api,
        client_factory=lambda tok: lane_clients.setdefault(tok, FakeLaneApi(tok, [])),
        probe=lambda _c: ("claude", "codex", "agy"),
    )
    hr.start()
    try:
        assert set(hr.lanes) == {"a1", "a2"}
        assert hr.lanes["a1"].executor_kind == "codex"
        assert hr.lanes["a2"].executor_kind == "agy"
        assert hr.lanes["a1"].reporter._dir == cfg.state_dir / "lanes" / "a1" / "pending"
        # No plaintext lane or host token written anywhere under state_dir.
        for f in cfg.state_dir.rglob("*"):
            if f.is_file():
                text = f.read_text(encoding="utf-8", errors="replace")
                assert "cbat_mem_" not in text
                assert "cbht_test_host" not in text
    finally:
        hr.stop()
    assert host_api.closed


def test_host_new_agents_policy_never_and_ask(tmp_path):
    agents = [{"id": "a1", "name": "agy-1", "role": "ui", "executor": "agy", "project_ids": []}]
    never_cfg = _config(tmp_path, host_new_agents="never")
    hr_never = HostRunner(
        never_cfg,
        host_api=FakeHostApi(agents),
        client_factory=lambda tok: FakeLaneApi(tok, []),
        probe=lambda _c: ("agy",),
    )
    hr_never.start()
    hr_never.stop()
    assert hr_never.lanes == {}

    asks = []
    ask_cfg = _config(tmp_path, host_new_agents="ask")
    hr_ask = HostRunner(
        ask_cfg,
        host_api=FakeHostApi(agents),
        client_factory=lambda tok: FakeLaneApi(tok, []),
        confirm=lambda a: (asks.append(a["id"]), True)[1],
        probe=lambda _c: ("agy",),
    )
    hr_ask.start()
    hr_ask.stop()
    assert asks == ["a1"]
    assert "a1" in hr_ask.lanes

    # Second startup with the same state_dir remembers the approval without asking again.
    asks2 = []
    hr_ask2 = HostRunner(
        ask_cfg,
        host_api=FakeHostApi(agents),
        client_factory=lambda tok: FakeLaneApi(tok, []),
        confirm=lambda a: (asks2.append(a["id"]), True)[1],
        probe=lambda _c: ("agy",),
    )
    hr_ask2.start()
    hr_ask2.stop()
    assert asks2 == []
    assert "a1" in hr_ask2.lanes


def test_max_hosted_agents_and_parallel_slot_limit(tmp_path, monkeypatch):
    cfg = _config(tmp_path, max_hosted_agents=2, max_parallel_jobs=2)
    agents = [
        {"id": "a1", "name": "l1", "role": "d", "executor": "codex", "project_ids": []},
        {"id": "a2", "name": "l2", "role": "d", "executor": "agy", "project_ids": []},
        {"id": "a3", "name": "l3", "role": "d", "executor": "claude", "project_ids": []},
    ]
    concurrent = {"now": 0, "peak": 0}
    lock = threading.Lock()
    barrier = threading.Barrier(2, timeout=3)

    def fake_make_executor(_cfg, _progress, kind=None):
        def run(_req, _cancel):
            with lock:
                concurrent["now"] += 1
                concurrent["peak"] = max(concurrent["peak"], concurrent["now"])
            barrier.wait()
            time.sleep(0.02)
            with lock:
                concurrent["now"] -= 1
            return SimpleNamespace(
                status="success",
                exit_code=0,
                result_text='done\n```json\n{"tests": {"passed": 1}}\n```',
                error="",
                cost_usd=None,
                num_turns=1,
                session_id=None,
                stderr_tail="",
                denials=[],
                duration_seconds=0.05,
                retryable=True,
            )

        return SimpleNamespace(run=run)

    monkeypatch.setattr("claude_bridge_runner.task_executor.make_executor", fake_make_executor)
    hr = HostRunner(
        cfg,
        host_api=FakeHostApi(agents),
        client_factory=lambda tok: FakeLaneApi(
            tok, [_claim(f"t-{tok[-2:]}", f"Task {tok[-2:]}")]
        ),
        probe=lambda _c: ("claude", "codex", "agy"),
    )
    hr.start()
    try:
        assert len(hr.lanes) == 2
        assert hr.run_once() is True
        hr.stop()
        assert concurrent["peak"] == 2
    finally:
        hr.stop()
