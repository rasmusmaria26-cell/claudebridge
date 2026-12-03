import datetime as dt

from sqlalchemy import select, update

from app.models import Agent, AgentCredential, AuditLog
from tests.helpers import make_world


def test_register_returns_token_once_and_stores_only_hash(client, db):
    w = make_world(client, agents=())
    r = client.post(
        "/api/v1/agents/register",
        headers=w.user_headers,
        json={"workspace_id": w.workspace_id, "name": "alpha", "capabilities": {"langs": ["py"]}},
    )
    assert r.status_code == 201
    token = r.json()["token"]
    assert token.startswith("cbat_")
    cred = db.scalar(select(AgentCredential))
    assert token not in (cred.token_hash, cred.token_prefix) and len(cred.token_hash) == 64
    got = client.get(f"/api/v1/agents/{r.json()['agent']['id']}", headers=w.user_headers).json()
    assert "token" not in got and got["capabilities"] == {"langs": ["py"]}
    assert db.scalar(select(AuditLog).where(AuditLog.action == "agent.registered"))
    assert token not in " ".join(str(a.meta) for a in db.scalars(select(AuditLog)))


def test_duplicate_agent_name_conflicts(client):
    w = make_world(client, agents=("alpha",))
    r = client.post(
        "/api/v1/agents/register",
        headers=w.user_headers,
        json={"workspace_id": w.workspace_id, "name": "alpha"},
    )
    assert r.status_code == 409


def test_cannot_register_agent_in_foreign_workspace(client):
    mine, theirs = make_world(client, agents=()), make_world(client, agents=())
    r = client.post(
        "/api/v1/agents/register",
        headers=mine.user_headers,
        json={"workspace_id": theirs.workspace_id, "name": "intruder"},
    )
    assert r.status_code == 404  # existence of the other workspace is not revealed


def test_token_kinds_are_not_interchangeable(client):
    w = make_world(client)
    a = w.agents["alpha"]
    assert client.get("/api/v1/auth/me", headers=a.headers).status_code == 403
    assert client.get("/api/v1/messages/inbox", headers=w.user_headers).status_code == 403
    assert client.get("/api/v1/messages/inbox").status_code == 401


def test_agent_list_scoped_to_workspace(client):
    w1, w2 = make_world(client), make_world(client)
    names = {
        a["name"] for a in client.get("/api/v1/agents", headers=w1.agents["alpha"].headers).json()
    }
    assert names == {"alpha", "beta"}
    # Agent token cannot pretend to be in another workspace, nor read another workspace's agent.
    other = w2.agents["alpha"].id
    r = client.get(
        "/api/v1/agents",
        headers=w1.agents["alpha"].headers,
        params={"workspace_id": w2.workspace_id},
    )
    assert r.status_code == 403
    assert (
        client.get(f"/api/v1/agents/{other}", headers=w1.agents["alpha"].headers).status_code == 404
    )
    assert client.get(f"/api/v1/agents/{other}", headers=w1.user_headers).status_code == 404
    # Users must name a workspace they belong to.
    assert client.get("/api/v1/agents", headers=w1.user_headers).status_code == 403
    r = client.get(
        "/api/v1/agents", headers=w1.user_headers, params={"workspace_id": w2.workspace_id}
    )
    assert r.status_code == 404


def test_heartbeat_and_online_offline_tracking(client, db):
    w = make_world(client)
    a = w.agents["alpha"]
    listing = lambda: {  # noqa: E731
        x["name"]: x for x in client.get("/api/v1/agents", headers=a.headers).json()
    }
    assert listing()["alpha"]["status"] == "offline"  # never seen

    r = client.post(
        "/api/v1/agents/heartbeat",
        headers=a.headers,
        json={"status": "idle", "runner_version": "0.1.0", "health": {"runner_state": "idle"}},
    )
    assert r.status_code == 200 and r.json()["status"] == "idle"
    got = listing()["alpha"]
    assert got["runner_version"] == "0.1.0" and got["runner_health"] == {"runner_state": "idle"}
    assert listing()["beta"]["status"] == "offline"

    # Heartbeats stop -> effective status falls back to offline without any sweeper.
    db.execute(update(Agent).values(last_seen_at=dt.datetime.now(dt.UTC) - dt.timedelta(minutes=5)))
    db.commit()
    assert listing()["alpha"]["status"] == "offline"


def test_heartbeat_requires_valid_status(client):
    w = make_world(client)
    a = w.agents["alpha"]
    assert (
        client.post(
            "/api/v1/agents/heartbeat", headers=a.headers, json={"status": "bogus"}
        ).status_code
        == 422
    )
    # A graceful shutdown says "offline" and is reflected immediately (no heartbeat timeout wait).
    client.post("/api/v1/agents/heartbeat", headers=a.headers, json={"status": "online"})
    bye = client.post("/api/v1/agents/heartbeat", headers=a.headers, json={"status": "offline"})
    assert bye.status_code == 200 and bye.json()["status"] == "offline"


