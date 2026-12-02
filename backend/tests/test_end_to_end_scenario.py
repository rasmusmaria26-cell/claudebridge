"""The final integration scenario from the spec, against the real system:

real HTTP server + PostgreSQL + MCP over Streamable HTTP + the real runner code, with a mocked
`claude` executable (no paid API calls) working in a real git repository.
"""

import json
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

RUNNER_DIR = Path(__file__).resolve().parents[2] / "agent-runner"
sys.path.insert(0, str(RUNNER_DIR))

from claude_bridge_runner.config import TOKEN_ENV, build_config  # noqa: E402
from claude_bridge_runner.main import Runner  # noqa: E402
from websockets.sync.client import connect  # noqa: E402

from tests.helpers import Mcp, make_world  # noqa: E402

API = "/api/v1"
FAKE_CLAUDE = RUNNER_DIR / "tests" / "fake_claude.py"


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def make_repo(root: Path) -> Path:
    repo = root / "repo"
    repo.mkdir(parents=True)
    git(repo, "init", "-b", "main")
    (repo / "README.md").write_text("# employee system\n", encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "init")
    return repo


def runner_for(live_server, agent, project_id, root: Path) -> Runner:
    cfg = build_config(
        {
            "server_url": live_server,
            "agent_name": agent.name,
            "claude_command": [sys.executable, str(FAKE_CLAUDE)],
            "approved_roots": [str(root)],
            "worktrees_dir": str(root / "worktrees"),
            "state_dir": str(root / f"state-{agent.name}"),
            "poll_interval_seconds": 0.2,
            "backoff_base_seconds": 0.05,
            "backoff_max_seconds": 0.2,
            "projects": [{"id": project_id, "path": str(root / "repo")}],
        },
        {TOKEN_ENV: agent.token},
    )
    return Runner(cfg)


def ws_events(live_server, token, workspace_id):
    sock = connect(live_server.replace("http://", "ws://") + f"{API}/ws")
    sock.send(json.dumps({"type": "auth", "token": token, "workspace_id": workspace_id}))
    assert json.loads(sock.recv(timeout=5))["type"] == "ready"
    seen: list[dict] = []
    stop = threading.Event()

    def pump():
        while not stop.is_set():
            try:
                msg = json.loads(sock.recv(timeout=0.5))
            except TimeoutError:
                continue
            except Exception:
                return
            if msg["type"] == "event":
                seen.append(msg["event"])

    t = threading.Thread(target=pump, daemon=True)
    t.start()

    def close():
        stop.set()
        t.join(timeout=3)
        sock.close()

    return seen, close


