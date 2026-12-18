"""Access-token revocation (users.token_version), sign-out-everywhere, password change, operator reset."""

import json
import time
import uuid
from datetime import UTC, datetime, timedelta

import jwt
import pytest
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

from app import cli
from app.api import ws as ws_module
from app.config import get_settings
from app.utils.security import (
    ACCESS_TOKEN_TYPE,
    JWT_ALGORITHM,
    JWT_ISSUER,
    decode_access_claims,
)
from tests.helpers import PW, make_world
from tests.test_channels import add_teammate

API = "/api/v1"
NEW_PW = "a-brand-new-passphrase-42"


@pytest.fixture
def w(client):
    return make_world(client, agents=("alpha",))


def email_of(client, headers):
    return client.get(f"{API}/auth/me", headers=headers).json()["user"]["email"]


def login(client, email, password=PW):
    return client.post(f"{API}/auth/login", json={"email": email, "password": password})


def bearer(tokens):
    return {"Authorization": f"Bearer {tokens['access_token']}"}


def status_of(client, headers):
    return client.get(f"{API}/auth/me", headers=headers).status_code


# ---- claims ---------------------------------------------------------------------------------


def _legacy_token(user_id, **extra):
    now = datetime.now(UTC)
    claims = {
        "sub": str(user_id),
        "type": ACCESS_TOKEN_TYPE,
        "iss": JWT_ISSUER,
        "jti": uuid.uuid4().hex,
        "iat": now,
        "exp": now + timedelta(minutes=5),
        **extra,
    }
    return jwt.encode(claims, get_settings().jwt_secret, algorithm=JWT_ALGORITHM)


def test_new_tokens_carry_the_version_and_old_ones_read_as_zero(client, w):
    token = w.user_headers["Authorization"].split(" ", 1)[1]
    me = client.get(f"{API}/auth/me", headers=w.user_headers).json()["user"]
    assert decode_access_claims(token).version == 0
    legacy = _legacy_token(me["id"])  # issued before this release: no `ver`
    assert decode_access_claims(legacy).version == 0
    assert status_of(client, {"Authorization": f"Bearer {legacy}"}) == 200


@pytest.mark.parametrize("bad", ["1", True, 1.5, None])
def test_malformed_version_claims_are_rejected(bad):
    assert decode_access_claims(_legacy_token(uuid.uuid4(), ver=bad)) is None


def test_a_token_with_the_wrong_version_is_rejected(client, w):
    me = client.get(f"{API}/auth/me", headers=w.user_headers).json()["user"]
    assert status_of(client, {"Authorization": f"Bearer {_legacy_token(me['id'], ver=5)}"}) == 401


# ---- logout-all -----------------------------------------------------------------------------


def test_logout_all_revokes_access_and_refresh_tokens_immediately(client, w):
    email = email_of(client, w.user_headers)
    phone = login(client, email).json()
    laptop = login(client, email).json()
    assert status_of(client, bearer(phone)) == 200 and status_of(client, bearer(laptop)) == 200

    r = client.post(f"{API}/auth/logout-all", headers=bearer(phone))
    assert r.status_code == 204

    for tokens in (phone, laptop, {"access_token": w.user_headers["Authorization"][7:]}):
        assert status_of(client, bearer(tokens)) == 401  # no waiting for the 15 minute expiry
    for tokens in (phone, laptop):
        r = client.post(f"{API}/auth/refresh", json={"refresh_token": tokens["refresh_token"]})
        assert r.status_code == 401
    fresh = login(client, email).json()  # signing in again works and gets the new version
    assert status_of(client, bearer(fresh)) == 200
    assert decode_access_claims(fresh["access_token"]).version == 1


def test_logout_all_only_affects_that_account(client, w):
    headers, _, _ = add_teammate(client, w)
    assert client.post(f"{API}/auth/logout-all", headers=w.user_headers).status_code == 204
    assert status_of(client, headers) == 200


def test_normal_logout_still_only_ends_one_session(client, w):
    email = email_of(client, w.user_headers)
    a, b = login(client, email).json(), login(client, email).json()
    client.post(f"{API}/auth/logout", json={"refresh_token": a["refresh_token"]})
    assert status_of(client, bearer(b)) == 200  # unchanged behaviour


def test_logout_all_is_audited_and_requires_a_user(client, w):
    from sqlalchemy import select

    from app.database.session import SessionLocal
    from app.models import AuditLog

    assert client.post(f"{API}/auth/logout-all").status_code == 401
    assert (
        client.post(f"{API}/auth/logout-all", headers=w.agents["alpha"].headers).status_code == 403
    )
    client.post(f"{API}/auth/logout-all", headers=w.user_headers)
    with SessionLocal() as db:
        assert db.scalar(select(AuditLog).where(AuditLog.action == "auth.logout_all"))


