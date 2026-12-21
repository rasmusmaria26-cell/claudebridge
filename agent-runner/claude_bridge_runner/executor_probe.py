"""Detects which coding CLIs (`claude`, `codex`, `agy`) are installed locally.

Uses `orca agent installed --json` when ORCA is available and falls back to `shutil.which` + a
short `--version` probe. The result is always intersected with the runner's local `allowed_executors`
ceiling so nothing outside local config is ever advertised or launched.
"""

import json
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path

from . import winproc
from .config import EXECUTORS, RunnerConfig

DEFAULT_BINARIES = {"claude": "claude", "codex": "codex", "agy": "agy"}


def _probe_orca(run: Callable[..., subprocess.CompletedProcess]) -> set[str]:
    exe = shutil.which("orca")
    if not exe:
        return set()
    try:
        proc = run(
            [exe, "agent", "installed", "--json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=3,
        )
    except (OSError, subprocess.SubprocessError):
        return set()
    if proc.returncode != 0 or not proc.stdout:
        return set()
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        return set()
    rows = data if isinstance(data, list) else data.get("agents", []) if isinstance(data, dict) else []
    found: set[str] = set()
    for item in rows:
        key = item if isinstance(item, str) else item.get("id") or item.get("name") if isinstance(item, dict) else None
        if isinstance(key, str) and key in EXECUTORS:
            found.add(key)
    return found


def _probe_binary(
    cmd: tuple[str, ...], run: Callable[..., subprocess.CompletedProcess]
) -> bool:
    if not cmd:
        return False
    binary = cmd[0]
    resolved = binary if Path(binary).is_file() else shutil.which(binary)
    if not resolved:
        return False
    try:
        proc = run(
            [resolved, *cmd[1:], "--version"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=4,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return proc.returncode == 0


def probe_installed_executors(
    config: RunnerConfig,
    *,
    run: Callable[..., subprocess.CompletedProcess] = winproc.run,
    use_orca: bool = True,
) -> tuple[str, ...]:
    """Returns installed tools permitted by `config.effective_allowed_executors()` in stable order."""
    permitted = config.effective_allowed_executors()
    orca_found = _probe_orca(run) if use_orca else set()
    available: list[str] = []
    for kind in permitted:
        if kind in orca_found:
            available.append(kind)
            continue
        cmd = config.command_for(kind) or (DEFAULT_BINARIES[kind],)
        if _probe_binary(cmd, run):
            available.append(kind)
    return tuple(available)


def detect_kinds(
    kinds: tuple[str, ...],
    *,
    run: Callable[..., subprocess.CompletedProcess] = winproc.run,
    use_orca: bool = True,
) -> dict[str, str | None]:
    """kind -> absolute path of the installed CLI (resolving npm `.cmd` shims), or None if absent.

    Used by `setup`, which writes the absolute paths into runner.toml because a Task Scheduler launch
    does not get an interactive shell's PATH.
    """
    orca_found = _probe_orca(run) if use_orca else set()
    out: dict[str, str | None] = {}
    for kind in kinds:
        binary = DEFAULT_BINARIES[kind]
        resolved = shutil.which(binary)
        out[kind] = resolved if resolved and (kind in orca_found or _probe_binary((resolved,), run)) else None
    return out
