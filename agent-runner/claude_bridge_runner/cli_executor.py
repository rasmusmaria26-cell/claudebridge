"""Runs other coding CLIs (Codex, Antigravity `agy`) as controlled, non-interactive subprocesses.

Same contract as ClaudeExecutor (``run(req, cancel) -> ExecResult``) so the rest of the runner
(worktree per task, heartbeats, commit, result reporting) is shared. Differences from Claude:

- No per-turn stream, so progress is a periodic "still running" message, and the turn limit and
  USD budget cannot be enforced (the timeout and cancellation still are).
- There is no ``--append-system-prompt``; the platform rules are prepended to the prompt instead.
- Codex reads the prompt from stdin (``-``). ``agy`` cannot, so its prompt goes on the command
  line, which is length-limited on Windows. Over the limit the task fails (not retryable).
- Neither tool is ever started with a "skip all permissions" flag.

CLI contracts verified against codex-cli 0.172.0 and the `agy` CLI on 2026-12-05.
"""

import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from collections.abc import Callable
from pathlib import Path

from . import winproc
from .claude_executor import (
    STDERR_TAIL_CHARS,
    ExecRequest,
    ExecResult,
    _read_stderr,
    _write_stdin,
    child_env,
    kill_tree,
)
from .config import RunnerConfig

SUPPORTED_KINDS = ("codex", "agy")
DEFAULT_COMMANDS = {"codex": ("codex",), "agy": ("agy",)}
# Windows caps a command line at ~32k characters; stay well under it.
MAX_ARGV_PROMPT_CHARS = 24_000
STDOUT_TAIL_CHARS = 20_000


NO_COMMANDS_NOTE = (
    "\n## Environment limits (these override the instructions above)\n"
    "You cannot run shell commands here: read and edit files only. Do not try to run tests or "
    "git; the runner commits your changes. In your final message say which tests should be run.\n"
)


def full_prompt(req: ExecRequest, can_run_commands: bool = True) -> str:
    text = f"{req.system_append}\n\n{req.prompt}" if req.system_append else req.prompt
    return text if can_run_commands else text + NO_COMMANDS_NOTE


def resolve_command(command: tuple[str, ...]) -> list[str]:
    """npm installs CLIs as .cmd shims on Windows, which CreateProcess cannot find by bare name."""
    found = shutil.which(command[0])
    return [found or command[0], *command[1:]]


def build_argv(
    kind: str,
    command: tuple[str, ...],
    req: ExecRequest,
    last_message_file: Path | None,
    allow: tuple[str, ...] = (),
) -> tuple[list[str], bool]:
    """Returns (argv, prompt_via_stdin)."""
    command = tuple(resolve_command(command))
    if kind == "codex":
        argv = [
            *command,
            "exec",
            "--ephemeral",
            "--sandbox",
            "workspace-write",
            "--cd",
            str(req.cwd),
        ]
        if last_message_file is not None:
            argv += ["--output-last-message", str(last_message_file)]
        return [*argv, "-"], True
    if kind == "agy":
        argv = [
            *command,
            "--print",
            full_prompt(req, can_run_commands=bool(allow)),
            "--mode",
            "accept-edits",
            "--sandbox",
            "--output-format",
            "text",
        ]
        if allow:  # headless agy cannot prompt, so commands run only if explicitly allowed
            argv += ["--settings", json.dumps({"permissions": {"allow": list(allow)}})]
        return argv, False
    raise ValueError(f"Unsupported executor: {kind}")


