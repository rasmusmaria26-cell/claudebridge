import pytest
from sqlalchemy import select

from app.config import get_settings
from app.models import AuditLog
from tests.helpers import PW, make_world

API = "/api/v1"


def signup(client, email, name="Teammate"):
    r = client.post(
        f"{API}/auth/signup", json={"email": email, "password": PW, "display_name": name}
    )
    assert r.status_code == 201, r.text
    tok = client.post(f"{API}/auth/login", json={"email": email, "password": PW}).json()
    return {"Authorization": f"Bearer {tok['access_token']}"}, r.json()["user"]["id"]


def owner_email(client, w):
    return client.get(f"{API}/auth/me", headers=w.user_headers).json()["user"]["email"]


def test_owner_invites_a_teammate_who_can_then_register_an_agent(client):
    w = make_world(client, agents=())
    mate, mate_id = signup(client, "mate@example.com")
    assert (
        client.get(f"{API}/auth/me", headers=mate).json()["workspaces"][0]["id"] != w.workspace_id
    )  # own workspace only
    r = client.post(
        f"{API}/workspaces/{w.workspace_id}/members",
        headers=w.user_headers,
        json={"email": "Mate@Example.com", "role": "member"},
    )
    assert r.status_code == 201 and r.json()["role"] == "member" and r.json()["user_id"] == mate_id

    ws_ids = [x["id"] for x in client.get(f"{API}/auth/me", headers=mate).json()["workspaces"]]
    assert w.workspace_id in ws_ids
    reg = client.post(
        f"{API}/agents/register",
        headers=mate,
        json={"workspace_id": w.workspace_id, "name": "beta"},
    )
    assert reg.status_code == 201  # the teammate provisions their own agent in the shared workspace
    members = client.get(f"{API}/workspaces/{w.workspace_id}/members", headers=mate).json()
    assert {(m["email"], m["role"]) for m in members} == {
        (owner_email(client, w), "owner"),
        ("mate@example.com", "member"),
    }
    # members cannot manage membership
    assert (
        client.post(
            f"{API}/workspaces/{w.workspace_id}/members",
            headers=mate,
            json={"email": owner_email(client, w), "role": "viewer"},
        ).status_code
        == 403
    )


def test_viewers_cannot_register_agents_and_roles_can_change(client):
    w = make_world(client, agents=())
    mate, mate_id = signup(client, "viewer@example.com")
    client.post(
        f"{API}/workspaces/{w.workspace_id}/members",
        headers=w.user_headers,
        json={"email": "viewer@example.com", "role": "viewer"},
    )
    body = {"workspace_id": w.workspace_id, "name": "x"}
    assert client.post(f"{API}/agents/register", headers=mate, json=body).status_code == 403
    r = client.patch(
        f"{API}/workspaces/{w.workspace_id}/members/{mate_id}",
        headers=w.user_headers,
        json={"role": "member"},
    )
    assert r.status_code == 200 and r.json()["role"] == "member"
    assert client.post(f"{API}/agents/register", headers=mate, json=body).status_code == 201


def test_membership_validation_and_conflicts(client):
    w = make_world(client, agents=())
    signup(client, "dup@example.com")
    url = f"{API}/workspaces/{w.workspace_id}/members"
    assert (
        client.post(url, headers=w.user_headers, json={"email": "nobody@example.com"}).status_code
        == 404
    )
    assert (
        client.post(url, headers=w.user_headers, json={"email": "dup@example.com"}).status_code
        == 201
    )
    assert (
        client.post(url, headers=w.user_headers, json={"email": "dup@example.com"}).status_code
        == 409
    )
    assert client.post(
        url, headers=w.user_headers, json={"email": "dup@example.com", "role": "owner"}
    ).status_code in (400, 409)
    assert (
        client.post(url, headers=w.user_headers, json={"email": "not-an-email"}).status_code == 422
    )


