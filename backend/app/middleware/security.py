"""Pure-ASGI request hardening: request ids, access logs, body limits, rate limits, security
headers, and a safe catch-all for unhandled errors. WebSocket and lifespan scopes pass through."""

import hashlib
import json
import logging
import re
import threading
import time
import uuid
from collections import Counter

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.config import Settings
from app.middleware.rate_limit import RateLimiter, Rule

log = logging.getLogger("claudebridge.http")
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._\-]{8,64}$")
_AUTH_PATHS = {"/api/v1/auth/login", "/api/v1/auth/signup", "/api/v1/auth/refresh"}
_EXEMPT_PATHS = {"/api/v1/health", "/api/v1/health/live"}


class Metrics:
    """Tiny in-process counters exposed in Prometheus text format."""

    def __init__(self) -> None:
        self._c: Counter[str] = Counter()
        self._lock = threading.Lock()

    def inc(self, name: str, **labels: str) -> None:
        key = name + (
            "{" + ",".join(f'{k}="{v}"' for k, v in sorted(labels.items())) + "}" if labels else ""
        )
        with self._lock:
            self._c[key] += 1

    def render(self) -> str:
        with self._lock:
            return "".join(f"{k} {v}\n" for k, v in sorted(self._c.items()))

    def reset(self) -> None:
        with self._lock:
            self._c.clear()


metrics = Metrics()
limiter = RateLimiter()  # configured by SecurityMiddleware at app creation


def _json(status: int, code: str, message: str, headers=None, **extra) -> tuple[int, list, bytes]:
    body = json.dumps({"error": {"code": code, "message": message, **extra}}).encode()
    hdrs = [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]
    hdrs += [(k.encode(), v.encode()) for k, v in (headers or {}).items()]
    return status, hdrs, body


class _BodyTooLarge(Exception):
    """Raised inside `receive` once a streamed body crosses the limit; aborts the request."""


