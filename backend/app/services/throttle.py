"""Targeted in-process throttles used by services (per process, like the HTTP limiter).

Both reuse the shared limiter, so they are off in tests unless a test enables it, and they raise
the same 429 `rate_limited` shape with `Retry-After`.
"""

import hashlib
import uuid

from app.config import get_settings
from app.middleware.rate_limit import Rule
from app.utils.errors import RateLimitedError


def _limiter():
    from app.middleware.security import limiter  # late import: security imports config only

    return limiter


def check_login_attempt(email: str) -> None:
    """Throttles guesses against one account regardless of the source IP.

    The key is a hash of the normalized email, so no address is held in memory and the response
    never reveals whether the account exists (unknown emails are throttled the same way).
    """
    s = get_settings()
    key = hashlib.sha256(email.strip().lower().encode()).hexdigest()[:24]
    rule = Rule("login_account", s.rate_limit_login_per_account, s.rate_limit_login_window_seconds)
    ok, retry = _limiter().check(rule, key)
    if not ok:
        raise RateLimitedError("Too many sign-in attempts. Try again later.", retry_after=retry)


def check_chat_send(sender_kind: str, sender_id: uuid.UUID | None, channel_id: uuid.UUID) -> None:
    """Per-sender, per-channel flood guard for chat posts."""
    s = get_settings()
    rule = Rule("chat_send", s.rate_limit_chat_per_channel, s.rate_limit_chat_window_seconds)
    ok, retry = _limiter().check(rule, f"{sender_kind}:{sender_id}:{channel_id}")
    if not ok:
        raise RateLimitedError("You are sending messages too fast. Slow down.", retry_after=retry)


def _pair_check(rule: Rule, key: str, message: str) -> None:
    ok, retry = _limiter().check(rule, key)
    if not ok:
        raise RateLimitedError(message, retry_after=retry)


def check_pair_start(ip: str) -> None:
    """Anonymous pairing starts per source IP (10 per 10 minutes)."""
    _pair_check(Rule("pair_start", 10, 600), ip, "Too many pairing attempts. Try again later.")


def check_pair_user(user_id: uuid.UUID) -> None:
    """lookup/approve/deny per signed-in user (20 per 10 minutes)."""
    _pair_check(Rule("pair_user", 20, 600), str(user_id), "Too many pairing requests. Slow down.")


def check_pair_miss(user_id: uuid.UUID) -> None:
    """Counts unknown/expired codes per user (10 per 10 minutes): blunts code guessing."""
    _pair_check(
        Rule("pair_miss", 10, 600), str(user_id), "Too many unknown codes. Try again later."
    )
