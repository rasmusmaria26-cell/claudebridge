import io
import logging
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from sqlalchemy import func, select, text

from app.config import Settings, get_settings
from app.main import app, create_app
from app.middleware.rate_limit import RateLimiter, Rule
from app.middleware.security import SecurityMiddleware, limiter, metrics
from app.models import AuditLog, Message, Task
from app.utils.logging import RedactingFilter, configure_logging, redact
from tests.helpers import PW, Mcp, make_world

API = "/api/v1"


# ---- RateLimiter ----------------------------------------------------------------------------


def test_rate_limiter_window_retry_after_and_isolation():
    rl = RateLimiter()
    rule = Rule("r", limit=3, window_seconds=10)
    assert [rl.check(rule, "a", now=t)[0] for t in (0, 1, 2)] == [True, True, True]
    ok, retry = rl.check(rule, "a", now=3)
    assert not ok and retry == pytest.approx(7)  # oldest hit leaves the window at t=10
    assert rl.check(rule, "b", now=3)[0]  # other keys are independent
    assert rl.check(Rule("other", 3, 10), "a", now=3)[0]  # other rules too
    assert rl.check(rule, "a", now=10.1)[0]  # the window slid
    rl.enabled = False
    assert all(rl.check(rule, "x", now=0)[0] for _ in range(50))


def test_rate_limiter_memory_is_bounded():
    rl = RateLimiter(max_keys=100)
    rule = Rule("r", 1, 60)
    for i in range(1000):
        rl.check(rule, f"k{i}", now=float(i) / 1000)
    assert len(rl._hits) <= 100


# ---- middleware on a minimal app ------------------------------------------------------------


@pytest.fixture
def mini():
    def build(**overrides):
        settings = Settings(
            app_env="development",
            rate_limit_enabled=True,
            rate_limit_default_per_minute=3,
            rate_limit_auth_per_minute=2,
            max_request_bytes=1000,
            **overrides,
        )
        a = FastAPI()

        @a.get("/api/v1/ping")
        def ping():
            return {"ok": True}

        @a.get("/api/v1/health")
        def health():
            return {"status": "ok"}

        @a.post("/api/v1/auth/login")
        def login():
            return {"ok": True}

        @a.post("/api/v1/echo")
        async def echo(request: Request):
            return {"bytes": len(await request.body())}

        @a.get("/api/v1/boom")
        def boom():
            raise RuntimeError("db exploded password=hunter2hunter2 Bearer abcdefghijklmnop")

        a.add_middleware(SecurityMiddleware, settings=settings)
        return TestClient(a, raise_server_exceptions=False)

    limiter.reset()
    metrics.reset()
    yield build
    limiter.enabled = False  # the global limiter must not leak into other tests
    limiter.reset()


def test_per_credential_rate_limit_with_429_contract(mini):
    c = mini()
    h1, h2 = (
        {"Authorization": "Bearer token-number-one"},
        {"Authorization": "Bearer token-number-two"},
    )
    assert [c.get(f"{API}/ping", headers=h1).status_code for _ in range(3)] == [200, 200, 200]
    r = c.get(f"{API}/ping", headers=h1)
    assert r.status_code == 429
    assert r.json()["error"]["code"] == "rate_limited" and "request_id" in r.json()["error"]
    assert int(r.headers["retry-after"]) >= 1
    assert c.get(f"{API}/ping", headers=h2).status_code == 200  # another credential is unaffected
    for _ in range(20):  # health checks are never throttled (orchestrator probes)
        assert c.get(f"{API}/health").status_code == 200
    assert metrics.render().count("claudebridge_rate_limited_total 1") == 1


def test_auth_endpoints_have_a_stricter_per_ip_limit(mini):
    c = mini()
    codes = [
        c.post(
            f"{API}/auth/login", json={}, headers={"Authorization": f"Bearer t{i}-padding-padding"}
        ).status_code
        for i in range(4)
    ]
    # Rotating tokens does not help an attacker: the auth bucket is per client IP.
    assert codes == [200, 200, 429, 429]