def test_status_patch_permissions(client):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    assert (
        client.patch(
            f"/api/v1/agents/{a.id}/status", headers=a.headers, json={"status": "busy"}
        ).json()["status"]
        == "busy"
    )
    assert (
        client.patch(
            f"/api/v1/agents/{a.id}/status", headers=b.headers, json={"status": "idle"}
        ).status_code
        == 403
    )
    assert (
        client.patch(
            f"/api/v1/agents/{b.id}/status", headers=w.user_headers, json={"status": "idle"}
        ).status_code
        == 200
    )
    other = make_world(client)
    assert (
        client.patch(
            f"/api/v1/agents/{b.id}/status", headers=other.user_headers, json={"status": "idle"}
        ).status_code
        == 404
    )


def test_revoked_credential_stops_working_immediately(client, db):
    w = make_world(client)
    a = w.agents["alpha"]
    assert client.get("/api/v1/messages/inbox", headers=a.headers).status_code == 200
    r = client.post(f"/api/v1/agents/{a.id}/credentials/revoke", headers=w.user_headers)
    assert r.json() == {"revoked": 1}
    r = client.get("/api/v1/messages/inbox", headers=a.headers)
    assert r.status_code == 401
    assert db.scalar(select(AuditLog).where(AuditLog.action == "agent.credential_revoked"))


def test_rotation_invalidates_old_token(client):
    w = make_world(client)
    a = w.agents["alpha"]
    r = client.post(f"/api/v1/agents/{a.id}/credentials/rotate", headers=w.user_headers)
    new = r.json()["token"]
    assert new != a.token
    assert client.get("/api/v1/messages/inbox", headers=a.headers).status_code == 401
    assert (
        client.get("/api/v1/messages/inbox", headers={"Authorization": f"Bearer {new}"}).status_code
        == 200
    )


def test_credential_management_requires_ownership(client):
    w, other = make_world(client), make_world(client)
    aid = w.agents["alpha"].id
    for action in ("rotate", "revoke"):
        r = client.post(f"/api/v1/agents/{aid}/credentials/{action}", headers=other.user_headers)
        assert r.status_code == 404
        r = client.post(
            f"/api/v1/agents/{aid}/credentials/{action}", headers=w.agents["beta"].headers
        )
        assert r.status_code == 403


def test_project_membership_visibility(client):
    w = make_world(client, agents=("alpha",))
    loner = w.add_agent("loner", in_project=False)
    assert [
        p["id"] for p in client.get("/api/v1/projects", headers=w.agents["alpha"].headers).json()
    ] == [w.project_id]
    assert client.get("/api/v1/projects", headers=loner.headers).json() == []
    assert client.get(f"/api/v1/projects/{w.project_id}", headers=loner.headers).status_code == 403
    members = client.get(f"/api/v1/projects/{w.project_id}/agents", headers=w.user_headers).json()
    assert [m["name"] for m in members] == ["alpha"]


def test_delete_agent_removes_agent_and_releases_active_tasks(client, db):
    w = make_world(client, agents=("alpha", "beta"))
    alpha = w.agents["alpha"]
    beta = w.agents["beta"]
    task = client.post(
        "/api/v1/tasks",
        headers=beta.headers,
        json={"project_id": w.project_id, "title": "wip", "assigned_agent_id": alpha.id},
    ).json()
    assert task["status"] == "assigned"

    r = client.delete(f"/api/v1/agents/{alpha.id}", headers=w.user_headers)
    assert r.status_code == 204
    assert client.get(f"/api/v1/agents/{alpha.id}", headers=w.user_headers).status_code == 404
    assert client.get("/api/v1/messages/inbox", headers=alpha.headers).status_code == 401
    assert db.scalar(select(AuditLog).where(AuditLog.action == "agent.deleted"))

    updated_task = client.get(f"/api/v1/tasks/{task['id']}", headers=w.user_headers).json()
    assert updated_task["assigned_agent_id"] is None
    assert updated_task["status"] == "pending"

    # The freed name can be registered again cleanly.
    re_reg = client.post(
        "/api/v1/agents/register",
        headers=w.user_headers,
        json={"workspace_id": w.workspace_id, "name": "alpha"},
    )
    assert re_reg.status_code == 201


def test_delete_agent_enforces_ownership_and_workspace_scope(client):
    w, other = make_world(client), make_world(client)
    aid = w.agents["alpha"].id
    assert client.delete(f"/api/v1/agents/{aid}", headers=other.user_headers).status_code == 404
    assert (
        client.delete(f"/api/v1/agents/{aid}", headers=w.agents["beta"].headers).status_code == 403
    )
    assert client.get(f"/api/v1/agents/{aid}", headers=w.user_headers).status_code == 200
