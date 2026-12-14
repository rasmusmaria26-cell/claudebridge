"""Pure CI-gate logic for tasks whose work is delivered as a GitHub pull request.

CI evidence is reported by the trusted runner (the only component that holds `gh` credentials) and
is judged here against the commit the agent actually submitted. No I/O: easy to test exhaustively.
"""

from typing import Any

# What a reviewer sees, and which states stop an approval unless a human overrides with a reason.
PASSING = "passing"
FAILING = "failing"
PENDING = "pending"
UNKNOWN = "unknown"  # a PR is linked but no CI result has been reported yet
NO_CHECKS = "no_checks"  # CI was queried and the PR has no checks at all
STALE = "stale"  # the PR head is not the commit that was submitted
CLOSED = "closed"  # the PR was closed without merging
MERGED = "merged"

ALLOWED = frozenset({PASSING, MERGED})
BLOCKING = frozenset({FAILING, PENDING, UNKNOWN, NO_CHECKS, STALE, CLOSED})

EXPLANATION = {
    FAILING: "CI checks are failing",
    PENDING: "CI checks are still running",
    UNKNOWN: "CI results have not been reported for the pull request yet",
    NO_CHECKS: "the pull request has no CI checks, so nothing verifies the change",
    STALE: "the pull request head is not the commit that was submitted",
    CLOSED: "the pull request was closed without being merged",
}


def same_commit(a: str | None, b: str | None) -> bool:
    """True when two hex commit ids refer to the same commit (either may be abbreviated)."""
    if not a or not b:
        return False
    a, b = a.lower(), b.lower()
    return a.startswith(b) or b.startswith(a)


def ci_status(
    pull_request: dict[str, Any] | None,
    ci_checks: list[dict[str, Any]] | None,
    ci_checked_at: object | None,
    submitted_commit: str | None,
) -> str | None:
    """Gate state of a result, or None when it has no linked pull request (no gate applies)."""
    if not pull_request:
        return None
    if pull_request.get("state") == "merged":
        return MERGED
    head = pull_request.get("head_sha")
    if submitted_commit and not same_commit(head, submitted_commit):
        return STALE
    if pull_request.get("state") == "closed":
        return CLOSED
    if ci_checked_at is None:
        return UNKNOWN
    checks = ci_checks or []
    if not checks:
        return NO_CHECKS
    buckets = {c.get("bucket") for c in checks}
    if buckets & {"fail", "cancel"}:
        return FAILING
    if "pending" in buckets:
        return PENDING
    return PASSING


def failing_names(ci_checks: list[dict[str, Any]] | None) -> list[str]:
    return [
        str(c.get("name"))[:120] for c in (ci_checks or []) if c.get("bucket") in ("fail", "cancel")
    ][:20]