def test_forwarded_headers_are_ignored_unless_trusted(mini):
    c = mini()  # default: do not trust X-Forwarded-For
    for i in range(2):
        c.post(f"{API}/auth/login", json={}, headers={"X-Forwarded-For": f"10.0.0.{i}"})
    assert (
        c.post(f"{API}/auth/login", json={}, headers={"X-Forwarded-For": "10.9.9.9"}).status_code
        == 429
    )

    limiter.reset()
    t = mini(trust_proxy_headers=True)
    for _ in range(2):
        assert (
            t.post(
                f"{API}/auth/login", json={}, headers={"X-Forwarded-For": "1.1.1.1, 9.9.9.9"}
            ).status_code
            == 200
        )
    assert (
        t.post(
            f"{API}/auth/login", json={}, headers={"X-Forwarded-For": "6.6.6.6, 9.9.9.9"}
        ).status_code
        == 429
    )
    # the right-most hop (the proxy-appended one) identifies the client; spoofing the left side is useless
    assert (
        t.post(
            f"{API}/auth/login", json={}, headers={"X-Forwarded-For": "6.6.6.6, 8.8.8.8"}
        ).status_code
        == 200
    )


def test_oversized_bodies_are_refused_without_reading_them_all(mini):
    c = mini()
    assert c.post(f"{API}/echo", content=b"x" * 500).json() == {"bytes": 500}
    declared = c.post(f"{API}/echo", content=b"x" * 5000)
    assert declared.status_code == 413 and declared.json()["error"]["code"] == "payload_too_large"

    def chunks():  # no Content-Length: counted as it streams
        for _ in range(20):
            yield b"y" * 200

    assert c.post(f"{API}/echo", content=chunks()).status_code == 413


def test_request_ids_and_security_headers(mini):
    c = mini()
    r = c.get(f"{API}/ping")
    assert len(r.headers["x-request-id"]) >= 16
    assert (
        c.get(f"{API}/ping", headers={"X-Request-ID": "trace-abc-12345"}).headers["x-request-id"]
        == "trace-abc-12345"
    )
    bad = c.get(f"{API}/ping", headers={"X-Request-ID": "bad id\twith spaces"})
    assert bad.headers["x-request-id"] != "bad id\twith spaces"
    for resp in (r, c.get(f"{API}/boom"), c.post(f"{API}/echo", content=b"x" * 5000)):
        h = resp.headers
        assert h["x-content-type-options"] == "nosniff" and h["x-frame-options"] == "DENY"
        assert h["referrer-policy"] == "no-referrer" and h["cache-control"] == "no-store"
        assert h["content-security-policy"] == "default-src 'none'; frame-ancestors 'none'"
        assert "strict-transport-security" not in h  # development: HSTS off
    assert (
        "max-age" in mini(hsts_enabled=True).get(f"{API}/ping").headers["strict-transport-security"]
    )


def test_unhandled_errors_are_generic_logged_and_redacted(mini):
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.addFilter(RedactingFilter())
    logging.getLogger().addHandler(handler)
    try:
        r = mini().get(f"{API}/boom")
    finally:
        logging.getLogger().removeHandler(handler)
    assert r.status_code == 500
    err = r.json()["error"]
    assert err["code"] == "internal_error" and err["message"] == "Internal server error"
    assert "RuntimeError" not in r.text and "hunter2" not in r.text and "Traceback" not in r.text
    logged = stream.getvalue()
    assert err["request_id"] in logged and "Traceback" in logged  # operators get the details...
    assert "hunter2hunter2" not in logged and "abcdefghijklmnop" not in logged  # ...minus secrets
    assert "claudebridge_unhandled_errors_total 1" in metrics.render()