def test_a_viewer_can_sign_out_their_own_sessions(client, w):
    headers, _, _ = add_teammate(client, w, role="viewer")
    assert client.post(f"{API}/auth/logout-all", headers=headers).status_code == 204
    assert status_of(client, headers) == 401


# ---- change-password ------------------------------------------------------------------------


def test_change_password_signs_out_other_devices_but_not_this_one(client, w):
    email = email_of(client, w.user_headers)
    this_device, other = login(client, email).json(), login(client, email).json()

    r = client.post(
        f"{API}/auth/change-password",
        headers=bearer(this_device),
        json={"current_password": PW, "new_password": NEW_PW},
    )
    assert r.status_code == 200, r.text
    fresh = r.json()
    assert status_of(client, bearer(fresh)) == 200  # this device continues
    assert status_of(client, bearer(this_device)) == 401
    assert status_of(client, bearer(other)) == 401
    assert (
        client.post(
            f"{API}/auth/refresh", json={"refresh_token": other["refresh_token"]}
        ).status_code
        == 401
    )
    assert login(client, email, PW).status_code == 401
    assert login(client, email, NEW_PW).status_code == 200
    assert (
        client.post(
            f"{API}/auth/refresh", json={"refresh_token": fresh["refresh_token"]}
        ).status_code
        == 200
    )


def test_change_password_rejects_wrong_current_weak_and_unchanged_passwords(client, w):
    email = email_of(client, w.user_headers)
    h = w.user_headers

    def change(current, new):
        return client.post(
            f"{API}/auth/change-password",
            headers=h,
            json={"current_password": current, "new_password": new},
        )

    wrong = change("not-my-password", NEW_PW)
    assert wrong.status_code == 401 and wrong.json()["error"]["code"] == "invalid_credentials"
    assert change(PW, "short").status_code == 422
    same = change(PW, PW)
    assert same.status_code == 400 and same.json()["error"]["code"] == "password_reused"
    assert status_of(client, h) == 200 and login(client, email, PW).status_code == 200  # untouched


def test_change_password_requires_a_user_token(client, w):
    body = {"current_password": PW, "new_password": NEW_PW}
    assert client.post(f"{API}/auth/change-password", json=body).status_code == 401
    r = client.post(f"{API}/auth/change-password", headers=w.agents["alpha"].headers, json=body)
    assert r.status_code == 403


def test_change_password_is_audited_without_secrets(client, w):
    from sqlalchemy import select

    from app.database.session import SessionLocal
    from app.models import AuditLog

    client.post(
        f"{API}/auth/change-password",
        headers=w.user_headers,
        json={"current_password": PW, "new_password": NEW_PW},
    )
    with SessionLocal() as db:
        row = db.scalar(select(AuditLog).where(AuditLog.action == "auth.password_changed"))
        assert row is not None
        assert PW not in json.dumps(row.meta or {}) and NEW_PW not in json.dumps(row.meta or {})


# ---- operator reset -------------------------------------------------------------------------


def test_operator_reset_password_cli(client, w, capsys):
    email = email_of(client, w.user_headers)
    tokens = login(client, email).json()
    assert cli.main(["reset-password", email.upper()]) == 0
    printed = capsys.readouterr().out.strip()
    assert len(printed) >= 12 and printed != PW
    assert status_of(client, bearer(tokens)) == 401  # every session is gone
    assert status_of(client, w.user_headers) == 401
    assert login(client, email, PW).status_code == 401
    assert login(client, email, printed).status_code == 200


def test_operator_reset_password_unknown_account(capsys):
    assert cli.main(["reset-password", "nobody@example.com"]) == 1
    out = capsys.readouterr()
    assert out.out == "" and "No account" in out.err


# ---- websocket ------------------------------------------------------------------------------


def test_websocket_is_closed_after_sign_out_everywhere(live_server, client, w, monkeypatch):
    monkeypatch.setattr(ws_module, "REVALIDATE_INTERVAL", 0.0)  # check on every message
    token = w.user_headers["Authorization"].split(" ", 1)[1]
    url = live_server.replace("http://", "ws://") + "/api/v1/ws"
    sock = connect(url)
    try:
        sock.send(json.dumps({"type": "auth", "token": token, "workspace_id": w.workspace_id}))
        assert json.loads(sock.recv(timeout=5))["type"] == "ready"
        # a revoked token cannot open a new socket either
        client.post(f"{API}/auth/logout-all", headers=w.user_headers)
        sock.send("ping")
        deadline = time.monotonic() + 8
        with pytest.raises(ConnectionClosed) as closed:
            while time.monotonic() < deadline:
                sock.recv(timeout=max(0.1, deadline - time.monotonic()))
        assert closed.value.rcvd.code == 4403
    finally:
        sock.close()
    again = connect(url)
    try:
        again.send(json.dumps({"type": "auth", "token": token, "workspace_id": w.workspace_id}))
        with pytest.raises(ConnectionClosed) as closed:
            again.recv(timeout=5)
        assert closed.value.rcvd.code == 4403
    finally:
        again.close()