class CliExecutor:
    def __init__(
        self,
        config: RunnerConfig,
        kind: str,
        on_progress: Callable[[str], None] | None = None,
        progress_interval: float = 10.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if kind not in SUPPORTED_KINDS:
            raise ValueError(f"Unsupported executor: {kind}")
        self._c = config
        self._kind = kind
        self._on_progress = on_progress
        self._progress_interval = progress_interval
        self._clock = clock

    def _command(self) -> tuple[str, ...]:
        return self._c.command_for(self._kind) or DEFAULT_COMMANDS[self._kind]

    def run(self, req: ExecRequest, cancel: threading.Event) -> ExecResult:
        started = self._clock()
        if self._kind == "agy" and len(full_prompt(req, False)) > MAX_ARGV_PROMPT_CHARS:
            return ExecResult(
                "spawn_error",
                error="Task is too long for agy (its prompt must go on the command line)",
                retryable=False,
            )
        scratch = Path(tempfile.mkdtemp(prefix="cbr-"))  # outside the worktree: never committed
        try:
            return self._run(req, cancel, started, scratch)
        finally:
            shutil.rmtree(scratch, ignore_errors=True)

    def _run(self, req: ExecRequest, cancel: threading.Event, started: float, scratch: Path):
        last_message = scratch / "last_message.txt"
        argv, via_stdin = build_argv(
            self._kind, self._command(), req, last_message, self._c.allow_for(self._kind)
        )
        creation = {}
        if sys.platform == "win32":
            creation["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | winproc.win_flags()
        else:
            creation["start_new_session"] = True
        try:
            proc = subprocess.Popen(
                argv,
                cwd=req.cwd,
                stdin=subprocess.PIPE if via_stdin else subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=child_env(self._c),
                shell=False,
                **creation,
            )
        except (OSError, ValueError) as exc:
            return ExecResult(
                "spawn_error", error=f"Could not start {self._kind}: {exc}", retryable=False
            )

        stdout_tail: deque[str] = deque()
        stderr_tail: deque[str] = deque()
        threads = [
            threading.Thread(target=_read_tail, args=(proc.stdout, stdout_tail), daemon=True),
            threading.Thread(target=_read_stderr, args=(proc, stderr_tail), daemon=True),
        ]
        if via_stdin:
            threads.append(
                threading.Thread(target=_write_stdin, args=(proc, full_prompt(req)), daemon=True)
            )
        for t in threads:
            t.start()

        deadline = started + req.timeout_seconds
        last_progress = float("-inf")
        killed_for: str | None = None
        while proc.poll() is None:
            now = self._clock()
            if cancel.is_set():
                killed_for = "cancelled"
            elif now > deadline:
                killed_for = "timeout"
            if killed_for:
                kill_tree(proc, self._c.kill_grace_seconds)
                break
            if self._on_progress and now - last_progress >= self._progress_interval:
                last_progress = now
                try:
                    self._on_progress(f"{self._kind} working ({int(now - started)}s elapsed)")
                except Exception:  # progress is best-effort and must never break execution
                    pass
            time.sleep(0.05)
        for t in threads:
            t.join(timeout=5)

        out = "".join(stdout_tail)[-STDOUT_TAIL_CHARS:]
        err = "".join(stderr_tail)[-STDERR_TAIL_CHARS:]
        # Codex's stdout is progress noise: only its final-message file is a real answer.
        text = _read_text(last_message) if self._kind == "codex" else out.strip()
        base = dict(
            exit_code=proc.returncode,
            stderr_tail=err,
            duration_seconds=self._clock() - started,
            result_text=text,
        )
        if killed_for == "cancelled":
            return ExecResult("cancelled", error="Execution was cancelled", retryable=False, **base)
        if killed_for == "timeout":
            return ExecResult(
                "timeout", error=f"Timed out after {req.timeout_seconds}s", retryable=False, **base
            )
        if proc.returncode != 0:
            detail = (err.strip() or out.strip())[-500:]
            return ExecResult(
                "failed", error=f"{self._kind} exited with code {proc.returncode}: {detail}", **base
            )
        if not text:
            detail = f": {err.strip()[-300:]}" if err.strip() else ""
            return ExecResult("failed", error=f"{self._kind} produced no output{detail}", **base)
        return ExecResult("success", **base)


def _read_tail(stream, tail: deque) -> None:
    total = 0
    for raw in iter(stream.readline, b""):
        text = raw.decode("utf-8", errors="replace")
        tail.append(text)
        total += len(text)
        while total > STDOUT_TAIL_CHARS * 2 and len(tail) > 1:
            total -= len(tail.popleft())


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def make_executor(config: RunnerConfig, on_progress, kind: str | None = None):
    """Picks the executor for this runner's configured (or lane-specific) tool."""
    from .claude_executor import ClaudeExecutor

    chosen = kind or config.executor
    if chosen == "claude":
        return ClaudeExecutor(config, on_progress=on_progress)
    return CliExecutor(config, chosen, on_progress=on_progress)


__all__ = ["CliExecutor", "SUPPORTED_KINDS", "make_executor"]