# ---- redaction ------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "raw,secret",
    [
        ("agent token cbat_AbCdEf123456_-xyz", "AbCdEf123456"),
        ("refresh cbrt_Zm9vYmFyYmF6cXV4", "Zm9vYmFyYmF6"),
        (
            "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36",
            "SflKxwRJSMeKKF2QT4",
        ),
        ("Authorization: Bearer abcDEF123456789xyz", "abcDEF123456789xyz"),
        ("login failed password=hunter2hunter2 for x", "hunter2hunter2"),
        ('{"api_key": "AKIAIOSFODNN7EXAMPLE1"}', "AKIAIOSFODNN7EXAMPLE1"),
        ("connect postgresql+psycopg://claudebridge:s3cretDbPw@db:5432/x", "s3cretDbPw"),
        ("key sk-ant-api03-abcdefghijklmnopqrstu", "abcdefghijklmnopqrstu"),
    ],
)
def test_redact_scrubs_credentials(raw, secret):
    out = redact(raw)
    assert secret not in out and "REDACTED" in out


def test_redact_leaves_normal_text_alone():
    for text_ in ("task t-1 moved to running", "GET /api/v1/tasks -> 200 12.3ms", "user logged in"):
        assert redact(text_) == text_


def test_configure_logging_filters_everything_that_reaches_a_handler():
    configure_logging("INFO")
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    logging.getLogger().addHandler(handler)
    configure_logging("INFO")  # idempotent, and covers handlers added later
    try:
        logging.getLogger("some.library").error("boom token=supersecretvalue99")
    finally:
        logging.getLogger().removeHandler(handler)
    assert "supersecretvalue99" not in stream.getvalue() and "REDACTED" in stream.getvalue()


def test_application_never_logs_secrets(client, live_server):
    """Drives login/refresh/agent/MCP flows with a RAW handler (no redaction) and checks the
    application itself never emitted a credential."""
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setLevel(logging.DEBUG)
    root = logging.getLogger()
    old_level = root.level
    root.setLevel(logging.DEBUG)
    root.addHandler(handler)
    try:
        w = make_world(client, agents=("alpha", "beta"))
        tok = client.post(
            f"{API}/auth/login",
            json={
                "email": client.get(f"{API}/auth/me", headers=w.user_headers).json()["user"][
                    "email"
                ],
                "password": PW,
            },
        ).json()
        client.post(
            f"{API}/auth/login",
            json={"email": "ghost@example.com", "password": "wrong-password-xyz"},
        )
        client.post(f"{API}/auth/refresh", json={"refresh_token": tok["refresh_token"]})
        a = w.agents["alpha"]
        client.get(f"{API}/messages/inbox", headers=a.headers)
        client.get(
            f"{API}/messages/inbox",
            headers={"Authorization": "Bearer cbat_invalid_token_value_0000"},
        )
        client.post(
            f"{API}/memory",
            headers=a.headers,
            json={
                "project_id": w.project_id,
                "category": "discovery",
                "title": "t",
                "content": "password = hunter2hunter2",
            },
        )
        Mcp(f"{live_server}/mcp", a.token).call("list_agents")
        client.post(f"{API}/agents/{a.id}/credentials/rotate", headers=w.user_headers)
    finally:
        root.removeHandler(handler)
        root.setLevel(old_level)
    logged = stream.getvalue()
    assert "request_id" in logged or logged == "" or "->" in logged
    for secret in (
        PW,
        "wrong-password-xyz",
        "hunter2hunter2",
        tok["access_token"],
        tok["refresh_token"],
        a.token,
        w.agents["beta"].token,
        "cbat_invalid_token_value_0000",
    ):
        assert secret not in logged, f"secret leaked into logs: {secret[:10]}…"


# ---- hardening of inputs --------------------------------------------------------------------


