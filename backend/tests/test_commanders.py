"""Units: an agent may name the agent that commands it. Two levels deep, same workspace only."""

from sqlalchemy import select

from app.models import Agent, AuditLog
from tests.helpers import make_world


def put(world, agent_id, commander_id, headers=None):
    return world.client.put(
        f"/api/v1/agents/{agent_id}/commander",
        headers=headers or world.user_headers,
        json={"commander_id": commander_id},
    )


def get(world, agent_id):
    return world.client.get(f"/api/v1/agents/{agent_id}", headers=world.user_headers).json()


def test_register_with_a_commander_and_read_it_back(client):
    w = make_world(client, agents=("lead",))
    r = client.post(
        "/api/v1/agents/register",
        headers=w.user_headers,
        json={
            "workspace_id": w.workspace_id,
            "name": "painter",
            "commander_id": w.agents["lead"].id,
        },
    )
    assert r.status_code == 201, r.text
    assert r.json()["agent"]["commander_id"] == w.agents["lead"].id
    assert get(w, w.agents["lead"].id)["commander_id"] is None
    listed = {
        a["name"]: a["commander_id"]
        for a in client.get(
            f"/api/v1/agents?workspace_id={w.workspace_id}", headers=w.user_headers
        ).json()
    }
    assert listed == {"lead": None, "painter": w.agents["lead"].id}


def test_move_an_agent_between_units_and_back_out(client, db):
    w = make_world(client, agents=("lead", "other", "sub"))
    lead, other, sub = (w.agents[n].id for n in ("lead", "other", "sub"))
    assert put(w, sub, lead).json()["commander_id"] == lead
    assert put(w, sub, other).json()["commander_id"] == other  # move
    assert put(w, sub, None).json()["commander_id"] is None  # becomes its own commander again
    actions = [a.action for a in db.scalars(select(AuditLog).order_by(AuditLog.created_at))]
    assert actions.count("agent.commander_changed") == 3


def test_an_agent_cannot_command_itself(client):
    w = make_world(client, agents=("solo",))
    r = put(w, w.agents["solo"].id, w.agents["solo"].id)
    assert r.status_code == 409


def test_units_are_two_levels_deep(client):
    w = make_world(client, agents=("lead", "mid", "leaf"))
    lead, mid, leaf = (w.agents[n].id for n in ("lead", "mid", "leaf"))
    assert put(w, mid, lead).status_code == 200
    # mid is commanded, so it cannot lead a unit of its own
    assert put(w, leaf, mid).status_code == 409
    # lead commands mid, so it cannot be moved under another agent
    assert put(w, lead, leaf).status_code == 409
    # once mid leaves, lead is free to join someone else's unit
    assert put(w, mid, None).status_code == 200
    assert put(w, lead, leaf).status_code == 200


def test_commander_must_be_in_the_same_workspace(client):
    mine, theirs = make_world(client, agents=("m",)), make_world(client, agents=("t",))
    r = put(mine, mine.agents["m"].id, theirs.agents["t"].id)
    assert r.status_code == 404
    r = client.post(
        "/api/v1/agents/register",
        headers=mine.user_headers,
        json={
            "workspace_id": mine.workspace_id,
            "name": "x",
            "commander_id": theirs.agents["t"].id,
        },
    )
    assert r.status_code == 404


def test_only_a_manager_may_change_a_commander_and_agents_cannot(client):
    w = make_world(client, agents=("lead", "sub"))
    stranger = make_world(client, agents=())
    assert (
        put(w, w.agents["sub"].id, w.agents["lead"].id, headers=stranger.user_headers).status_code
        == 404
    )
    # an agent token is not a user: it cannot reassign itself
    assert put(
        w, w.agents["sub"].id, w.agents["lead"].id, headers=w.agents["sub"].headers
    ).status_code in (401, 403)
    assert get(w, w.agents["sub"].id)["commander_id"] is None


def test_deleting_a_commander_frees_its_agents(client, db):
    w = make_world(client, agents=("lead", "sub"))
    put(w, w.agents["sub"].id, w.agents["lead"].id)
    r = client.delete(f"/api/v1/agents/{w.agents['lead'].id}", headers=w.user_headers)
    assert r.status_code == 204
    sub = db.scalar(select(Agent).where(Agent.name == "sub"))
    db.refresh(sub)
    assert sub.commander_id is None
