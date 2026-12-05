"""A unit's commander registers sub-agents over real MCP; every guard is checked."""

import uuid

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.models import Agent, AuditLog, ProjectAgent
from app.models.enums import ActorType
from tests.helpers import Mcp, McpToolError, make_world


@pytest.fixture
def world(client):
    return make_world(client, agents=("lead", "worker"))


def mcp(live_server, agent):
    return Mcp(f"{live_server}/mcp", agent.token)


@pytest.fixture
def unit(client, world):
    """lead commands worker, so worker is a sub-agent."""
    r = client.put(
        f"/api/v1/agents/{world.agents['worker'].id}/commander",
        headers=world.user_headers,
        json={"commander_id": world.agents["lead"].id},
    )
    assert r.status_code == 200, r.text
    return world


def test_tool_is_listed(live_server, world):
    assert "register_subagent" in mcp(live_server, world.agents["lead"]).tools()


def test_commander_registers_a_subagent_that_can_connect_and_join_the_project(
    live_server, world, unit, db
):
    lead = world.agents["lead"]
    res = mcp(live_server, lead).call(
        "register_subagent",
        name="painter",
        role="frontend",
        project_id=world.project_id,
        description="Builds the screens",
        capabilities={"react": True},
    )
    assert res["token"].startswith("cbat_")
    assert res["agent"]["commander_id"] == lead.id and res["agent"]["role"] == "frontend"
    new_id = uuid.UUID(res["agent"]["id"])
    row = db.scalar(select(Agent).where(Agent.id == new_id))
    assert str(row.owner_id) == str(
        db.scalar(select(Agent.owner_id).where(Agent.id == uuid.UUID(lead.id)))
    )
    assert db.get(ProjectAgent, (uuid.UUID(world.project_id), new_id)) is not None
    # the new credential works on its own
    names = {a["name"] for a in Mcp(f"{live_server}/mcp", res["token"]).call("list_agents")}
    assert {"lead", "worker", "painter"} <= names


def test_registration_is_audited_as_the_commander_and_the_token_is_not_logged(
    live_server, world, unit, db
):
    res = mcp(live_server, world.agents["lead"]).call(
        "register_subagent", name="scout", role="research"
    )
    log = db.scalar(
        select(AuditLog).where(
            AuditLog.action == "agent.registered", AuditLog.actor_type == ActorType.AGENT
        )
    )
    assert str(log.actor_id) == world.agents["lead"].id
    assert (
        log.meta["name"] == "scout"
        and log.meta["registered_by_commander"] == world.agents["lead"].id
    )
    assert res["token"] not in " ".join(str(a.meta) for a in db.scalars(select(AuditLog)))


def test_a_subagent_cannot_register_further_agents(live_server, world, unit):
    with pytest.raises(McpToolError, match="Only a unit's commander"):
        mcp(live_server, world.agents["worker"]).call(
            "register_subagent", name="grandchild", role="x"
        )


def test_only_projects_the_commander_belongs_to(live_server, client, world):
    other = make_world(client, agents=())  # a project in another workspace
    with pytest.raises(McpToolError):
        mcp(live_server, world.agents["lead"]).call(
            "register_subagent", name="intruder", role="x", project_id=other.project_id
        )
    # a project of the same workspace that the commander has not joined
    r = client.post(
        "/api/v1/projects",
        headers=world.user_headers,
        json={"workspace_id": world.workspace_id, "name": "secret"},
    )
    with pytest.raises(McpToolError, match="not a member"):
        mcp(live_server, world.agents["lead"]).call(
            "register_subagent", name="intruder2", role="x", project_id=r.json()["id"]
        )


def test_duplicate_name_is_refused(live_server, world):
    with pytest.raises(McpToolError, match="already exists"):
        mcp(live_server, world.agents["lead"]).call("register_subagent", name="worker", role="x")


def test_cap_per_commander(live_server, world, monkeypatch):
    monkeypatch.setattr(get_settings(), "max_subagents_per_commander", 1)
    lead = mcp(live_server, world.agents["lead"])
    lead.call("register_subagent", name="one", role="x")
    with pytest.raises(McpToolError, match="at most 1"):
        lead.call("register_subagent", name="two", role="x")


def test_can_be_switched_off(live_server, world, monkeypatch):
    monkeypatch.setattr(get_settings(), "agent_self_registration_enabled", False)
    with pytest.raises(McpToolError, match="does not let agents register"):
        mcp(live_server, world.agents["lead"]).call("register_subagent", name="nope", role="x")
