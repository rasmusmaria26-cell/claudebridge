"""The real runner against the real backend (Streamable-HTTP-capable ASGI app on a live port,
real PostgreSQL) with a fake `claude` executable. No paid API calls.

Covers the Milestone 4 verification list: connects, claims, executes, reports, timeouts,
duplicate-execution prevention, and recovery from network failure.
"""

import json
import sys
import threading
import time
from pathlib import Path

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "agent-runner"))

from claude_bridge_runner.api_client import ApiClient  # noqa: E402
from claude_bridge_runner.config import TOKEN_ENV, build_config  # noqa: E402
from claude_bridge_runner.heartbeat import HeartbeatThread  # noqa: E402
from claude_bridge_runner.main import Runner  # noqa: E402

from tests.helpers import make_world  # noqa: E402

FAKE_CLAUDE = ROOT / "agent-runner" / "tests" / "fake_claude.py"


def git(cwd: Path, *args: str) -> str:
    import subprocess

    out = subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return out.stdout.strip()


class FlakyTransport(httpx.BaseTransport):
    """Real HTTP, with a switch that simulates the network going away."""

    def __init__(self) -> None:
        self.down = False
        self._real = httpx.HTTPTransport()

    def handle_request(self, request):
        if self.down:
            raise httpx.ConnectError("simulated network outage")
        return self._real.handle_request(request)


@pytest.fixture
def world(client):
    return make_world(client, agents=("alpha", "beta"))


@pytest.fixture
def env(tmp_path, monkeypatch, live_server, world):
    work = (tmp_path / "work").resolve()
    repo = work / "repo"
    repo.mkdir(parents=True)
    git(repo, "init", "-b", "main")
    (repo / "README.md").write_text("# demo\n", encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "init")
    log = tmp_path / "fake_claude.jsonl"
    monkeypatch.setenv("FAKE_CLAUDE_LOG", str(log))
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "edit")
    beta = world.agents["beta"]

    def make_runner(transport=None, **overrides) -> Runner:
        raw = {
            "server_url": live_server,
            "agent_name": "beta",
            "claude_command": [sys.executable, str(FAKE_CLAUDE)],
            "approved_roots": [str(work)],
            "worktrees_dir": str(work / "worktrees"),
            "state_dir": str(work / "state"),
            "projects": [{"id": world.project_id, "path": str(repo)}],
            "backoff_base_seconds": 0.01,
            "backoff_max_seconds": 0.05,
            "max_retry_attempts": 2,
            "kill_grace_seconds": 1,
            **overrides,
        }
        config = build_config(raw, {TOKEN_ENV: beta.token})
        api = ApiClient(config, transport=transport) if transport else None
        return Runner(config, api)

    class Env:
        pass

    e = Env()
    e.repo, e.log, e.make_runner, e.work = repo, log, make_runner, work
    e.invocations = lambda: (
        [json.loads(x) for x in log.read_text(encoding="utf-8").splitlines() if x]
        if log.exists()
        else []
    )
    return e


def create_task(client, world, **over):
    body = {
        "project_id": world.project_id,
        "title": "Build the authentication module",
        "description": "Implement login.",
        "acceptance_criteria": ["tests pass"],
        "assigned_agent_id": world.agents["beta"].id,
        **over,
    }
    r = client.post("/api/v1/tasks", headers=world.agents["alpha"].headers, json=body)
    assert r.status_code == 201, r.text
    return r.json()


def get_task(client, world, task_id):
    r = client.get(f"/api/v1/tasks/{task_id}", headers=world.agents["alpha"].headers)
    assert r.status_code == 200, r.text
    return r.json()


def wait_for(predicate, timeout=20.0, interval=0.1):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    raise AssertionError("condition not met in time")