@pytest.mark.parametrize(
    "url,ok",
    [
        ("https://github.com/org/repo", True),
        ("http://localhost:3000/repo.git", True),
        ("ssh://git@example.com/org/repo.git", True),
        ("git@github.com:org/repo.git", True),
        ("javascript:alert(1)", False),
        ("JAVASCRIPT:alert(1)", False),
        ("data:text/html,<script>alert(1)</script>", False),
        ("file:///etc/passwd", False),
        ("https://x.com/<script>", False),
        ("https://exa mple.com", False),
        ("ftp://example.com/x", False),
    ],
)
def test_repository_url_must_be_a_real_repository_location(client, url, ok):
    w = make_world(client, agents=(), project=False)
    r = client.post(
        f"{API}/projects",
        headers=w.user_headers,
        json={
            "workspace_id": w.workspace_id,
            "name": f"p-{uuid.uuid4().hex[:6]}",
            "repository_url": url,
        },
    )
    assert (r.status_code == 201) is ok, r.text


def test_runner_completion_validates_branch_and_commit_like_regular_submission(client):
    w = make_world(client, agents=("alpha", "beta"))
    a, b = w.agents["alpha"], w.agents["beta"]
    client.post(
        f"{API}/tasks",
        headers=a.headers,
        json={"project_id": w.project_id, "title": "t", "assigned_agent_id": b.id},
    )
    job = client.post(f"{API}/runner/claim", headers=b.headers, json={}).json()["job_id"]
    for bad in ({"branch": "--upload-pack=evil"}, {"branch": "a/../b"}, {"commit_hash": "zzzz"}):
        r = client.post(
            f"{API}/runner/jobs/{job}/complete", headers=b.headers, json={"summary": "s", **bad}
        )
        assert r.status_code == 422, bad


# ---- production configuration ---------------------------------------------------------------


def test_production_settings_are_strict(monkeypatch):
    base = {
        "APP_ENV": "production",
        "JWT_SECRET": "x" * 40,
        "MCP_ALLOWED_HOSTS": "bridge.example.com",
    }
    for k, v in base.items():
        monkeypatch.setenv(k, v)
    assert Settings().mcp_allowed_host_list == ["bridge.example.com"]
    monkeypatch.setenv("MCP_ALLOWED_HOSTS", "")
    with pytest.raises(ValueError, match="MCP_ALLOWED_HOSTS"):
        Settings()
    monkeypatch.setenv("MCP_ALLOWED_HOSTS", "bridge.example.com")
    monkeypatch.setenv("JWT_SECRET", "short")
    with pytest.raises(ValueError, match="JWT_SECRET"):
        Settings()


def test_production_app_hides_docs_and_sends_hsts(monkeypatch):
    for k, v in {
        "APP_ENV": "production",
        "JWT_SECRET": "p" * 48,
        "MCP_ALLOWED_HOSTS": "bridge.example.com",
    }.items():
        monkeypatch.setenv(k, v)
    get_settings.cache_clear()
    try:
        prod = TestClient(create_app())
        assert prod.get("/docs").status_code == 404 and prod.get("/openapi.json").status_code == 404
        r = prod.get(f"{API}/health")
        assert "strict-transport-security" in r.headers
    finally:
        monkeypatch.undo()
        get_settings.cache_clear()
        limiter.enabled = False
        limiter.reset()


def test_metrics_endpoint_is_off_by_default_and_token_protected(monkeypatch):
    c = TestClient(app)
    assert c.get(f"{API}/metrics").status_code == 404  # disabled: no METRICS_TOKEN configured
    monkeypatch.setenv("METRICS_TOKEN", "m" * 32)
    get_settings.cache_clear()
    try:
        assert c.get(f"{API}/metrics").status_code == 401
        assert c.get(f"{API}/metrics", headers={"Authorization": "Bearer wrong"}).status_code == 401
        ok = c.get(f"{API}/metrics", headers={"Authorization": "Bearer " + "m" * 32})
        assert ok.status_code == 200 and "claudebridge_http_requests_total" in ok.text
    finally:
        monkeypatch.undo()
        get_settings.cache_clear()


# ---- concurrency ----------------------------------------------------------------------------


def run_parallel(fn, n=8):
    barrier = threading.Barrier(n)

    def worker(i):
        barrier.wait()
        return fn(TestClient(app), i)

    with ThreadPoolExecutor(n) as pool:
        return list(pool.map(worker, range(n)))


