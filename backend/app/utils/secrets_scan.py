"""Heuristic detector so credentials are never persisted in shared project memory."""

import re

_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("ClaudeBridge agent token", re.compile(r"\bcbat_[A-Za-z0-9_\-]{20,}")),
    ("ClaudeBridge refresh token", re.compile(r"\bcbrt_[A-Za-z0-9_\-]{20,}")),
    ("private key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("Anthropic/OpenAI style API key", re.compile(r"\bsk-[A-Za-z0-9_\-]{20,}")),
    ("AWS access key id", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("GitHub token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}")),
    ("Slack token", re.compile(r"\bxox[abprs]-[A-Za-z0-9\-]{10,}")),
    (
        "JSON web token",
        re.compile(r"\beyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}"),
    ),
    (
        "credential assignment",
        re.compile(
            r"""(?ix)\b(?:password|passwd|secret|api[_\-]?key|access[_\-]?token|auth[_\-]?token)\b
            \s*["']?\s*[:=]\s*["']?[^\s"',;]{8,}"""
        ),
    ),
    (
        "connection string with password",
        re.compile(r"\b[a-z][a-z0-9+.\-]*://[^\s:/@]+:[^\s@/]{3,}@"),
    ),
]


def find_secret(*texts: str | None) -> str | None:
    """Returns a description of the first credential-like pattern found, else None."""
    for text in texts:
        if not text:
            continue
        for label, pattern in _PATTERNS:
            if pattern.search(text):
                return label
    return None
