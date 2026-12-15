"""Tests for project-level Orchestrator Mode and sub-agent provisioning."""

import pytest

from tests.helpers import make_world

API = "/api/v1"


@pytest.fixture
def world(client):
    return make_world(client, agents=("lead",))


def test_create_project_with_orchestrator_and_provision_hosted_subagents(client, world):
    # Register and heartbeat a host belonging to the user.
    h_reg = client.post(
        f"{API}/hosts/register",
        headers=world.user_headers,
        json={"workspace_id": world.workspace_id, "name": "laptop-1"},
    ).json()
    h_headers = {"Authorization": f"Bearer {h_reg['token']}"}

    # Create a new project in Orchestrator mode with `lead` as commander.
    lead_id = world.agents["lead"].id
    proj = client.post(
        f"{API}/projects",
        headers=world.user_headers,
        json={
            "workspace_id": world.workspace_id,
            "name": "Multi-Executor Build",
            "description": "Orchestrated build",
            "orchestrator_agent_id": lead_id,
        },
    )
    assert proj.status_code == 201, proj.text
    proj_data = proj.json()
    assert proj_data["orchestrator_agent_id"] == lead_id
    pid = proj_data["id"]

    # Heartbeat host with codex + agy and this project configured.
    hb = client.post(
        f"{API}/runner/host/heartbeat",
        headers=h_headers,
        json={
            "installed_executors": ["codex", "agy"],
            "configured_project_ids": [pid],
            "runner_version": "0.10.0",
        },
    )
    assert hb.status_code == 200, hb.text

    # Provision 1 codex + 2 agy sub-agents for this project.
    prov = client.post(
        f"{API}/projects/{pid}/provision-agents",
        headers=world.user_headers,
        json={
            "orchestrator_agent_id": lead_id,
            "specs": [
                {"executor": "codex", "count": 1, "role": "backend"},
                {"executor": "agy", "count": 2, "role": "frontend"},
            ],
        },
    )
    assert prov.status_code == 200, prov.text
    pdata = prov.json()
    assert pdata["project"]["orchestrator_agent_id"] == lead_id
    assert len(pdata["provisioned"]) == 3
    for item in pdata["provisioned"]:
        assert item["hosting"] == "hosted"
        assert item["agent"]["commander_id"] == lead_id
        assert item["agent"]["host_id"] == h_reg["host"]["id"]
        assert "token" not in item

    # Confirm all 4 agents (lead + 3 sub-agents) belong to the project.
    members = client.get(f"{API}/projects/{pid}/agents", headers=world.user_headers).json()
    assert len(members) == 4

    # Sub-agent cannot be appointed orchestrator of another project.
    sub_id = pdata["provisioned"][0]["agent"]["id"]
    bad = client.post(
        f"{API}/projects/{pid}/provision-agents",
        headers=world.user_headers,
        json={"orchestrator_agent_id": sub_id, "specs": []},
    )
    assert bad.status_code == 409


def test_provision_unhosted_executor_when_missing_on_host(client, world):
    lead_id = world.agents["lead"].id
    prov = client.post(
        f"{API}/projects/{world.project_id}/provision-agents",
        headers=world.user_headers,
        json={
            "orchestrator_agent_id": lead_id,
            "specs": [{"executor": "codex", "count": 1, "role": "developer"}],
        },
    )
    assert prov.status_code == 200, prov.text
    item = prov.json()["provisioned"][0]
    assert item["hosting"] == "unhosted"
    assert item["agent"]["executor"] == "codex"
    assert item["agent"]["host_id"] is None
    assert "no registered host" in item["reason"].lower()