def test_concurrent_signups_with_one_email_create_one_account():
    email = f"race-{uuid.uuid4().hex[:8]}@example.com"
    codes = run_parallel(
        lambda c, i: (
            c.post(
                f"{API}/auth/signup", json={"email": email, "password": PW, "display_name": "R"}
            ).status_code
        )
    )
    assert sorted(codes) == [201] + [409] * 7


def test_concurrent_agent_registration_with_one_name(client):
    w = make_world(client, agents=())
    codes = run_parallel(
        lambda c, i: (
            c.post(
                f"{API}/agents/register",
                headers=w.user_headers,
                json={"workspace_id": w.workspace_id, "name": "samename"},
            ).status_code
        )
    )
    assert sorted(codes) == [201] + [409] * 7


def test_concurrent_refresh_of_one_token_yields_one_winner_and_revokes_the_family(client):
    w = make_world(client, agents=())
    email = client.get(f"{API}/auth/me", headers=w.user_headers).json()["user"]["email"]
    pair = client.post(f"{API}/auth/login", json={"email": email, "password": PW}).json()
    results = run_parallel(
        lambda c, i: c.post(f"{API}/auth/refresh", json={"refresh_token": pair["refresh_token"]})
    )
    codes = sorted(r.status_code for r in results)
    assert codes.count(200) == 1 and codes.count(401) == 7
    winner = next(r.json() for r in results if r.status_code == 200)
    # Replay detection killed the whole chain: even the winner's new token is now dead.
    assert (
        client.post(
            f"{API}/auth/refresh", json={"refresh_token": winner["refresh_token"]}
        ).status_code
        == 401
    )


def test_concurrent_idempotent_sends_and_creates_do_not_duplicate(client, db):
    w = make_world(client, agents=("alpha", "beta"))
    a, b = w.agents["alpha"], w.agents["beta"]
    sent = run_parallel(
        lambda c, i: (
            c.post(
                f"{API}/messages",
                headers=a.headers,
                json={"recipient_agent_id": b.id, "content": "once", "idempotency_key": "k"},
            ).status_code
        )
    )
    assert set(sent) <= {200, 201} and 201 in sent
    made = run_parallel(
        lambda c, i: (
            c.post(
                f"{API}/tasks",
                headers=a.headers,
                json={"project_id": w.project_id, "title": "once", "idempotency_key": "t"},
            ).status_code
        )
    )
    assert set(made) <= {200, 201} and 201 in made
    assert db.scalar(select(func.count()).select_from(Message)) == 1
    assert db.scalar(select(func.count()).select_from(Task)) == 1


def test_concurrent_approve_and_reject_have_one_winner(client):
    w = make_world(client, agents=("alpha",))
    ap = client.post(
        f"{API}/approvals",
        headers=w.agents["alpha"].headers,
        json={"action_type": "x", "action_details": {}},
    ).json()

    def decide(c, i):
        action = "approve" if i % 2 == 0 else "reject"
        return action, c.post(
            f"{API}/approvals/{ap['id']}/{action}", headers=w.user_headers
        ).status_code

    results = run_parallel(decide, n=8)
    final = client.get(f"{API}/approvals/{ap['id']}", headers=w.user_headers).json()["status"]
    winning = "approve" if final == "approved" else "reject"
    for action, code in results:
        assert code == (200 if action == winning else 409)


# ---- recovery -------------------------------------------------------------------------------


def test_service_survives_database_connections_being_killed(client, db):
    w = make_world(client, agents=("alpha",))
    h = w.agents["alpha"].headers
    assert client.get(f"{API}/messages/inbox", headers=h).status_code == 200
    from app.database.session import engine

    with engine.connect() as admin:  # simulate a DB restart / failover: drop every other session
        admin.execute(
            text(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                "WHERE datname = current_database() AND pid <> pg_backend_pid()"
            )
        )
        admin.commit()
    # pool_pre_ping discards the dead connections; the very next requests succeed.
    assert client.get(f"{API}/health").json() == {"status": "ok", "database": "ok"}
    assert client.get(f"{API}/messages/inbox", headers=h).status_code == 200
    assert client.get(f"{API}/auth/me", headers=w.user_headers).status_code == 200


