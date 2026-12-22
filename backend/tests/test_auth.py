import datetime as dt

import jwt
import pytest
from sqlalchemy import select, update

from app.config import get_settings
from app.models import AuditLog, RefreshToken, User, WorkspaceMember
from app.utils.security import ACCESS_TOKEN_TYPE, JWT_ALGORITHM, hash_password, verify_password

PW = "correct-horse-battery"


def signup(client, email="a@example.com", pw=PW, name="Ann"):
    return client.post(
        "/api/v1/auth/signup", json={"email": email, "password": pw, "display_name": name}
    )


def login(client, email="a@example.com", pw=PW):
    return client.post("/api/v1/auth/login", json={"email": email, "password": pw})


def test_password_hashing_roundtrip_and_rejects_wrong():
    h = hash_password(PW)
    assert h != PW and h.startswith("$argon2")
    assert verify_password(PW, h)
    assert not verify_password("nope", h)
    assert not verify_password(PW, None)  # unknown user path


def test_signup_creates_user_workspace_and_owner_membership(client, db):
    r = signup(client)
    assert r.status_code == 201
    body = r.json()
    assert body["workspace"]["role"] == "owner"
    assert "password" not in str(body)
    user = db.scalar(select(User))
    assert user.password_hash != PW
    member = db.scalar(select(WorkspaceMember))
    assert member.user_id == user.id and member.role.value == "owner"


def test_signup_email_is_case_insensitive_unique(client):
    assert signup(client, "Bob@Example.com").status_code == 201
    r = signup(client, "bob@example.COM")
    assert r.status_code == 409
    assert r.json()["error"]["code"] == "email_taken"


def test_signup_validation(client):
    assert signup(client, pw="short").status_code == 422
    r = signup(client, email="not-an-email")
    assert r.status_code == 422 and r.json()["error"]["code"] == "validation_error"


def test_login_and_me(client, monkeypatch):
    signup(client)
    r = login(client)
    assert r.status_code == 200
    tok = r.json()
    assert tok["token_type"] == "bearer" and tok["expires_in"] > 0
    me = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {tok['access_token']}"})
    assert me.status_code == 200
    assert me.json()["user"]["email"] == "a@example.com"
    assert len(me.json()["workspaces"]) == 1
    assert me.json()["dashboard_url"] is None

    monkeypatch.setenv("DASHBOARD_URL", "https://claudebridge.onrender.com/")
    get_settings.cache_clear()
    try:
        me_dash = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {tok['access_token']}"})
        assert me_dash.status_code == 200
        assert me_dash.json()["dashboard_url"] == "https://claudebridge.onrender.com"
    finally:
        monkeypatch.undo()
        get_settings.cache_clear()


def test_login_failures_are_indistinguishable(client):
    signup(client)
    wrong_pw = login(client, pw="wrong-password-123")
    no_user = login(client, email="ghost@example.com")
    assert wrong_pw.status_code == no_user.status_code == 401
    assert wrong_pw.json() == no_user.json()


@pytest.mark.parametrize("header", [None, "Bearer garbage", "Basic abc", "Bearer "])
def test_me_rejects_missing_or_bad_tokens(client, header):
    headers = {"Authorization": header} if header else {}
    r = client.get("/api/v1/auth/me", headers=headers)
    assert r.status_code == 401
    assert r.json()["error"]["code"] == "unauthenticated"


def _forge(user_id, **over):
    now = dt.datetime.now(dt.UTC)
    payload = {
        "iss": "claudebridge",
        "sub": str(user_id),
        "type": ACCESS_TOKEN_TYPE,
        "iat": now,
        "exp": now + dt.timedelta(minutes=5),
        **over,
    }
    return jwt.encode(payload, get_settings().jwt_secret, algorithm=JWT_ALGORITHM)


def test_expired_wrong_type_and_wrongly_signed_tokens_rejected(client, db):
    signup(client)
    uid = db.scalar(select(User.id))
    expired = _forge(uid, exp=dt.datetime.now(dt.UTC) - dt.timedelta(seconds=5))
    wrong_type = _forge(uid, type="refresh")
    bad_sig = jwt.encode(
        {"sub": str(uid), "type": "access", "iat": 1, "exp": 9999999999},
        "some-other-secret-that-is-long-enough!!",
        algorithm="HS256",
    )
    for tok in (expired, wrong_type, bad_sig):
        r = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {tok}"})
        assert r.status_code == 401
    ok = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {_forge(uid)}"})
    assert ok.status_code == 200


def test_refresh_rotates_and_old_token_reuse_revokes_family(client):
    signup(client)
    first = login(client).json()
    second = client.post("/api/v1/auth/refresh", json={"refresh_token": first["refresh_token"]})
    assert second.status_code == 200
    new_refresh = second.json()["refresh_token"]
    assert new_refresh != first["refresh_token"]

    # Replaying the already-rotated token is treated as theft: whole family revoked.
    replay = client.post("/api/v1/auth/refresh", json={"refresh_token": first["refresh_token"]})
    assert replay.status_code == 401
    after = client.post("/api/v1/auth/refresh", json={"refresh_token": new_refresh})
    assert after.status_code == 401


def test_refresh_rejects_unknown_and_expired(client, db):
    signup(client)
    assert (
        client.post(
            "/api/v1/auth/refresh", json={"refresh_token": "cbrt_unknown_token_value"}
        ).status_code
        == 401
    )
    tok = login(client).json()["refresh_token"]
    db.execute(update(RefreshToken).values(expires_at=dt.datetime.now(dt.UTC) - dt.timedelta(1)))
    db.commit()
    assert client.post("/api/v1/auth/refresh", json={"refresh_token": tok}).status_code == 401


def test_logout_revokes_and_is_idempotent(client):
    signup(client)
    tok = login(client).json()["refresh_token"]
    assert client.post("/api/v1/auth/logout", json={"refresh_token": tok}).status_code == 204
    assert client.post("/api/v1/auth/logout", json={"refresh_token": tok}).status_code == 204
    assert (
        client.post(
            "/api/v1/auth/logout", json={"refresh_token": "cbrt_never_issued_value"}
        ).status_code
        == 204
    )
    assert client.post("/api/v1/auth/refresh", json={"refresh_token": tok}).status_code == 401


def test_refresh_tokens_are_stored_hashed(client, db):
    signup(client)
    tok = login(client).json()["refresh_token"]
    stored = db.scalar(select(RefreshToken.token_hash))
    assert tok not in stored and len(stored) == 64


def test_auth_events_audited_without_secrets(client, db):
    signup(client)
    login(client, pw="wrong-password-123")
    tok = login(client).json()
    client.post("/api/v1/auth/logout", json={"refresh_token": tok["refresh_token"]})
    actions = {a.action for a in db.scalars(select(AuditLog))}
    assert {"user.signup", "auth.login_failed", "auth.login", "auth.logout"} <= actions
    dump = " ".join(str(a.meta) for a in db.scalars(select(AuditLog)))
    for secret in (PW, "wrong-password-123", tok["access_token"], tok["refresh_token"]):
        assert secret not in dump


def test_openapi_documents_auth_routes(client):
    paths = client.get("/openapi.json").json()["paths"]
    for p in ("/api/v1/auth/login", "/api/v1/auth/refresh", "/api/v1/auth/logout"):
        assert p in paths


def test_production_rejects_default_jwt_secret(monkeypatch):
    from app.config import Settings

    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("JWT_SECRET", "change-me-generate-a-long-random-string")
    with pytest.raises(ValueError):
        Settings()
