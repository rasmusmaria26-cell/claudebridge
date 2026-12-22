"""Host runner registration, placement rules, hosted sub-agents, and token exchange."""

import uuid

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.models import Agent, AuditLog, User, WorkspaceMember
from app.models.enums import WorkspaceRole
from tests.helpers import PW, Mcp, McpToolError, make_world

API = "/api/v1"


@pytest.fixture
def world(client):
    return make_world(client, agents=("lead",))


def test_host_register_heartbeat_list_and_revoke(client, world, db):
    reg = client.post(
        f"{API}/hosts/register",
        headers=world.user_headers,
        json={"workspace_id": world.workspace_id, "name": "dev-laptop"},
    )
    assert reg.status_code == 201, reg.text
    body = reg.json()
    assert body["token"].startswith("cbht_")
    host_id = body["host"]["id"]
    assert body["host"]["status"] == "offline"
    h_headers = {"Authorization": f"Bearer {body['token']}"}

    hb = client.post(
        f"{API}/runner/host/heartbeat",
        headers=h_headers,
        json={
            "installed_executors": ["claude", "agy"],
            "configured_project_ids": [world.project_id],
            "runner_version": "0.10.0",
        },
    )
    assert hb.status_code == 200, hb.text
    assert hb.json()["status"] == "online"
    assert hb.json()["installed_executors"] == ["agy", "claude"]

    listed = client.get(
        f"{API}/hosts", headers=world.user_headers, params={"workspace_id": world.workspace_id}
    )
    assert listed.status_code == 200
    assert [h["name"] for h in listed.json()] == ["dev-laptop"]

    rev = client.delete(f"{API}/hosts/{host_id}", headers=world.user_headers)
    assert rev.status_code == 200
    assert rev.json()["status"] == "revoked"
    assert (
        client.post(f"{API}/runner/host/heartbeat", headers=h_headers, json={}).status_code == 401
    )


def test_hosted_register_subagent_omits_token_and_mints_via_host(live_server, client, world, db):
    reg = client.post(
        f"{API}/hosts/register",
        headers=world.user_headers,
        json={"workspace_id": world.workspace_id, "name": "laptop-1"},
    ).json()
    h_headers = {"Authorization": f"Bearer {reg['token']}"}
    client.post(
        f"{API}/runner/host/heartbeat",
        headers=h_headers,
        json={
            "installed_executors": ["claude", "agy"],
            "configured_project_ids": [world.project_id],
        },
    )

    lead = Mcp(f"{live_server}/mcp", world.agents["lead"].token)
    res = lead.call(
        "register_subagent",
        name="web-agent",
        role="frontend",
        project_id=world.project_id,
        executor="agy",
    )
    assert res["hosting"] == "hosted"
    assert "token" not in res
    assert res["agent"]["executor"] == "agy"
    assert res["agent"]["host_id"] == reg["host"]["id"]

    hosted = client.get(f"{API}/runner/host/agents", headers=h_headers)
    assert hosted.status_code == 200
    assert [a["name"] for a in hosted.json()] == ["web-agent"]

    mint1 = client.post(
        f"{API}/runner/host/agents/{res['agent']['id']}/token", headers=h_headers, json={}
    )
    assert mint1.status_code == 200
    tok1 = mint1.json()["token"]
    assert tok1.startswith("cbat_")

    # A second mint rotates/revokes the first credential cleanly.
    mint2 = client.post(
        f"{API}/runner/host/agents/{res['agent']['id']}/token", headers=h_headers, json={}
    )
    tok2 = mint2.json()["token"]
    assert tok2 != tok1
    assert (
        client.post(
            f"{API}/runner/claim", headers={"Authorization": f"Bearer {tok1}"}, json={}
        ).status_code
        == 401
    )
    assert (
        client.post(
            f"{API}/runner/claim", headers={"Authorization": f"Bearer {tok2}"}, json={}
        ).status_code
        == 204
    )

    audit = db.scalar(select(AuditLog).where(AuditLog.action == "agent.host_token_minted"))
    assert audit is not None
    assert audit.meta["host_id"] == reg["host"]["id"]
    assert tok1 not in str(audit.meta) and tok2 not in str(audit.meta)