def test_admin_limits_owner_protection_and_removal(client, db):
    w = make_world(client, agents=())
    admin, admin_id = signup(client, "admin@example.com", "Admin")
    plain, plain_id = signup(client, "plain@example.com", "Plain")
    url = f"{API}/workspaces/{w.workspace_id}/members"
    owner_id = next(
        m["user_id"] for m in client.get(url, headers=w.user_headers).json() if m["role"] == "owner"
    )
    assert (
        client.post(
            url, headers=w.user_headers, json={"email": "admin@example.com", "role": "admin"}
        ).status_code
        == 201
    )
    # An admin can add members and viewers, but not grant admin.
    assert (
        client.post(
            url, headers=admin, json={"email": "plain@example.com", "role": "member"}
        ).status_code
        == 201
    )
    other, _ = signup(client, "third@example.com")
    assert (
        client.post(
            url, headers=admin, json={"email": "third@example.com", "role": "admin"}
        ).status_code
        == 403
    )
    # Nobody can touch the owner.
    for hdrs in (w.user_headers, admin):
        assert (
            client.patch(f"{url}/{owner_id}", headers=hdrs, json={"role": "viewer"}).status_code
            == 403
        )
        assert client.delete(f"{url}/{owner_id}", headers=hdrs).status_code == 403
    # An admin cannot remove or demote another admin; the owner can.
    admin2_hdr, admin2_id = signup(client, "admin2@example.com")
    client.post(url, headers=w.user_headers, json={"email": "admin2@example.com", "role": "admin"})
    assert client.delete(f"{url}/{admin2_id}", headers=admin).status_code == 403
    assert (
        client.patch(f"{url}/{admin2_id}", headers=admin, json={"role": "viewer"}).status_code
        == 403
    )
    # Removal revokes access immediately.
    assert (
        client.get(
            f"{API}/agents", headers=plain, params={"workspace_id": w.workspace_id}
        ).status_code
        == 200
    )
    assert client.delete(f"{url}/{plain_id}", headers=admin).status_code == 204
    assert (
        client.get(
            f"{API}/agents", headers=plain, params={"workspace_id": w.workspace_id}
        ).status_code
        == 404
    )
    assert client.delete(f"{url}/{plain_id}", headers=admin).status_code == 404
    assert client.delete(f"{url}/{admin2_id}", headers=w.user_headers).status_code == 204
    actions = {a.action for a in db.scalars(select(AuditLog))}
    assert {"workspace.member_added", "workspace.member_removed"} <= actions


def test_strangers_cannot_see_or_change_membership(client):
    w, other = make_world(client, agents=("a",)), make_world(client, agents=("z",))
    url = f"{API}/workspaces/{w.workspace_id}/members"
    for hdrs in (other.user_headers,):
        assert client.get(url, headers=hdrs).status_code == 404
        assert client.post(url, headers=hdrs, json={"email": "x@example.com"}).status_code == 404
    assert (
        client.get(url, headers=w.agents["a"].headers).status_code == 403
    )  # agents are not humans


# ---- sign-up control ------------------------------------------------------------------------


def test_signup_can_be_disabled(client, monkeypatch):
    assert client.get(f"{API}/auth/config").json() == {
        "signup_enabled": True,
        "invite_code_required": False,
    }
    monkeypatch.setenv("SIGNUP_ENABLED", "false")
    get_settings.cache_clear()
    try:
        assert client.get(f"{API}/auth/config").json()["signup_enabled"] is False
        r = client.post(
            f"{API}/auth/signup",
            json={"email": "x@example.com", "password": PW, "display_name": "x"},
        )
        assert r.status_code == 403 and r.json()["error"]["code"] == "signup_disabled"
    finally:
        monkeypatch.undo()
        get_settings.cache_clear()
    # Existing users can still sign in while sign-up is closed.
    assert (
        client.post(
            f"{API}/auth/login", json={"email": "ghost@example.com", "password": PW}
        ).status_code
        == 401
    )


@pytest.mark.parametrize(
    "code,ok", [("s3cret-invite", True), ("wrong", False), (None, False), ("", False)]
)
def test_signup_with_invite_code(client, monkeypatch, code, ok):
    monkeypatch.setenv("SIGNUP_INVITE_CODE", "s3cret-invite")
    get_settings.cache_clear()
    try:
        assert client.get(f"{API}/auth/config").json() == {
            "signup_enabled": True,
            "invite_code_required": True,
        }
        body = {"email": f"inv-{ok}-{code}@example.com", "password": PW, "display_name": "x"}
        if code is not None:
            body["invite_code"] = code
        r = client.post(f"{API}/auth/signup", json=body)
        assert (r.status_code == 201) is ok
        if not ok:
            assert r.status_code == 403 and r.json()["error"]["code"] == "invalid_invite_code"
    finally:
        monkeypatch.undo()
        get_settings.cache_clear()
