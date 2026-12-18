"""Latency probe for a live ClaudeBridge API (stdlib only, no secrets on the command line).

    python scripts/latency_probe.py --base-url https://claudebridge-backend-sg.onrender.com
    python scripts/latency_probe.py --base-url ... --runs 30 --workspace-id <uuid>

Public endpoint (`/health`) always runs. Authenticated endpoints (`/auth/me`, `/overview`,
`/tasks?limit=50`) run only when an access token is in the environment variable
CLAUDEBRIDGE_TOKEN (never pass it as an argument). `--cold` first waits for the service to idle so the
first request measures a cold start (Render free tier spins down after ~15 min).

Prints p50 / p95 / max in milliseconds plus the response size and whether gzip was used.
"""

from __future__ import annotations

import argparse
import os
import statistics
import sys
import time
import urllib.error
import urllib.request


def fetch(url: str, headers: dict[str, str], timeout: float) -> tuple[float, int, int, str]:
    """One GET. Returns (milliseconds, status, body_bytes, content_encoding)."""
    req = urllib.request.Request(url, headers=headers)
    start = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read()
            status, enc = resp.status, resp.headers.get("Content-Encoding", "")
    except urllib.error.HTTPError as exc:
        body, status, enc = exc.read(), exc.code, exc.headers.get("Content-Encoding", "")
    return (time.perf_counter() - start) * 1000, status, len(body), enc


def percentile(values: list[float], pct: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, round(pct / 100 * (len(ordered) - 1)))]


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--base-url", required=True)
    parser.add_argument(
        "--runs", type=int, default=20, help="warm requests per endpoint (default 20)"
    )
    parser.add_argument("--timeout", type=float, default=60.0)
    parser.add_argument("--workspace-id", default=os.environ.get("CLAUDEBRIDGE_WORKSPACE_ID"))
    parser.add_argument("--no-gzip", action="store_true", help="do not send Accept-Encoding: gzip")
    parser.add_argument(
        "--cold", action="store_true", help="time one cold start first (waits --idle minutes)"
    )
    parser.add_argument(
        "--idle", type=float, default=16.0, help="minutes to idle before --cold (default 16)"
    )
    args = parser.parse_args()

    base = args.base_url.rstrip("/") + "/api/v1"
    headers = {"User-Agent": "claudebridge-latency-probe"}
    if not args.no_gzip:
        headers["Accept-Encoding"] = "gzip"
    token = os.environ.get("CLAUDEBRIDGE_TOKEN")
    auth = dict(headers, Authorization=f"Bearer {token}") if token else None
    if args.workspace_id and auth:
        auth["X-Workspace-Id"] = args.workspace_id

    if args.cold:
        print(f"idling {args.idle:.0f} min so the service spins down ...", flush=True)
        time.sleep(args.idle * 60)
        ms, status, size, _ = fetch(f"{base}/health", headers, args.timeout)
        print(f"cold start  GET /health   {ms:8.0f} ms  status={status}  {size} B\n")

    targets = [("/health", headers)]
    if auth:
        targets += [("/auth/me", auth), ("/overview", auth), ("/tasks?limit=50", auth)]
    else:
        print("CLAUDEBRIDGE_TOKEN not set: probing /health only.\n")

    print(f"{'endpoint':<20}{'p50 ms':>9}{'p95 ms':>9}{'max ms':>9}{'bytes':>10}  gzip  status")
    failed = False
    for path, hdrs in targets:
        fetch(base + path, hdrs, args.timeout)  # warm the connection pool and caches; not counted
        times: list[float] = []
        status, size, enc = 0, 0, ""
        for _ in range(args.runs):
            ms, status, size, enc = fetch(base + path, hdrs, args.timeout)
            times.append(ms)
        failed = failed or status >= 400
        print(
            f"{path:<20}{statistics.median(times):>9.0f}{percentile(times, 95):>9.0f}{max(times):>9.0f}"
            f"{size:>10}  {'yes' if enc == 'gzip' else 'no ':<4}  {status}"
        )
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