class SecurityMiddleware:
    def __init__(self, app: ASGIApp, settings: Settings) -> None:
        self.app = app
        self.settings = settings
        enabled = settings.rate_limit_enabled
        limiter.enabled = (settings.app_env != "test") if enabled is None else enabled
        self.hsts = (
            settings.app_env == "production"
            if settings.hsts_enabled is None
            else settings.hsts_enabled
        )
        self.max_bytes = settings.max_request_bytes
        self.rules = {
            "auth": Rule("auth", settings.rate_limit_auth_per_minute),
            "register": Rule("register", settings.rate_limit_register_per_minute),
            "default": Rule("default", settings.rate_limit_default_per_minute),
            "ip": Rule("ip", settings.rate_limit_default_per_minute * 2),
        }

    # -- helpers ----------------------------------------------------------------------------
    def _client_ip(self, scope: Scope) -> str:
        if self.settings.trust_proxy_headers:
            # Behind exactly one trusted proxy the right-most entry is the one it appended.
            for name, value in scope["headers"]:
                if name == b"x-forwarded-for":
                    hops = [h.strip() for h in value.decode("latin-1").split(",") if h.strip()]
                    if hops:
                        return hops[-1]
        client = scope.get("client")
        return client[0] if client else "unknown"

    @staticmethod
    def _header(scope: Scope, name: bytes) -> str:
        for k, v in scope["headers"]:
            if k == name:
                return v.decode("latin-1")
        return ""

    def _principal_key(self, scope: Scope, ip: str) -> str:
        auth = self._header(scope, b"authorization")
        if auth.lower().startswith("bearer ") and len(auth) > 12:
            return "t:" + hashlib.sha256(auth[7:].encode()).hexdigest()[:16]
        return "ip:" + ip

    def _limited(self, scope: Scope, method: str, path: str) -> float | None:
        """Returns retry-after seconds if the request must be rejected, else None."""
        if not limiter.enabled or path in _EXEMPT_PATHS:
            return None
        ip = self._client_ip(scope)
        checks: list[tuple[Rule, str]] = [(self.rules["ip"], ip)]
        if (method == "POST" and path in _AUTH_PATHS) or path.startswith("/api/v1/invites/"):
            checks.append((self.rules["auth"], ip))
        elif method == "POST" and path == "/api/v1/agents/register":
            checks.append((self.rules["register"], self._principal_key(scope, ip)))
        else:
            checks.append((self.rules["default"], self._principal_key(scope, ip)))
        worst = 0.0
        for rule, key in checks:
            ok, retry = limiter.check(rule, key)
            if not ok:
                worst = max(worst, retry)
        return worst if worst > 0 else None

    # -- main -------------------------------------------------------------------------------
    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        if scope["path"] == "/mcp":
            # The MCP app is mounted at /mcp/. Answer /mcp directly: a trailing-slash redirect would
            # point at http:// behind a TLS proxy, and MCP clients refuse that downgrade.
            scope = {**scope, "path": "/mcp/", "raw_path": b"/mcp/"}
        started = time.perf_counter()
        method, path = scope["method"], scope["path"]
        incoming = self._header(scope, b"x-request-id")
        request_id = incoming if _REQUEST_ID_RE.match(incoming) else uuid.uuid4().hex
        status_holder = {"status": 0, "started": False}

        def security_headers() -> list[tuple[bytes, bytes]]:
            headers = [
                (b"x-request-id", request_id.encode()),
                (b"x-content-type-options", b"nosniff"),
                (b"x-frame-options", b"DENY"),
                (b"referrer-policy", b"no-referrer"),
                (b"permissions-policy", b"camera=(), microphone=(), geolocation=()"),
                (b"cross-origin-opener-policy", b"same-origin"),
            ]
            if path.startswith(("/api/", "/mcp")):
                headers.append((b"cache-control", b"no-store"))
                # API and MCP answers are data, never documents: nothing may load or frame them.
                headers.append(
                    (b"content-security-policy", b"default-src 'none'; frame-ancestors 'none'")
                )
            if self.hsts:
                headers.append(
                    (b"strict-transport-security", b"max-age=63072000; includeSubDomains")
                )
            return headers

        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start":
                status_holder["status"] = message["status"]
                status_holder["started"] = True
                names = {k.lower() for k, _ in message.get("headers", [])}
                extra = [(k, v) for k, v in security_headers() if k not in names]
                message = {**message, "headers": [*message.get("headers", []), *extra]}
            await send(message)

        async def respond(status: int, code: str, text: str, headers=None, **extra) -> None:
            st, hdrs, body = _json(status, code, text, headers, request_id=request_id, **extra)
            await send_wrapper({"type": "http.response.start", "status": st, "headers": hdrs})
            await send_wrapper({"type": "http.response.body", "body": body})

        try:
            retry = self._limited(scope, method, path)
            if retry is not None:
                metrics.inc("claudebridge_rate_limited_total")
                await respond(
                    429,
                    "rate_limited",
                    "Too many requests. Slow down and retry shortly.",
                    {"retry-after": str(int(retry) + 1)},
                )
                return

            declared = self._header(scope, b"content-length")
            if declared.isdigit() and int(declared) > self.max_bytes:
                await respond(413, "payload_too_large", "Request body is too large")
                return

            received = 0

            async def receive_wrapper() -> Message:
                nonlocal received
                message = await receive()
                if message["type"] == "http.request":
                    received += len(message.get("body", b""))
                    if received > self.max_bytes:
                        raise _BodyTooLarge  # chunked uploads are counted as they stream

                return message

            await self.app(scope, receive_wrapper, send_wrapper)
        except _BodyTooLarge:
            if not status_holder["started"]:
                await respond(413, "payload_too_large", "Request body is too large")
        except Exception:
            # Never leak internals. The traceback goes to the (redacted) log with the request id.
            log.exception("unhandled error request_id=%s %s %s", request_id, method, path)
            metrics.inc("claudebridge_unhandled_errors_total")
            if not status_holder["started"]:
                await respond(500, "internal_error", "Internal server error")
        finally:
            status = status_holder["status"] or 500
            metrics.inc(
                "claudebridge_http_requests_total", method=method, status=f"{status // 100}xx"
            )
            log.info(
                "%s %s -> %s %.1fms request_id=%s",
                method,
                path,
                status,
                (time.perf_counter() - started) * 1000,
                request_id,
            )
