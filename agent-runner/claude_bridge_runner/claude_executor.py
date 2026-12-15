"""Runs Claude Code as a controlled, non-interactive subprocess.

Notes on the CLI contract (verified against Claude Code 2.1.x `claude --help`):
- There is no `--max-turns` flag, so the turn limit is enforced here by counting assistant messages
  in the `stream-json` output and terminating the process when the limit is exceeded.
- `--max-budget-usd` is passed through to Claude Code.
- The prompt is written to stdin (not argv): no shell, no argv-length limits, and task text never
  appears in the process list.
- The agent token is removed from the child's environment, and credentials are never put in argv.
"""

import json
import os
import signal
import subprocess
import sys
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from .config import HOST_TOKEN_ENV, TOKEN_ENV, RunnerConfig
from .permission_manager import PermissionPolicy, cli_permission_args, summarize_denials

STDERR_TAIL_CHARS = 8000


@dataclass
class ExecRequest:
    prompt: str
    system_append: str
    cwd: Path
    timeout_seconds: int
    max_turns: int
    max_budget_usd: float | None
    policy: PermissionPolicy


@dataclass
class ExecResult:
    status: str  # success | failed | timeout | turn_limit | cancelled | spawn_error
    exit_code: int | None = None
    result_text: str = ""
    error: str = ""
    cost_usd: float | None = None
    num_turns: int = 0
    session_id: str | None = None
    stderr_tail: str = ""
    denials: list[dict] = field(default_factory=list)
    duration_seconds: float = 0.0
    retryable: bool = True


def build_argv(config: RunnerConfig, req: ExecRequest) -> list[str]:
    argv = [
        *(config.command_for("claude") or ("claude",)),
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        *cli_permission_args(req.policy),
        "--append-system-prompt",
        req.system_append,
    ]
    if req.max_budget_usd is not None:
        argv += ["--max-budget-usd", f"{req.max_budget_usd:.2f}"]
    return argv


def child_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k not in (TOKEN_ENV, HOST_TOKEN_ENV)}
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


def kill_tree(proc: subprocess.Popen, grace: float) -> None:
    """Terminates the process and everything it spawned."""
    if proc.poll() is not None:
        return
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, check=False
        )
    else:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    try:
        proc.wait(timeout=grace + 5)
    except subprocess.TimeoutExpired:  # pragma: no cover - last resort
        proc.kill()


