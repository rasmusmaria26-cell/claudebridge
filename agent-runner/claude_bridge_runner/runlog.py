"""Logging for a runner that may have no console: rotating file log, token redaction, crash capture.

Under `pythonw.exe` (Task Scheduler) `sys.stderr` is None, so a StreamHandler would crash and anything
printed would vanish. The file log is therefore the primary sink, and uncaught exceptions (main thread and
worker threads) are routed into it so a failure is never silent.
"""

import logging
import logging.handlers
import re
import sys
import threading
from pathlib import Path

FORMAT = "%(asctime)s %(levelname)s %(name)s: %(message)s"
LOG_BYTES = 2 * 1024 * 1024
LOG_BACKUPS = 4  # runner.log + 4 rotated = 5 files
_REDACT = re.compile(r"(cb[a-z]t_[A-Za-z0-9_\-]+|Bearer\s+[A-Za-z0-9._~+/\-]+=*)")
_TAG = "_claudebridge_runlog"


def redact(text: str) -> str:
    return _REDACT.sub("[redacted]", text)


class RedactingFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return redact(super().format(record))


def log_path(state_dir: Path) -> Path:
    return state_dir / "logs" / "runner.log"


def _drop_ours(root: logging.Logger) -> None:
    for h in list(root.handlers):
        if getattr(h, _TAG, False):
            root.removeHandler(h)
            h.close()


def setup_logging(level: str = "INFO", state_dir: Path | None = None) -> Path | None:
    """Idempotent. Console only when a console exists; file added when `state_dir` is known."""
    root = logging.getLogger()
    root.setLevel(level.upper())
    _drop_ours(root)
    handlers: list[logging.Handler] = []
    if sys.stderr is not None:
        handlers.append(logging.StreamHandler(sys.stderr))
    path = None
    if state_dir is not None:
        path = log_path(state_dir)
        path.parent.mkdir(parents=True, exist_ok=True)
        handlers.append(
            logging.handlers.RotatingFileHandler(
                path, maxBytes=LOG_BYTES, backupCount=LOG_BACKUPS, encoding="utf-8"
            )
        )
    for h in handlers:
        h.setFormatter(RedactingFormatter(FORMAT))
        setattr(h, _TAG, True)
        root.addHandler(h)
    _install_excepthooks()
    return path


_hooks_installed = False


def _install_excepthooks() -> None:
    global _hooks_installed
    if _hooks_installed:
        return
    _hooks_installed = True
    log = logging.getLogger("claudebridge.runner")
    prev = sys.excepthook

    def hook(exc_type, exc, tb):
        if not issubclass(exc_type, KeyboardInterrupt):
            log.critical("uncaught exception", exc_info=(exc_type, exc, tb))
        prev(exc_type, exc, tb)

    def thread_hook(args):
        if args.exc_type is not SystemExit:
            log.critical(
                "uncaught exception in thread %s",
                getattr(args.thread, "name", "?"),
                exc_info=(args.exc_type, args.exc_value, args.exc_traceback),
            )

    sys.excepthook = hook
    threading.excepthook = thread_hook
