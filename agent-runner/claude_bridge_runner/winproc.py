"""Subprocess helpers for running without a console (pythonw / Task Scheduler).

A windowless parent makes every console child (git, gh, claude, codex.cmd through cmd.exe) allocate its
own visible console, so each flashes a window. Every subprocess the runner starts goes through these
helpers (or adds `win_flags()` itself); a test audits the package so a new call cannot forget.
"""

import subprocess
import sys

CREATE_NO_WINDOW = 0x08000000


def win_flags() -> int:
    """`creationflags` bits that hide console windows; 0 everywhere but Windows."""
    return CREATE_NO_WINDOW if sys.platform == "win32" else 0


def run(*args, **kwargs):
    kwargs["creationflags"] = kwargs.get("creationflags", 0) | win_flags()
    return subprocess.run(*args, **kwargs)
