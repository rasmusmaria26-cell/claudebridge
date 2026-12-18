"""A stand-in for the `claude` CLI used ONLY by automated tests (no API calls, no cost).

Behaviour is selected with FAKE_CLAUDE_MODE. Every invocation appends a JSON record
(argv, cwd, stdin, whether the agent token leaked into the environment) to FAKE_CLAUDE_LOG.
Output mimics `claude -p --output-format stream-json --verbose`.
"""

import json
import os
import subprocess
import sys
import time

mode = os.environ.get("FAKE_CLAUDE_MODE", "ok")
stdin_text = sys.stdin.read()

log_path = os.environ.get("FAKE_CLAUDE_LOG")
if log_path:
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(
            json.dumps(
                {
                    "argv": sys.argv[1:],
                    "cwd": os.getcwd(),
                    "stdin": stdin_text,
                    "token_in_env": "CLAUDEBRIDGE_AGENT_TOKEN" in os.environ,
                    "mode": mode,
                    "env": {
                        k: v
                        for k, v in os.environ.items()
                        if k.startswith(("GIT_CONFIG", "CLAUDEBRIDGE_"))
                        or k in ("GH_TOKEN", "GITHUB_TOKEN", "MY_CUSTOM_SECRET")
                    },
                }
            )
            + "\n"
        )


def emit(obj: dict) -> None:
    print(json.dumps(obj), flush=True)


def assistant(tool: str | None = None) -> dict:
    content = (
        [{"type": "tool_use", "name": tool, "input": {}}]
        if tool
        else [{"type": "text", "text": "hi"}]
    )
    return {
        "type": "assistant",
        "message": {"role": "assistant", "content": content},
        "session_id": "s-1",
    }


def result(
    text: str, *, error: bool = False, subtype: str = "success", denials=None, turns=2
) -> dict:
    return {
        "type": "result",
        "subtype": subtype,
        "is_error": error,
        "result": text,
        "total_cost_usd": 0.0123,
        "num_turns": turns,
        "session_id": "s-1",
        "permission_denials": denials or [],
    }


def git(*args: str) -> None:
    subprocess.run(
        ["git", "-c", "user.name=fake", "-c", "user.email=fake@example.com", *args],
        check=True,
        capture_output=True,
    )


emit({"type": "system", "subtype": "init", "session_id": "s-1"})
FINAL = (
    'Implemented it.\n```json\n{"tests": {"command": "pytest -q", "passed": 3, "failed": 0}}\n```'
)

if mode in ("ok", "edit", "commit", "noop"):
    emit(assistant("Write"))
    if mode in ("edit", "commit"):
        with open("feature.txt", "w", encoding="utf-8") as fh:
            fh.write("implemented\n")
    if mode == "commit":
        git("add", "-A")
        git("commit", "-m", "feat: implemented by fake claude")
    emit(assistant())
    emit(result(FINAL))
    sys.exit(0)

if mode == "no_report":
    emit(assistant())
    emit(result("Done, no test block."))
    sys.exit(0)

if mode == "denials":
    emit(assistant("Bash"))
    emit(result(FINAL, denials=[{"tool_name": "Bash", "tool_input": {"command": "rm -rf /"}}]))
    sys.exit(0)

if mode == "crash":
    sys.stderr.write("fatal: something exploded\n")
    sys.exit(1)

if mode == "error_result":
    emit(assistant())
    emit(result("API error: overloaded", error=True, subtype="error_during_execution"))
    sys.exit(1)

if mode == "budget":
    emit(assistant())
    emit(result("budget exceeded", error=True, subtype="error_max_budget_usd"))
    sys.exit(1)

if mode == "no_result":
    emit(assistant())
    sys.exit(0)

if mode == "garbage":
    print("not json at all", flush=True)
    emit(assistant())
    emit(result(FINAL))
    sys.exit(0)

if mode == "hang":
    # Spawn a grandchild so tests can verify the whole process tree is terminated.
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(600)"])
    pid_file = os.environ.get("FAKE_CLAUDE_CHILD_PID_FILE")
    if pid_file:
        with open(pid_file, "w", encoding="utf-8") as fh:
            fh.write(str(child.pid))
    emit(assistant("Read"))
    time.sleep(600)
    sys.exit(0)

if mode == "many_turns":
    for _ in range(50):
        emit(assistant("Read"))
    time.sleep(600)
    sys.exit(0)

if mode == "slow":  # long enough to be observed/cancelled by a test, then succeeds
    emit(assistant("Read"))
    for _ in range(int(os.environ.get("FAKE_CLAUDE_SLOW_SECONDS", "3")) * 10):
        time.sleep(0.1)
    emit(result(FINAL))
    sys.exit(0)

sys.stderr.write(f"unknown fake mode {mode}\n")
sys.exit(3)
