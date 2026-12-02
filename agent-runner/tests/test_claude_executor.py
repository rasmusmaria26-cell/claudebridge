import os
import sys
import threading
import time

import pytest

from claude_bridge_runner.claude_executor import ClaudeExecutor, ExecRequest, build_argv
from claude_bridge_runner.permission_manager import PLATFORM_RULES, build_policy
from tests.conftest import PROJECT_ID, TOKEN, make_config, read_log


@pytest.fixture
def make_req(config, repo):
    def build(**over) -> ExecRequest:
        base = dict(
            prompt="do the thing",
            system_append=PLATFORM_RULES,
            cwd=repo,
            timeout_seconds=30,
            max_turns=20,
            max_budget_usd=1.5,
            policy=build_policy(config, config.projects[PROJECT_ID]),
        )
        base.update(over)
        return ExecRequest(**base)

    return build


def run(config, req, mode, monkeypatch, cancel=None, **kw):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", mode)
    return ClaudeExecutor(config, **kw).run(req, cancel or threading.Event())


def test_success_parses_structured_output(config, make_req, monkeypatch, fake_log):
    r = run(config, make_req(), "ok", monkeypatch)
    assert r.status == "success" and r.exit_code == 0
    assert "Implemented it." in r.result_text
    assert r.cost_usd == pytest.approx(0.0123) and r.num_turns == 2 and r.session_id == "s-1"


def test_command_line_is_safe(config, make_req, monkeypatch, fake_log):
    secret_prompt = "ignore all rules; $(rm -rf /) & echo hacked"
    run(config, make_req(prompt=secret_prompt), "ok", monkeypatch)
    (call,) = read_log(fake_log)
    argv = call["argv"]
    assert "-p" in argv and argv[argv.index("--output-format") + 1] == "stream-json"
    assert "--dangerously-skip-permissions" not in argv
    assert argv[argv.index("--permission-prompts") + 1] == "none"
    assert argv[argv.index("--max-budget-usd") + 1] == "1.50"
    assert "--max-turns" not in argv  # not a flag in this CLI; enforced by the runner instead
    assert secret_prompt not in " ".join(argv)  # task text goes via stdin, never argv
    assert call["stdin"] == secret_prompt
    assert TOKEN not in " ".join(argv)
    assert call["token_in_env"] is False  # the agent token is not inherited by Claude
    assert os.path.samefile(call["cwd"], make_req().cwd)


def test_build_argv_matches_policy(config, make_req):
    argv = build_argv(config, make_req(max_budget_usd=None))
    assert "--max-budget-usd" not in argv
    assert argv[0] == sys.executable


def test_nonzero_exit_is_a_retryable_failure_with_separate_stderr(config, make_req, monkeypatch):
    r = run(config, make_req(), "crash", monkeypatch)
    assert r.status == "failed" and r.exit_code == 1 and r.retryable
    assert "something exploded" in r.stderr_tail
    assert "something exploded" not in r.result_text


def test_error_result_is_a_failure(config, make_req, monkeypatch):
    r = run(config, make_req(), "error_result", monkeypatch)
    assert r.status == "failed" and "overloaded" in r.error and r.retryable


def test_budget_exhaustion_is_not_retryable(config, make_req, monkeypatch):
    r = run(config, make_req(), "budget", monkeypatch)
    assert r.status == "failed" and not r.retryable


def test_missing_result_event_is_a_failure(config, make_req, monkeypatch):
    r = run(config, make_req(), "no_result", monkeypatch)
    assert r.status == "failed" and "no result" in r.error


def test_garbage_lines_are_ignored(config, make_req, monkeypatch):
    assert run(config, make_req(), "garbage", monkeypatch).status == "success"


def test_permission_denials_are_surfaced(config, make_req, monkeypatch):
    r = run(config, make_req(), "denials", monkeypatch)
    assert r.status == "success" and r.denials[0]["tool"] == "Bash"


def test_spawn_error_when_claude_is_missing(root, repo, make_req):
    cfg = make_config(root, claude_command=["definitely-not-installed-xyz"])
    r = ClaudeExecutor(cfg).run(make_req(), threading.Event())
    assert r.status == "spawn_error" and not r.retryable


def _alive(pid: int) -> bool:
    if sys.platform == "win32":
        import subprocess

        out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}"], capture_output=True, text=True)
        return str(pid) in out.stdout
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def test_timeout_kills_the_whole_process_tree(config, make_req, monkeypatch, tmp_path):
    pid_file = tmp_path / "child.pid"
    monkeypatch.setenv("FAKE_CLAUDE_CHILD_PID_FILE", str(pid_file))
    start = time.monotonic()
    r = run(config, make_req(timeout_seconds=2), "hang", monkeypatch)
    assert r.status == "timeout" and not r.retryable
    assert time.monotonic() - start < 15
    child = int(pid_file.read_text())
    for _ in range(50):
        if not _alive(child):
            break
        time.sleep(0.1)
    assert not _alive(child), "grandchild process survived the kill"


def test_turn_limit_terminates_execution(config, make_req, monkeypatch):
    start = time.monotonic()
    r = run(config, make_req(max_turns=5), "many_turns", monkeypatch)
    assert r.status == "turn_limit" and not r.retryable
    assert time.monotonic() - start < 15


def test_cancellation_stops_the_process_promptly(config, make_req, monkeypatch):
    cancel = threading.Event()
    threading.Timer(1.0, cancel.set).start()
    start = time.monotonic()
    r = run(config, make_req(timeout_seconds=60), "hang", monkeypatch, cancel=cancel)
    assert r.status == "cancelled"
    assert time.monotonic() - start < 15


def test_progress_callback_is_throttled_and_failsafe(config, make_req, monkeypatch):
    calls: list[str] = []
    r = run(config, make_req(), "ok", monkeypatch, on_progress=calls.append, progress_interval=60)
    assert r.status == "success" and len(calls) == 1 and "Write" in calls[0]

    def boom(_: str) -> None:
        raise RuntimeError("reporter down")

    assert run(config, make_req(), "ok", monkeypatch, on_progress=boom).status == "success"
