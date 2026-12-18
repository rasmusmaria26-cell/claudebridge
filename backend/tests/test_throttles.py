"""Per-account login throttle and per-channel chat anti-flood (both off in tests unless enabled)."""

import pytest

from app.middleware.security import limiter
from tests.helpers import PW, make_world
from tests.test_channels import general, post

API = "/api/v1"


@pytest.fixture
def limits(monkeypatch, client):
    """Turns the shared limiter on with small limits; restores it afterwards."""
    from app import config

    monkeypatch.setenv("RATE_LIMIT_LOGIN_PER_ACCOUNT", "3")
    monkeypatch.setenv("RATE_LIMIT_CHAT_PER_CHANNEL", "3")
    config.get_settings.cache_clear()
    client.get(f"{API}/health/live")  # builds the middleware stack, which resets limiter.enabled
    limiter.enabled = True
    limiter.reset()
    yield
    limiter.enabled = False
    limiter.reset()
    config.get_settings.cache_clear()


def _login(client, email, password, ip):
    # The HTTP-level limiter is off in tests; rotating X-Forwarded-For stands in for many IPs.
    return client.post(
        f"{API}/auth/login",
        json={"email": email, "password": password},
        headers={"X-Forwarded-For": ip},
    )


def test_account_login_is_throttled_even_when_the_ip_changes(client, limits):
    w = make_world(client, agents=())
    email = client.get(f"{API}/auth/me", headers=w.user_headers).json()["user"]["email"]
    limiter.reset()
    statuses = [
        _login(client, email, "wrong-password", f"10.0.0.{i}").status_code for i in range(5)
    ]
    assert statuses[:3] == [401, 401, 401]
    assert statuses[3:] == [429, 429]
    r = _login(client, email, PW, "10.9.9.9")  # even the right password waits out the window
    assert r.status_code == 429
    assert r.json()["error"]["code"] == "rate_limited"
    assert int(r.headers["retry-after"]) >= 1


def test_unknown_and_known_accounts_are_throttled_identically(client, limits):
    codes = [_login(client, "nobody@example.com", "x", "1.1.1.1").status_code for _ in range(5)]
    assert codes == [401, 401, 401, 429, 429]  # no account-existence signal


def test_email_case_and_spacing_share_one_bucket(client, limits):
    for i, variant in enumerate(
        ["A@Example.com", "a@example.com", " a@example.com ", "A@EXAMPLE.COM"]
    ):
        r = _login(client, variant, "x", f"2.2.2.{i}")
    assert r.status_code == 429


def test_other_accounts_are_not_affected(client, limits):
    for _ in range(4):
        _login(client, "victim@example.com", "x", "3.3.3.3")
    assert _login(client, "someone-else@example.com", "x", "3.3.3.3").status_code == 401


def test_chat_flood_is_limited_per_sender_and_channel(client, limits):
    w = make_world(client, agents=("alpha",))
    gen = general(client, w.user_headers, w.workspace_id)["id"]
    limiter.reset()
    codes = [post(client, w.user_headers, gen, f"m{i}").status_code for i in range(5)]
    assert codes[:3] == [201, 201, 201]
    assert codes[3:] == [429, 429]
    # another sender (an agent) in the same channel has its own budget
    alpha = w.agents["alpha"]
    r = post(client, alpha.headers, gen, "agent hello")
    assert r.status_code in (201, 403)  # not 429: its own bucket
    assert r.status_code != 429


def test_idempotent_replay_does_not_consume_the_chat_budget(client, limits):
    w = make_world(client, agents=())
    gen = general(client, w.user_headers, w.workspace_id)["id"]
    limiter.reset()
    first = post(client, w.user_headers, gen, "once", idempotency_key="k-1")
    assert first.status_code == 201
    for _ in range(6):
        assert post(client, w.user_headers, gen, "once", idempotency_key="k-1").status_code in (
            200,
            201,
        )