def test_two_agents_collaborate_end_to_end(live_server, client, tmp_path, monkeypatch):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "commit")
    root = tmp_path.resolve() / "work"
    make_repo(root)

    # 1-2. Alpha and Beta register (a human provisions credentials; each agent then describes itself over MCP).
    w = make_world(client, agents=("alpha", "beta"))
    alpha, beta = w.agents["alpha"], w.agents["beta"]
    mcp_a, mcp_b = Mcp(f"{live_server}/mcp", alpha.token), Mcp(f"{live_server}/mcp", beta.token)
    me_a = mcp_a.call(
        "register_agent",
        display_name="alpha",
        role="coordinator",
        capabilities={"planning": True},
        runner_version="0.1.0",
    )
    me_b = mcp_b.call(
        "register_agent",
        display_name="beta",
        role="backend",
        capabilities={"python": True},
        runner_version="0.1.0",
    )
    assert me_a["role"] == "coordinator" and me_b["role"] == "backend"
    assert {a["name"] for a in mcp_a.call("list_agents")} == {"alpha", "beta"}

    seen, stop_ws = ws_events(
        live_server, w.user_headers["Authorization"].split(" ", 1)[1], w.workspace_id
    )
    try:
        # 3-4. Alpha messages Beta; Beta receives it.
        sent = mcp_a.call(
            "send_message",
            recipient_agent_id=beta.id,
            project_id=w.project_id,
            subject="Kickoff",
            content={"text": "Please build the auth module"},
            message_type="question",
            idempotency_key="kickoff-1",
        )
        assert sent["delivery_status"] == "queued"
        inbox = mcp_b.call("get_inbox")["items"]
        assert [m["subject"] for m in inbox] == ["Kickoff"] and inbox[0][
            "trust"
        ] == "untrusted_peer_message"

        # Shared project knowledge exists before the work starts.
        mcp_a.call(
            "save_project_memory",
            project_id=w.project_id,
            title="Auth requirements",
            content="JWT login, refresh rotation, argon2 hashing",
            category="project_context",
        )

        # 5. Alpha creates and delegates the task.
        task = mcp_a.call(
            "delegate_task",
            project_id=w.project_id,
            agent_id=beta.id,
            title="Implement the authentication module",
            description="See project context. Commit your work.",
            acceptance_criteria=["login works", "tests pass"],
            max_retries=1,
        )
        assert task["status"] == "assigned"

        # 6. Beta receives the assignment (inbox + task list) and accepts it.
        notice = [
            m for m in mcp_b.call("get_inbox")["items"] if m["message_type"] == "task_assigned"
        ]
        assert notice and notice[0]["correlation_id"] == task["id"]
        assert [t["id"] for t in mcp_b.call("list_tasks", assigned_to_me=True)["items"]] == [
            task["id"]
        ]
        assert mcp_b.call("accept_task", task_id=task["id"])["status"] == "accepted"

        # 7. Beta's real runner claims the task and executes the (mocked) Claude Code process.
        runner = runner_for(live_server, beta, w.project_id, root)
        runner.start()
        try:
            assert runner.run_once() is True  # a task was claimed and executed
            assert runner.run_once() is False  # nothing left: no duplicate execution
        finally:
            runner.stop()

        # 8-9. Beta's result is on the server; Alpha retrieves the evidence.
        detail = mcp_a.call("get_task", task_id=task["id"])
        assert detail["status"] == "submitted"
        result = detail["results"][0]
        assert result["git_branch"].startswith("agent/beta/") and result["git_commit"]
        assert result["test_results"] == {"command": "pytest -q", "passed": 3, "failed": 0}
        assert "committed_by_runner" in result["execution_metadata"]
        # The commit really exists on that branch in Beta's local repository.
        assert git(root / "repo", "rev-parse", result["git_branch"]).startswith(
            result["git_commit"][:10]
        )
        assert "feat: implemented by fake claude" in git(
            root / "repo", "log", "-1", "--format=%s", result["git_branch"]
        )
        assert "feature.txt" in git(
            root / "repo", "ls-tree", "-r", "--name-only", result["git_branch"]
        )
        # The user's own checkout was never touched.
        assert git(root / "repo", "branch", "--show-current") == "main"
        assert not (root / "repo" / "feature.txt").exists()

        # Alpha reviews and approves (the human-in-the-loop path is covered by the dashboard tests).
        assert mcp_a.call("request_review", task_id=task["id"])["status"] == "reviewing"
        assert mcp_a.call("approve_task", task_id=task["id"], note="great")["status"] == "completed"

        # 10. Both agents retrieve the same project memory and decisions.
        dec = mcp_a.call(
            "record_decision",
            project_id=w.project_id,
            title="Use argon2id",
            description="Password hashing",
            rationale="OWASP",
        )
        client.post(f"{API}/decisions/{dec['id']}/approve", headers=w.user_headers)
        for mcp in (mcp_a, mcp_b):
            hits = mcp.call("search_project_memory", query="refresh rotation")
            assert [h["title"] for h in hits] == ["Auth requirements"]
            ctx = mcp.call("get_project_context", project_id=w.project_id)
            assert [d["title"] for d in ctx["approved_decisions"]] == ["Use argon2id"]
            assert ctx["task_counts"] == {"completed": 1}
        assert (
            mcp_a.call("search_project_memory", query="argon2")[0]["id"]
            == mcp_b.call("search_project_memory", query="argon2")[0]["id"]
        )

        # 11. The dashboard reflects the correct statuses.
        h = w.user_headers
        ov = client.get(
            f"{API}/overview", headers=h, params={"workspace_id": w.workspace_id}
        ).json()
        assert ov["tasks_by_status"] == {"completed": 1} and ov["agents"]["total"] == 2
        assert ov["active_projects"] == 1 and ov["pending_approvals"] == 0
        tasks = client.get(
            f"{API}/tasks", headers=h, params={"workspace_id": w.workspace_id}
        ).json()["items"]
        assert [(t["title"], t["status"]) for t in tasks] == [
            ("Implement the authentication module", "completed")
        ]
        beta_row = next(
            a
            for a in client.get(
                f"{API}/agents", headers=h, params={"workspace_id": w.workspace_id}
            ).json()
            if a["name"] == "beta"
        )
        assert beta_row["status"] == "offline"  # the runner shut down gracefully and said so
        assert beta_row["current_task"] is None
        conv = client.get(
            f"{API}/messages", headers=h, params={"workspace_id": w.workspace_id}
        ).json()["items"]
        assert {"question", "task_assigned", "task_submitted", "task_approved"} <= {
            m["message_type"] for m in conv
        }
        activity = {
            a["action"]
            for a in client.get(
                f"{API}/activity", headers=h, params={"workspace_id": w.workspace_id, "limit": 100}
            ).json()["items"]
        }
        assert {
            "task.created",
            "task.accepted",
            "task.submitted",
            "task.approved",
            "message.sent",
        } <= activity

        # ...and it saw all of it live over the WebSocket.
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not {"task.approved", "task.submitted"} <= {
            e["kind"] for e in seen
        }:
            time.sleep(0.1)
        kinds = {e["kind"] for e in seen}
        assert {
            "task.created",
            "task.submitted",
            "task.approved",
            "message.sent",
            "agent.heartbeat",
        } <= kinds
        assert "Please build the auth module" not in json.dumps(seen)  # ids only, never content
    finally:
        stop_ws()