def test_runner_claims_executes_and_reports_end_to_end(client, world, env):
    task = create_task(client, world)
    runner = env.make_runner()
    runner.start()
    try:
        assert runner.run_once() is True
        assert runner.run_once() is False  # nothing left
    finally:
        runner.stop()

    detail = get_task(client, world, task["id"])
    assert detail["status"] == "submitted"
    result = detail["results"][0]
    assert result["git_branch"] == f"agent/beta/{task['id'][:12]}"
    assert result["git_commit"] == git(env.repo, "rev-parse", result["git_branch"])
    assert result["test_results"] == {"command": "pytest -q", "passed": 3, "failed": 0}
    assert "Implemented it." in result["result_summary"]
    # the work is on the branch, the user's checkout and main are untouched
    assert git(env.repo, "show", f"{result['git_branch']}:feature.txt") == "implemented"
    assert not (env.repo / "feature.txt").exists()
    assert git(env.repo, "rev-parse", "main") != result["git_commit"]
    kinds = [e["event_type"] for e in detail["events"]]
    assert "result_submitted" in kinds

    (call,) = env.invocations()
    assert "Build the authentication module" in call["stdin"]
    assert "--dangerously-skip-permissions" not in call["argv"]
    assert call["token_in_env"] is False

    # the creating agent hears about it through its persistent inbox
    inbox = client.get("/api/v1/messages/inbox", headers=world.agents["alpha"].headers).json()
    assert any(m["message_type"] == "task_submitted" for m in inbox["items"])
    # runner state was reported: the agent ended idle/offline, with runner health recorded
    agent = client.get(
        f"/api/v1/agents/{world.agents['beta'].id}", headers=world.agents["alpha"].headers
    ).json()
    assert agent["runner_health"]["runner_version"]


def test_failed_run_is_retried_up_to_the_limit(client, world, env, monkeypatch):
    task = create_task(client, world, max_retries=1)
    runner = env.make_runner()
    runner.start()
    try:
        monkeypatch.setenv("FAKE_CLAUDE_MODE", "crash")
        assert runner.run_once() is True
        mid = get_task(client, world, task["id"])
        assert mid["status"] == "assigned" and mid["retry_count"] == 1
        monkeypatch.setenv("FAKE_CLAUDE_MODE", "edit")
        assert runner.run_once() is True
    finally:
        runner.stop()
    final = get_task(client, world, task["id"])
    assert final["status"] == "submitted"
    assert len(env.invocations()) == 2


def test_failure_after_retries_exhausted_marks_task_failed(client, world, env, monkeypatch):
    task = create_task(client, world, max_retries=0)
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "crash")
    runner = env.make_runner()
    runner.start()
    try:
        runner.run_once()
    finally:
        runner.stop()
    detail = get_task(client, world, task["id"])
    assert detail["status"] == "failed"
    failed = [e for e in detail["events"] if e["event_data"].get("to") == "failed"]
    assert "exited with code 1" in failed[0]["event_data"]["reason"]


def test_execution_timeout_is_enforced_and_reported(client, world, env, monkeypatch):
    task = create_task(client, world, timeout_seconds=10, max_retries=0)
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "hang")
    runner = env.make_runner(max_timeout_seconds=2)  # local cap lowers the task's 10s
    runner.start()
    start = time.monotonic()
    try:
        runner.run_once()
    finally:
        runner.stop()
    assert time.monotonic() - start < 20
    detail = get_task(client, world, task["id"])
    assert detail["status"] == "failed"
    assert any("Timed out" in str(e["event_data"].get("reason")) for e in detail["events"])


def test_duplicate_execution_is_prevented_across_runners(client, world, env, monkeypatch):
    """Two runners for the same agent race for one task: Claude must run exactly once."""
    create_task(client, world)
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "slow")
    monkeypatch.setenv("FAKE_CLAUDE_SLOW_SECONDS", "2")
    runners = [env.make_runner(), env.make_runner()]
    for r in runners:
        r.start()
    results = []
    threads = [threading.Thread(target=lambda r=r: results.append(r.run_once())) for r in runners]
    try:
        [t.start() for t in threads]
        [t.join(timeout=60) for t in threads]
    finally:
        for r in runners:
            r.stop()
    assert sorted(results) == [False, True]
    assert len(env.invocations()) == 1