class ClaudeExecutor:
    def __init__(
        self,
        config: RunnerConfig,
        on_progress: Callable[[str], None] | None = None,
        progress_interval: float = 10.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._c = config
        self._on_progress = on_progress
        self._progress_interval = progress_interval
        self._clock = clock

    def run(self, req: ExecRequest, cancel: threading.Event) -> ExecResult:
        started = self._clock()
        argv = build_argv(self._c, req)
        creation = {}
        if sys.platform == "win32":
            creation["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            creation["start_new_session"] = True
        try:
            proc = subprocess.Popen(
                argv,
                cwd=req.cwd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=child_env(),
                shell=False,
                **creation,
            )
        except (OSError, ValueError) as exc:
            return ExecResult(
                "spawn_error", error=f"Could not start Claude Code: {exc}", retryable=False
            )

        state = _StreamState(self._on_progress, self._progress_interval, self._clock)
        stderr_tail: deque[str] = deque()
        threads = [
            threading.Thread(target=_write_stdin, args=(proc, req.prompt), daemon=True),
            threading.Thread(target=_read_stdout, args=(proc, state), daemon=True),
            threading.Thread(target=_read_stderr, args=(proc, stderr_tail), daemon=True),
        ]
        for t in threads:
            t.start()

        deadline = started + req.timeout_seconds
        killed_for: str | None = None
        while proc.poll() is None:
            if cancel.is_set():
                killed_for = "cancelled"
            elif self._clock() > deadline:
                killed_for = "timeout"
            elif state.assistant_turns > req.max_turns:
                killed_for = "turn_limit"
            if killed_for:
                kill_tree(proc, self._c.kill_grace_seconds)
                break
            time.sleep(0.05)
        for t in threads:
            t.join(timeout=5)

        duration = self._clock() - started
        tail = "".join(stderr_tail)[-STDERR_TAIL_CHARS:]
        base = dict(
            exit_code=proc.returncode,
            cost_usd=state.cost_usd,
            num_turns=state.result_turns or state.assistant_turns,
            session_id=state.session_id,
            stderr_tail=tail,
            denials=summarize_denials(state.denials),
            duration_seconds=duration,
            result_text=state.result_text,
        )
        if killed_for == "cancelled":
            return ExecResult("cancelled", error="Execution was cancelled", retryable=False, **base)
        if killed_for == "timeout":
            return ExecResult(
                "timeout", error=f"Timed out after {req.timeout_seconds}s", retryable=False, **base
            )
        if killed_for == "turn_limit":
            return ExecResult(
                "turn_limit",
                error=f"Exceeded the turn limit ({req.max_turns})",
                retryable=False,
                **base,
            )
        if proc.returncode != 0:
            detail = state.result_text if state.is_error else tail.strip()
            retryable = state.subtype not in ("error_max_budget_usd", "error_max_turns")
            return ExecResult(
                "failed",
                error=f"Claude Code exited with code {proc.returncode}: {detail[-500:]}",
                retryable=retryable,
                **base,
            )
        if not state.saw_result:
            return ExecResult("failed", error="Claude Code produced no result", **base)
        if state.is_error:
            return ExecResult(
                "failed", error=state.result_text[-500:] or "Claude reported an error", **base
            )
        return ExecResult("success", **base)


class _StreamState:
    """Parsed view of Claude's stream-json output. Unknown/garbled lines are ignored."""

    def __init__(self, on_progress, interval: float, clock) -> None:
        self.assistant_turns = 0
        self.saw_result = False
        self.is_error = False
        self.subtype = ""
        self.result_text = ""
        self.cost_usd: float | None = None
        self.result_turns = 0
        self.session_id: str | None = None
        self.denials: list = []
        self._on_progress = on_progress
        self._interval = interval
        self._clock = clock
        self._last_progress = float("-inf")

    def feed(self, line: str) -> None:
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            return
        if not isinstance(event, dict):
            return
        kind = event.get("type")
        if event.get("session_id"):
            self.session_id = event["session_id"]
        if kind == "assistant" and not event.get("parent_tool_use_id"):
            self.assistant_turns += 1
            self._maybe_progress(event)
        elif kind == "result":
            self.saw_result = True
            self.is_error = bool(event.get("is_error")) or str(event.get("subtype", "")).startswith(
                "error"
            )
            self.subtype = str(event.get("subtype", ""))
            self.result_text = str(event.get("result") or "")
            self.cost_usd = event.get("total_cost_usd")
            self.result_turns = int(event.get("num_turns") or 0)
            self.denials = event.get("permission_denials") or []

    def _maybe_progress(self, event: dict) -> None:
        if not self._on_progress:
            return
        now = self._clock()
        if now - self._last_progress < self._interval:
            return
        tools = [
            block.get("name")
            for block in (event.get("message", {}).get("content") or [])
            if isinstance(block, dict) and block.get("type") == "tool_use"
        ]
        self._last_progress = now
        what = f"using {', '.join(t for t in tools if t)}" if tools else "thinking"
        try:
            self._on_progress(f"turn {self.assistant_turns}: {what}")
        except Exception:  # progress is best-effort and must never break execution
            pass


def _write_stdin(proc: subprocess.Popen, prompt: str) -> None:
    try:
        proc.stdin.write(prompt.encode("utf-8"))
        proc.stdin.close()
    except (OSError, ValueError):
        pass


def _read_stdout(proc: subprocess.Popen, state: _StreamState) -> None:
    for raw in iter(proc.stdout.readline, b""):
        state.feed(raw.decode("utf-8", errors="replace").strip())


def _read_stderr(proc: subprocess.Popen, tail: deque) -> None:
    total = 0
    for raw in iter(proc.stderr.readline, b""):
        text = raw.decode("utf-8", errors="replace")
        tail.append(text)
        total += len(text)
        while total > STDERR_TAIL_CHARS * 2 and len(tail) > 1:
            total -= len(tail.popleft())
