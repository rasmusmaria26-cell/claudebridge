"""Logging setup with defence-in-depth secret redaction."""

import logging
import re

# Order matters: more specific patterns first.
_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bcbat_[A-Za-z0-9_\-]{8,}"), "cbat_[REDACTED]"),
    (re.compile(r"\bcbrt_[A-Za-z0-9_\-]{8,}"), "cbrt_[REDACTED]"),
    (
        re.compile(r"\beyJ[A-Za-z0-9_\-]{6,}\.[A-Za-z0-9_\-]{6,}\.[A-Za-z0-9_\-]{6,}"),
        "[REDACTED_JWT]",
    ),
    (re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._\-~+/=]{8,}"), r"\1[REDACTED]"),
    (
        re.compile(
            r"""(?ix)\b(password|passwd|secret|api[_\-]?key|access[_\-]?token|refresh[_\-]?token|token)\b
            (\s*["']?\s*[:=]\s*["']?)[^\s"',;&}]{4,}"""
        ),
        r"\1\2[REDACTED]",
    ),
    (re.compile(r"\b(?:sk|ghp|gho|xox[abprs])[-_][A-Za-z0-9_\-]{16,}"), "[REDACTED_KEY]"),
    (re.compile(r"(?i)(postgres(?:ql)?(?:\+\w+)?://[^:/\s]+:)[^@\s]+(@)"), r"\1[REDACTED]\2"),
]


def redact(text: str) -> str:
    for pattern, repl in _PATTERNS:
        text = pattern.sub(repl, text)
    return text


class RedactingFilter(logging.Filter):
    """Scrubs credentials from every log record before any handler formats it."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:  # malformed format args must never break logging
            return True
        redacted = redact(message)
        if redacted != message:
            record.msg = redacted
            record.args = None
        if record.exc_info and record.exc_info[1] is not None and not record.exc_text:
            record.exc_text = redact(logging.Formatter().formatException(record.exc_info))
        elif record.exc_text:
            record.exc_text = redact(record.exc_text)
        return True


_installed = False


def configure_logging(level: str = "INFO") -> None:
    """Idempotent. Installs the redacting filter on the root logger's handlers (and uvicorn's)."""
    global _installed
    root = logging.getLogger()
    if not root.handlers:
        logging.basicConfig(level=level, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    root.setLevel(level)
    flt = RedactingFilter()
    targets = [
        root,
        *(logging.getLogger(n) for n in ("uvicorn", "uvicorn.error", "uvicorn.access")),
    ]
    for logger in targets:
        if not any(isinstance(f, RedactingFilter) for f in logger.filters):
            logger.addFilter(flt)
        for handler in logger.handlers:
            if not any(isinstance(f, RedactingFilter) for f in handler.filters):
                handler.addFilter(flt)
    _installed = True