def test_health_reports_database_outage_without_crashing(client, monkeypatch):
    from app.api import health

    class Broken:
        def connect(self):
            raise ConnectionError("db down")

    monkeypatch.setattr(health, "engine", Broken())
    r = client.get(f"{API}/health")
    assert r.status_code == 503 and r.json() == {"status": "degraded", "database": "unavailable"}


# ---- audit coverage -------------------------------------------------------------------------


def test_every_important_action_is_audited(client, db):
    w = make_world(client, agents=("alpha", "beta"))
    a, b = w.agents["alpha"], w.agents["beta"]
    email = client.get(f"{API}/auth/me", headers=w.user_headers).json()["user"]["email"]
    client.post(f"{API}/auth/login", json={"email": email, "password": "wrong-password-123"})
    tok = client.post(f"{API}/auth/login", json={"email": email, "password": PW}).json()
    client.post(f"{API}/auth/refresh", json={"refresh_token": tok["refresh_token"]})
    client.post(f"{API}/auth/logout", json={"refresh_token": tok["refresh_token"]})
    client.post(
        f"{API}/messages", headers=a.headers, json={"recipient_agent_id": b.id, "content": "hi"}
    )
    client.get(f"{API}/messages/inbox", headers=b.headers)  # delivery
    t = client.post(
        f"{API}/tasks",
        headers=a.headers,
        json={"project_id": w.project_id, "title": "x", "assigned_agent_id": b.id},
    ).json()
    client.post(f"{API}/tasks/{t['id']}/accept", headers=b.headers)
    client.post(
        f"{API}/memory",
        headers=a.headers,
        json={"project_id": w.project_id, "category": "discovery", "title": "t", "content": "c"},
    )
    ap = client.post(
        f"{API}/approvals", headers=a.headers, json={"action_type": "x", "action_details": {}}
    ).json()
    client.post(f"{API}/approvals/{ap['id']}/approve", headers=w.user_headers)
    d = client.post(
        f"{API}/projects/{w.project_id}/decisions",
        headers=a.headers,
        json={"title": "d", "description": "d"},
    ).json()
    client.post(f"{API}/decisions/{d['id']}/approve", headers=w.user_headers)
    client.post(f"{API}/agents/{b.id}/credentials/rotate", headers=w.user_headers)
    client.post(f"{API}/agents/{a.id}/credentials/revoke", headers=w.user_headers)
    client.delete(f"{API}/agents/{b.id}", headers=w.user_headers)
    seen = {x.action for x in db.scalars(select(AuditLog))}
    required = {
        "user.signup",
        "agent.registered",
        "auth.login_failed",
        "auth.login",
        "auth.refresh",
        "auth.logout",
        "message.sent",
        "message.delivered",
        "task.created",
        "task.assigned",
        "task.accepted",
        "memory.created",
        "approval.requested",
        "approval.approved",
        "decision.proposed",
        "decision.approved",
        "agent.credential_rotated",
        "agent.credential_revoked",
        "agent.deleted",
        "project.created",
    }
    assert required <= seen, f"missing audit events: {sorted(required - seen)}"
    # Audit metadata never carries secrets or message bodies.
    dump = " ".join(str(x.meta) for x in db.scalars(select(AuditLog)))
    for secret in (
        PW,
        "wrong-password-123",
        tok["access_token"],
        tok["refresh_token"],
        a.token,
        b.token,
    ):
        assert secret not in dump


def test_mcp_endpoint_answers_without_a_trailing_slash_redirect(client):
    """Behind a TLS proxy a /mcp -> /mcp/ redirect would point at http:// and MCP clients refuse it."""
    for path in ("/mcp", "/mcp/"):
        r = client.post(
            path, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, follow_redirects=False
        )
        assert r.status_code == 401, (path, r.status_code, r.headers.get("location"))
