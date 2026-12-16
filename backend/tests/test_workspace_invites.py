"""Tests for shareable workspace invite links (create, preview, signup, accept, revoke)."""

from datetime import UTC, datetime, timedelta

from sqlalchemy import select

from app.config import get_settings
from app.models import AuditLog, User, WorkspaceInvite
from app.utils.security import hash_token
from tests.helpers import PW, make_world

API = "/api/v1"


def _login(client, email: str) -> dict[str, str]:
    tok = client.post(f"{API}/auth/login", json={"email": email, "password": PW}).json()
    return {"Authorization": f"Bearer {tok['access_token']}"}


def _signup_plain(client, email: str, name: str = "User") -> tuple[dict[str, str], str]:
    r = client.post(
        f"{API}/auth/signup", json={"email": email, "password": PW, "display_name": name}
    )
    assert r.status_code == 201, r.text
    return _login(client, email), r.json()["user"]["id"]


def test_create_list_preview_and_signup_via_invite(client, db):
    w = make_world(client, agents=())

    # Owner creates a multi-use member invite link.
    r = client.post(
        f"{API}/workspaces/{w.workspace_id}/invites",
        headers=w.user_headers,
        json={"role": "member", "expires_in_hours": 48, "max_uses": 2, "label": "Frontend team"},
    )
    assert r.status_code == 201, r.text
    created = r.json()
    token = created["token"]
    inv_id = created["invite"]["id"]
    assert token.startswith("cbwi_")
    assert created["invite"]["label"] == "Frontend team"
    assert created["invite"]["max_uses"] == 2
    assert created["invite"]["uses_count"] == 0

    # Listing returns hashed prefix metadata only, never the plaintext token.
    listing = client.get(f"{API}/workspaces/{w.workspace_id}/invites", headers=w.user_headers)
    assert listing.status_code == 200
    assert token not in listing.text
    assert listing.json()[0]["token_prefix"] == token[:12]

    # Public preview reveals only non-sensitive join info.
    prev = client.get(f"{API}/invites/{token}")
    assert prev.status_code == 200
    p = prev.json()
    assert p["role"] == "member"
    assert p["workspace_name"]
    assert p["inviter_name"] == "Owner"
    assert w.workspace_id not in prev.text

    # New user signs up using the invite link: joins invited workspace directly, no orphan workspace.
    s = client.post(
        f"{API}/auth/signup",
        json={
            "email": "newdev@example.com",
            "password": PW,
            "display_name": "New Dev",
            "workspace_invite_token": token,
        },
    )
    assert s.status_code == 201, s.text
    assert s.json()["workspace"] == {"id": w.workspace_id, "name": p["workspace_name"], "role": "member"}

    new_headers = _login(client, "newdev@example.com")
    me = client.get(f"{API}/auth/me", headers=new_headers).json()
    assert [ws["id"] for ws in me["workspaces"]] == [w.workspace_id]

    # Uses count bumped and audit contains no plaintext token.
    row = db.scalar(select(WorkspaceInvite).where(WorkspaceInvite.id == inv_id))
    assert row.uses_count == 1
    assert row.token_hash == hash_token(token)
    audits = db.scalars(select(AuditLog).where(AuditLog.workspace_id == w.workspace_id)).all()
    assert all(token not in str(a.meta) for a in audits)


def test_single_use_exhaustion_expiry_and_revocation(client, db):
    w = make_world(client, agents=())

    single = client.post(
        f"{API}/workspaces/{w.workspace_id}/invites",
        headers=w.user_headers,
        json={"role": "viewer", "max_uses": 1},
    ).json()
    tok1 = single["token"]

    # First user joins cleanly.
    r1 = client.post(
        f"{API}/auth/signup",
        json={
            "email": "first@example.com",
            "password": PW,
            "display_name": "First",
            "workspace_invite_token": tok1,
        },
    )
    assert r1.status_code == 201
    assert r1.json()["workspace"]["role"] == "viewer"

    # Second user cannot reuse an exhausted link, and no orphan user is created.
    assert client.get(f"{API}/invites/{tok1}").status_code == 404
    r2 = client.post(
        f"{API}/auth/signup",
        json={
            "email": "second@example.com",
            "password": PW,
            "display_name": "Second",
            "workspace_invite_token": tok1,
        },
    )
    assert r2.status_code == 404
    assert db.scalar(select(User).where(User.email == "second@example.com")) is None

    # Revoking an unused invite immediately invalidates it.
    rev = client.post(
        f"{API}/workspaces/{w.workspace_id}/invites",
        headers=w.user_headers,
        json={"role": "member"},
    ).json()
    tok2 = rev["token"]
    assert (
        client.delete(
            f"{API}/workspaces/{w.workspace_id}/invites/{rev['invite']['id']}",
            headers=w.user_headers,
        ).status_code
        == 204
    )
    assert client.get(f"{API}/invites/{tok2}").status_code == 404

    # Expired invite returns 404 uniformly.
    exp = client.post(
        f"{API}/workspaces/{w.workspace_id}/invites",
        headers=w.user_headers,
        json={"role": "member"},
    ).json()
    inv = db.scalar(select(WorkspaceInvite).where(WorkspaceInvite.id == exp["invite"]["id"]))
    inv.expires_at = datetime.now(UTC) - timedelta(minutes=1)
    db.commit()
    assert client.get(f"{API}/invites/{exp['token']}").status_code == 404