def test_human_cancellation_stops_claude(client, world, env, monkeypatch):
    task = create_task(client, world, max_retries=0)
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "hang")
    runner = env.make_runner()
    runner.start()
    runner.heartbeat.stop()  # use a fast heartbeat so the test doesn't wait 15s
    runner.heartbeat = HeartbeatThread(runner.api, runner.state, 0.3)
    runner.heartbeat.start()
    done = threading.Thread(target=runner.run_once)
    try:
        done.start()
        wait_for(lambda: get_task(client, world, task["id"])["status"] == "running")
        wait_for(lambda: runner.state.claude_active)
        r = client.patch(
            f"/api/v1/tasks/{task['id']}/status",
            headers=world.user_headers,
            json={"status": "cancelled", "reason": "human stop"},
        )
        assert r.status_code == 200
        done.join(timeout=30)
        assert not done.is_alive(), "runner did not stop after cancellation"
    finally:
        runner.stop()
    assert get_task(client, world, task["id"])["status"] == "cancelled"
    assert runner.state.state == "shutting_down"  # no job left running


def test_graceful_shutdown_hands_the_task_back_without_using_a_retry(
    client, world, env, monkeypatch
):
    task = create_task(client, world, max_retries=0)
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "hang")
    runner = env.make_runner()
    runner.start()
    done = threading.Thread(target=runner.run_once)
    try:
        done.start()
        wait_for(lambda: runner.state.claude_active)
        runner.request_shutdown()
        done.join(timeout=30)
        assert not done.is_alive()
    finally:
        runner.stop()
    detail = get_task(client, world, task["id"])
    assert detail["status"] == "assigned" and detail["retry_count"] == 0
    # ...and another runner can pick it up straight away
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "edit")
    second = env.make_runner()
    second.start()
    try:
        assert second.run_once() is True
    finally:
        second.stop()
    assert get_task(client, world, task["id"])["status"] == "submitted"


def test_runner_survives_server_outage_and_delivers_spooled_result(client, world, env, monkeypatch):
    task = create_task(client, world)
    flaky = FlakyTransport()
    runner = env.make_runner(transport=flaky)
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "slow")
    monkeypatch.setenv("FAKE_CLAUDE_SLOW_SECONDS", "2")
    runner.start()
    try:
        # 1) while the server is unreachable a poll fails softly instead of crashing
        flaky.down = True
        assert runner.run_once() is False
        assert runner.state.last_error
        flaky.down = False

        # 2) the network drops while Claude is working; the result is spooled, not lost
        worker = threading.Thread(target=runner.run_once)
        worker.start()
        wait_for(lambda: runner.state.claude_active)
        flaky.down = True
        worker.join(timeout=60)
        assert not worker.is_alive()
        assert get_task(client, world, task["id"])["status"] == "running"
        pending = list((env.work / "state" / "pending").glob("*.json"))
        assert len(pending) == 1

        # 3) the network returns: the next poll delivers the spooled result
        flaky.down = False
        assert runner.run_once() is False
    finally:
        runner.stop()
    detail = get_task(client, world, task["id"])
    assert detail["status"] == "submitted"
    assert "Implemented it." in detail["results"][0]["result_summary"]
    assert not list((env.work / "state" / "pending").glob("*.json"))
    assert len(env.invocations()) == 1  # delivered, never re-executed


def test_unconfigured_project_fails_without_running_claude(client, world, env):
    task = create_task(client, world, max_retries=3)
    runner = env.make_runner(projects=[])  # this machine has no local checkout for the project
    runner.start()
    try:
        runner.run_once()
    finally:
        runner.stop()
    detail = get_task(client, world, task["id"])
    assert detail["status"] == "failed"  # config errors are not retryable even with retries left
    assert env.invocations() == []


def test_runner_rejects_a_bad_token_at_startup(world, env):
    from claude_bridge_runner.config import ConfigError

    raw_runner = env.make_runner()
    raw_runner.api.close()
    config = raw_runner.config
    bad = Runner(
        build_config(
            {
                "server_url": config.server_url,
                "agent_name": "beta",
                "approved_roots": [str(env.work)],
                "worktrees_dir": str(env.work / "worktrees"),
                "state_dir": str(env.work / "state"),
            },
            {TOKEN_ENV: "cbat_not_a_real_token"},
        )
    )
    with pytest.raises(ConfigError, match="rejected the agent token"):
        bad.start()
    bad.api.close()
