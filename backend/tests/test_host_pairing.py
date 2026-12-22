"""Browser device-code pairing: the host token is released once, to the runner that proved it."""

import threading
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, text

from app.middleware.security import limiter
from app.models import AuditLog, Host, HostPairing, User, WorkspaceMember
from app.models.enums import WorkspaceRole
from app.services import pairing_service
from tests.helpers import PW, make_world

API = "/api/v1"


@pytest.fixture
def world(client):
    return make_world(client, agents=("lead",))


def start(client, **kw):
    body = {"client_name": "DESKTOP-1", "os": "windows", "runner_version": "0.11.0", **kw}
    r = client.post(f"{API}/hosts/pair/start", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def approve(client, world, code, **kw):
    body = {"user_code": code, "workspace_id": world.workspace_id, "host_name": "laptop", **kw}
    return client.post(f"{API}/hosts/pair/approve", headers=world.user_headers, json=body)


def poll(client, secret, bind=None):
    body = {"device_secret": secret}
    if bind is not None:
        body["bind"] = bind
    return client.post(f"{API}/hosts/pair/token", json=body)


def expire(db, secret_hash_of=None):
    db.execute(text("UPDATE host_pairings SET expires_at = now() - interval '1 minute'"))
    db.commit()


def test_happy_path_without_loopback(client, world, db):
    p = start(client)
    assert p["expires_in"] == 600 and p["interval"] == 3
    assert p["user_code"].count("-") == 1 and len(p["user_code"]) == 9
    assert p["verification_uri_complete"].endswith(f"/pair?code={p['user_code']}")

    assert poll(client, p["device_secret"]).status_code == 202
    lookup = client.get(
        f"{API}/hosts/pair/lookup",
        headers=world.user_headers,
        params={"code": p["user_code"].lower()},
    )
    assert lookup.status_code == 200, lookup.text
    body = lookup.json()
    assert body["client"]["client_name"] == "DESKTOP-1" and body["client"]["os"] == "windows"
    assert body["loopback_port"] is None and body["client"]["ip"]

    r = approve(client, world, p["user_code"])
    assert r.status_code == 200 and r.json() == {"status": "approved", "bind_token": None}

    # slow_down only applies while waiting, so the final exchange is immediate
    done = poll(client, p["device_secret"])
    assert done.status_code == 200, done.text
    token = done.json()["token"]
    assert token.startswith("cbht_") and done.json()["host"]["name"] == "laptop"
    hb = client.post(
        f"{API}/runner/host/heartbeat",
        headers={"Authorization": f"Bearer {token}"},
        json={"installed_executors": []},
    )
    assert hb.status_code == 200

    again = poll(client, p["device_secret"])
    assert again.status_code == 400 and again.json()["error"]["code"] == "access_denied"
    actions = [a.action for a in db.scalars(select(AuditLog).order_by(AuditLog.created_at))]
    assert "host.pair_approved" in actions and "host.registered" in actions
    reg = [a for a in db.scalars(select(AuditLog)) if a.action == "host.registered"][-1]
    assert reg.meta["via"] == "pairing"


def test_nothing_secret_is_stored_in_plaintext(client, world, db):
    p = start(client, loopback_port=48000)
    bind = approve(client, world, p["user_code"]).json()["bind_token"]
    token = poll(client, p["device_secret"], bind).json()["token"]
    row = db.scalars(select(HostPairing)).one()
    dump = " ".join(str(getattr(row, c.name)) for c in HostPairing.__table__.columns)
    code = p["user_code"].replace("-", "")
    for secret in (p["device_secret"], p["user_code"], code, bind, token):
        assert secret not in dump
    assert row.start_ip is None  # purged on consume


def test_loopback_binding_requires_the_bind_token(client, world):
    p = start(client, loopback_port=48000)
    r = approve(client, world, p["user_code"])
    bind = r.json()["bind_token"]
    assert bind and bind.startswith("cbbind_")
    # without the bind the runner keeps waiting (the browser has not delivered it yet)
    assert poll(client, p["device_secret"]).status_code == 202
    wrong = poll(client, p["device_secret"], "cbbind_wrong")
    assert wrong.status_code == 400 and wrong.json()["error"]["code"] == "invalid_bind"
    ok = poll(client, p["device_secret"], bind)
    assert ok.status_code == 200 and ok.json()["token"].startswith("cbht_")


def test_no_bind_token_without_a_loopback_port(client, world):
    p = start(client)
    assert approve(client, world, p["user_code"]).json()["bind_token"] is None


def test_unknown_denied_expired_and_consumed_states(client, world, db):
    bad = poll(client, "cbps_" + "x" * 40)
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "access_denied"

    denied = start(client)
    r = client.post(
        f"{API}/hosts/pair/deny",
        headers=world.user_headers,
        json={"user_code": denied["user_code"]},
    )
    assert r.status_code == 200 and r.json() == {"status": "denied"}
    assert poll(client, denied["device_secret"]).json()["error"]["code"] == "access_denied"
    after = client.get(
        f"{API}/hosts/pair/lookup", headers=world.user_headers, params={"code": denied["user_code"]}
    )
    assert after.status_code == 404 and after.json()["error"]["code"] == "pair_not_found"

    old = start(client)
    expire(db)
    assert poll(client, old["device_secret"]).json()["error"]["code"] == "expired_token"
    gone = client.get(
        f"{API}/hosts/pair/lookup", headers=world.user_headers, params={"code": old["user_code"]}
    )
    unknown = client.get(
        f"{API}/hosts/pair/lookup", headers=world.user_headers, params={"code": "ZZZZ-ZZZZ"}
    )
    assert gone.status_code == unknown.status_code == 404
    assert gone.json() == unknown.json()  # expired is indistinguishable from unknown
    assert approve(client, world, old["user_code"]).status_code == 404


def test_approval_that_expires_before_exchange_releases_nothing(client, world, db):
    p = start(client)
    assert approve(client, world, p["user_code"]).status_code == 200
    expire(db)
    r = poll(client, p["device_secret"])
    assert r.status_code == 400 and r.json()["error"]["code"] == "expired_token"
    assert db.scalars(select(Host)).all() == []


def test_double_exchange_yields_exactly_one_host(client, world, db):
    p = start(client)
    approve(client, world, p["user_code"])
    results = []

    def go():
        results.append(poll(client, p["device_secret"]).status_code)

    threads = [threading.Thread(target=go) for _ in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(results) == [200, 400, 400, 400, 400, 400], results
    assert len(db.scalars(select(Host)).all()) == 1


def test_slow_down_is_database_backed(client, world, db):
    p = start(client)
    assert poll(client, p["device_secret"]).status_code == 202
    fast = poll(client, p["device_secret"])
    assert fast.status_code == 429 and fast.json()["error"]["code"] == "slow_down"
    assert int(fast.headers["Retry-After"]) >= 3
    db.execute(text("UPDATE host_pairings SET last_polled_at = now() - interval '10 seconds'"))
    db.commit()
    assert poll(client, p["device_secret"]).status_code == 202


def test_poll_count_is_capped(client, world, db):
    p = start(client)
    db.execute(text("UPDATE host_pairings SET poll_count = 400"))
    db.commit()
    assert poll(client, p["device_secret"]).json()["error"]["code"] == "expired_token"


def test_replace_revokes_in_the_same_transaction_and_checks_ownership(client, world, db):
    old = client.post(
        f"{API}/hosts/register",
        headers=world.user_headers,
        json={"workspace_id": world.workspace_id, "name": "laptop"},
    ).json()
    p = start(client)
    clash = approve(client, world, p["user_code"])
    assert clash.status_code == 409 and clash.json()["error"]["code"] == "name_taken"
    ok = approve(client, world, p["user_code"], replace_host_id=old["host"]["id"])
    assert ok.status_code == 200
    done = poll(client, p["device_secret"])
    assert done.status_code == 200
    db.expire_all()
    assert db.get(Host, uuid.UUID(old["host"]["id"])).revoked_at is not None
    assert old["token"] != done.json()["token"]
    stale = client.post(
        f"{API}/runner/host/heartbeat",
        headers={"Authorization": f"Bearer {old['token']}"},
        json={"installed_executors": []},
    )
    assert stale.status_code == 401

    # someone else's host can never be replaced, and the failure is a plain 404
    other = make_world(client, agents=())
    theirs = client.post(
        f"{API}/hosts/register",
        headers=other.user_headers,
        json={"workspace_id": other.workspace_id, "name": "theirs"},
    ).json()
    p2 = start(client)
    r = approve(
        client, world, p2["user_code"], host_name="mine", replace_host_id=theirs["host"]["id"]
    )
    assert r.status_code == 404


def test_strangers_viewers_and_agents_cannot_approve(client, world, db):
    other = make_world(client, agents=("zed",))
    p = start(client)
    assert (
        client.post(
            f"{API}/hosts/pair/approve",
            headers=other.user_headers,
            json={
                "user_code": p["user_code"],
                "workspace_id": world.workspace_id,
                "host_name": "x",
            },
        ).status_code
        == 404
    )
    email = "pair-viewer@example.com"
    client.post(f"{API}/auth/signup", json={"email": email, "password": PW, "display_name": "V"})
    viewer = db.scalar(select(User).where(User.email == email))
    db.add(
        WorkspaceMember(
            workspace_id=uuid.UUID(world.workspace_id), user_id=viewer.id, role=WorkspaceRole.VIEWER
        )
    )
    db.commit()
    vtok = client.post(f"{API}/auth/login", json={"email": email, "password": PW}).json()[
        "access_token"
    ]
    r = client.post(
        f"{API}/hosts/pair/approve",
        headers={"Authorization": f"Bearer {vtok}"},
        json={"user_code": p["user_code"], "workspace_id": world.workspace_id, "host_name": "x"},
    )
    assert r.status_code == 403
    agent = client.get(
        f"{API}/hosts/pair/lookup",
        headers=other.agents["zed"].headers,
        params={"code": p["user_code"]},
    )
    assert agent.status_code == 403
    assert poll(client, p["device_secret"]).status_code == 202  # still pending: nothing leaked
    assert db.scalars(select(Host)).all() == []


def test_demoted_approver_cannot_release_a_host(client, world, db):
    p = start(client)
    approve(client, world, p["user_code"])
    db.execute(text("UPDATE workspace_members SET role = 'viewer'"))
    db.commit()
    r = poll(client, p["device_secret"])
    assert r.status_code == 400 and r.json()["error"]["code"] == "access_denied"
    assert db.scalars(select(Host)).all() == []


def test_client_info_is_sanitised(client, world, db):
    p = start(client, client_name="evil\x00\x1b[31m\u202ename\n", host_name="h\x07\u2066y")
    row = db.scalars(select(HostPairing)).one()
    name = row.client_info["client_name"]
    assert name == "evil[31mname"
    assert row.requested_host_name == "hy"
    assert p["user_code"]
    # over-long and out-of-range input is refused outright
    assert client.post(f"{API}/hosts/pair/start", json={"client_name": "x" * 65}).status_code == 422
    assert client.post(f"{API}/hosts/pair/start", json={"loopback_port": 80}).status_code == 422
    assert client.post(f"{API}/hosts/pair/start", json={"loopback_port": 70000}).status_code == 422
    assert client.post(f"{API}/hosts/pair/start", json={"os": "plan9"}).status_code == 422


def test_dashboard_unconfigured(client, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "cors_origins", "http://a.example,http://b.example")
    monkeypatch.setattr(get_settings(), "dashboard_url", "")
    r = client.post(f"{API}/hosts/pair/start", json={})
    assert r.status_code == 503 and r.json()["error"]["code"] == "dashboard_unconfigured"


def test_throttles(client, world):
    limiter.reset()
    limiter.enabled = True
    try:
        for _ in range(10):
            assert client.post(f"{API}/hosts/pair/start", json={}).status_code == 201
        blocked = client.post(f"{API}/hosts/pair/start", json={})
        assert blocked.status_code == 429 and "Retry-After" in blocked.headers
        limiter.reset()
        codes = []
        for _ in range(11):
            codes.append(
                client.get(
                    f"{API}/hosts/pair/lookup",
                    headers=world.user_headers,
                    params={"code": "ZZZZ-ZZZZ"},
                ).status_code
            )
        assert codes[:10] == [404] * 10 and codes[10] == 429
    finally:
        limiter.enabled = False
        limiter.reset()


def test_pending_cap(client, monkeypatch):
    monkeypatch.setattr(pairing_service, "MAX_PENDING", 2)
    assert client.post(f"{API}/hosts/pair/start", json={}).status_code == 201
    assert client.post(f"{API}/hosts/pair/start", json={}).status_code == 201
    assert client.post(f"{API}/hosts/pair/start", json={}).status_code == 429


def test_sweeper_purges_ips_then_deletes_old_rows(client, db):
    start(client)
    start(client)
    now = datetime.now(UTC)
    rows = db.scalars(select(HostPairing).order_by(HostPairing.created_at)).all()
    rows[0].expires_at = now - timedelta(hours=1)  # expired: IP purged, row kept
    rows[1].expires_at = now - timedelta(days=2)  # old: deleted
    db.commit()
    assert pairing_service.sweep(db) == 1
    left = db.scalars(select(HostPairing)).all()
    assert len(left) == 1 and left[0].start_ip is None


def test_user_code_alphabet_and_format():
    assert len(pairing_service.CODE_ALPHABET) == 30
    assert not set("01ILOU") & set(pairing_service.CODE_ALPHABET)
    assert pairing_service.normalize_code(" ab-cd ef-gh ") == "ABCDEFGH"
    assert pairing_service.format_code("ABCDEFGH") == "ABCD-EFGH"