def test_existing_user_accepts_preserves_higher_role_and_domain_lock(client):
    w = make_world(client, agents=())
    mate_headers, _ = _signup_plain(client, "mate@acme.com", "Mate")
    outsider_headers, _ = _signup_plain(client, "outsider@gmail.com", "Outsider")

    dom_inv = client.post(
        f"{API}/workspaces/{w.workspace_id}/invites",
        headers=w.user_headers,
        json={"role": "member", "allowed_domain": "@ACME.COM"},
    ).json()
    assert dom_inv["invite"]["allowed_domain"] == "acme.com"
    tok = dom_inv["token"]

    # Wrong domain is blocked without burning a use.
    bad = client.post(f"{API}/invites/{tok}/accept", headers=outsider_headers)
    assert bad.status_code == 403
    assert bad.json()["error"]["code"] == "invite_domain_mismatch"

    # Matching domain joins cleanly.
    ok = client.post(f"{API}/invites/{tok}/accept", headers=mate_headers)
    assert ok.status_code == 200
    assert ok.json()["id"] == w.workspace_id
    assert ok.json()["role"] == "member"

    # Existing owner clicking a viewer link keeps owner role and does not burn a use.
    viewer_inv = client.post(
        f"{API}/workspaces/{w.workspace_id}/invites",
        headers=w.user_headers,
        json={"role": "viewer", "max_uses": 1},
    ).json()
    rejoin = client.post(f"{API}/invites/{viewer_inv['token']}/accept", headers=w.user_headers)
    assert rejoin.status_code == 200
    assert rejoin.json()["role"] == "owner"
    inv_row = client.get(
        f"{API}/workspaces/{w.workspace_id}/invites", headers=w.user_headers
    ).json()[0]
    assert inv_row["uses_count"] == 0


def test_role_hierarchy_agent_rejection_and_signup_policy(client, monkeypatch):
    w = make_world(client, agents=("alpha",))
    admin_headers, _ = _signup_plain(client, "admin@example.com", "Admin")
    client.post(
        f"{API}/workspaces/{w.workspace_id}/members",
        headers=w.user_headers,
        json={"email": "admin@example.com", "role": "admin"},
    )

    # Admins can mint member/viewer links, never admin/owner links.
    assert (
        client.post(
            f"{API}/workspaces/{w.workspace_id}/invites",
            headers=admin_headers,
            json={"role": "admin"},
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"{API}/workspaces/{w.workspace_id}/invites",
            headers=w.user_headers,
            json={"role": "owner"},
        ).status_code
        == 400
    )
    admin_ok = client.post(
        f"{API}/workspaces/{w.workspace_id}/invites",
        headers=admin_headers,
        json={"role": "member"},
    )
    assert admin_ok.status_code == 201
    tok = admin_ok.json()["token"]

    # Agents cannot accept human workspace invites.
    assert (
        client.post(f"{API}/invites/{tok}/accept", headers=w.agents["alpha"].headers).status_code
        == 403
    )

    # A valid workspace invite satisfies SIGNUP_INVITE_CODE automatically, while SIGNUP_ENABLED=false still locks it.
    monkeypatch.setenv("SIGNUP_INVITE_CODE", "server-secret")
    get_settings.cache_clear()
    try:
        r = client.post(
            f"{API}/auth/signup",
            json={
                "email": "invited@example.com",
                "password": PW,
                "display_name": "Invited",
                "workspace_invite_token": tok,
            },
        )
        assert r.status_code == 201

        monkeypatch.setenv("SIGNUP_ENABLED", "false")
        get_settings.cache_clear()
        locked = client.post(
            f"{API}/auth/signup",
            json={
                "email": "locked@example.com",
                "password": PW,
                "display_name": "Locked",
                "workspace_invite_token": tok,
            },
        )
        assert locked.status_code == 403
    finally:
        get_settings.cache_clear()