def test_unhosted_subagent_never_falls_back_to_teammate_host_and_adopts_on_heartbeat(
    live_server, client, world, db
):
    # Another teammate in the same workspace registers a host with codex, but it must NOT host world owner's agents.
    teammate_email = f"mate-{uuid.uuid4().hex[:6]}@example.com"
    client.post(
        f"{API}/auth/signup",
        json={"email": teammate_email, "password": PW, "display_name": "Mate"},
    )
    mate = db.scalar(select(User).where(User.email == teammate_email))
    db.add(
        WorkspaceMember(
            workspace_id=uuid.UUID(world.workspace_id), user_id=mate.id, role=WorkspaceRole.MEMBER
        )
    )
    db.commit()
    mate_tok = client.post(
        f"{API}/auth/login", json={"email": teammate_email, "password": PW}
    ).json()["access_token"]
    mate_headers = {"Authorization": f"Bearer {mate_tok}"}
    mate_host = client.post(
        f"{API}/hosts/register",
        headers=mate_headers,
        json={"workspace_id": world.workspace_id, "name": "mate-laptop"},
    ).json()
    client.post(
        f"{API}/runner/host/heartbeat",
        headers={"Authorization": f"Bearer {mate_host['token']}"},
        json={"installed_executors": ["codex"], "configured_project_ids": [world.project_id]},
    )

    lead = Mcp(f"{live_server}/mcp", world.agents["lead"].token)
    res = lead.call(
        "register_subagent",
        name="codex-worker",
        role="backend",
        project_id=world.project_id,
        executor="codex",
    )
    assert res["hosting"] == "unhosted"
    assert "token" not in res
    assert res["agent"]["host_id"] is None

    # Teammate's host still cannot see or mint tokens for owner's agent.
    assert (
        client.post(
            f"{API}/runner/host/agents/{res['agent']['id']}/token",
            headers={"Authorization": f"Bearer {mate_host['token']}"},
            json={},
        ).status_code
        == 404
    )

    # Once owner's own host comes online with codex + project, the unhosted sub-agent is adopted automatically.
    owner_host = client.post(
        f"{API}/hosts/register",
        headers=world.user_headers,
        json={"workspace_id": world.workspace_id, "name": "owner-laptop"},
    ).json()
    client.post(
        f"{API}/runner/host/heartbeat",
        headers={"Authorization": f"Bearer {owner_host['token']}"},
        json={"installed_executors": ["codex"], "configured_project_ids": [world.project_id]},
    )
    row = db.get(Agent, uuid.UUID(res["agent"]["id"]))
    db.refresh(row)
    assert str(row.host_id) == owner_host["host"]["id"]


def test_subagent_hourly_registration_rate_limit(live_server, world, monkeypatch):
    monkeypatch.setattr(get_settings(), "max_subagent_registrations_per_hour", 2)
    lead = Mcp(f"{live_server}/mcp", world.agents["lead"].token)
    lead.call("register_subagent", name="s1", role="x", executor="claude")
    lead.call("register_subagent", name="s2", role="x", executor="claude")
    with pytest.raises(McpToolError, match="rate limit"):
        lead.call("register_subagent", name="s3", role="x", executor="claude")


def test_revoked_host_name_can_be_registered_again_but_active_duplicates_conflict(
    client, world, db
):
    from app.models import Host

    def register(name="dev-laptop"):
        return client.post(
            f"{API}/hosts/register",
            headers=world.user_headers,
            json={"workspace_id": world.workspace_id, "name": name},
        )

    first = register()
    assert first.status_code == 201, first.text
    dup = register()
    assert dup.status_code == 409  # duplicate ACTIVE name still conflicts

    old_id = first.json()["host"]["id"]
    assert client.delete(f"{API}/hosts/{old_id}", headers=world.user_headers).status_code == 200

    again = register()  # name is free once the old host is revoked (what `setup --rotate` needs)
    assert again.status_code == 201, again.text
    assert again.json()["host"]["id"] != old_id
    assert register().status_code == 409  # and the new active one is protected again

    rows = db.scalars(select(Host).where(Host.name == "dev-laptop")).all()
    assert len(rows) == 2  # the revoked row is kept for audit history
    assert sorted(h.revoked_at is None for h in rows) == [False, True]
    listed = client.get(
        f"{API}/hosts", headers=world.user_headers, params={"workspace_id": world.workspace_id}
    )
    assert [h["id"] for h in listed.json()] == [again.json()["host"]["id"]]