def test_two_runners_never_execute_the_same_task(live_server, client, tmp_path, monkeypatch):
    """Duplicate execution prevention under a real race: both runners poll at the same instant."""
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "ok")
    root = tmp_path.resolve() / "work"
    make_repo(root)
    w = make_world(client, agents=("alpha", "beta"))
    alpha, beta = w.agents["alpha"], w.agents["beta"]
    client.post(
        f"{API}/tasks",
        headers=alpha.headers,
        json={"project_id": w.project_id, "title": "only once", "assigned_agent_id": beta.id},
    )

    r1, r2 = (
        runner_for(live_server, beta, w.project_id, root),
        runner_for(live_server, beta, w.project_id, root),
    )
    # Separate state dirs, same agent identity: this is the misconfiguration the server must survive.
    r1.config = r1.config
    barrier = threading.Barrier(2)
    results: list[bool] = []

    def go(r):
        barrier.wait()
        results.append(r.run_once())

    threads = [threading.Thread(target=go, args=(r,)) for r in (r1, r2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    for r in (r1, r2):
        r.api.close()
    assert sorted(results) == [False, True]
    tasks = client.get(f"{API}/tasks", headers=alpha.headers).json()["items"]
    assert [t["status"] for t in tasks] == ["submitted"]
    detail = client.get(f"{API}/tasks/{tasks[0]['id']}", headers=alpha.headers).json()
    assert len(detail["results"]) == 1  # exactly one execution result


def test_cancelling_a_running_task_stops_the_runner(live_server, client, tmp_path, monkeypatch):
    """A human can stop an execution: the runner notices on its next heartbeat and kills Claude."""
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "slow")
    monkeypatch.setenv("FAKE_CLAUDE_SLOW_SECONDS", "60")
    root = tmp_path.resolve() / "work"
    make_repo(root)
    w = make_world(client, agents=("alpha", "beta"))
    alpha, beta = w.agents["alpha"], w.agents["beta"]
    task = client.post(
        f"{API}/tasks",
        headers=alpha.headers,
        json={"project_id": w.project_id, "title": "long job", "assigned_agent_id": beta.id},
    ).json()
    runner = runner_for(live_server, beta, w.project_id, root)
    runner.start()
    done = threading.Event()
    threading.Thread(target=lambda: (runner.run_once(), done.set()), daemon=True).start()
    try:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:  # wait until it is really running
            if (
                client.get(f"{API}/tasks/{task['id']}", headers=alpha.headers).json()["status"]
                == "running"
            ):
                break
            time.sleep(0.2)
        else:
            pytest.fail("task never started running")
        started = time.monotonic()
        r = client.patch(
            f"{API}/tasks/{task['id']}/status", headers=w.user_headers, json={"status": "cancelled"}
        )
        assert r.status_code == 200
        assert done.wait(40), "the runner did not stop after the task was cancelled"
        assert time.monotonic() - started < 40
        assert (
            client.get(f"{API}/tasks/{task['id']}", headers=alpha.headers).json()["status"]
            == "cancelled"
        )
    finally:
        runner.shutdown.set()
        runner.state.cancel.set()
        runner.stop()
