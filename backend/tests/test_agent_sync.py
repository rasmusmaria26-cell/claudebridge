"""POST /agents/sync: the one-call endpoint behind the interactive Claude Code hook."""

from sqlalchemy import select

from app.models import Agent, AuditLog
from tests.helpers import make_world

API = "/api/v1"


def _send(client, sender, receiver, text):
    r = client.post(
        f"{API}/messages",
        headers=sender.headers,
        json={"recipient_agent_id": receiver.id, "content": text},
    )
    assert r.status_code == 201, r.text
    return r.json()["message_id"]


def _sync(client, agent, **body):
    r = client.post(f"{API}/agents/sync", headers=agent.headers, json=body)
    assert r.status_code == 200, r.text
    return r.json()


def test_sync_updates_presence_with_interactive_hook_health(client, db):
    w = make_world(client)
    a = w.agents["alpha"]
    out = _sync(client, a)
    assert out["status"] == "online" and out["heartbeat_at"]
    db.expire_all()
    agent = db.get(Agent, a.id)
    assert agent.runner_health == {"mode": "interactive_hook"}
    assert agent.last_seen_at is not None
    listing = {x["name"]: x for x in client.get(f"{API}/agents", headers=a.headers).json()}
    assert listing["alpha"]["status"] == "online"

    out = _sync(client, a, status="busy", runner_version="hook-0.1", health={"mode": "x"})
    assert out["status"] == "busy"
    db.expire_all()
    assert db.get(Agent, a.id).runner_version == "hook-0.1"


def test_new_messages_are_returned_once_but_stay_counted_as_unread(client, db):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    first = _send(client, a, b, "first")

    out = _sync(client, b)
    assert [m["id"] for m in out["new_messages"]] == [first]
    assert out["new_messages"][0]["trust"] == "untrusted_peer_message"
    assert out["new_messages"][0]["delivery_status"] == "delivered"
    assert out["unread_count"] == 1

    # Same message is not re-injected, but it is still unread.
    again = _sync(client, b)
    assert again["new_messages"] == [] and again["unread_count"] == 1

    second = _send(client, a, b, "second")
    out = _sync(client, b)
    assert [m["id"] for m in out["new_messages"]] == [second]
    assert out["unread_count"] == 2

    # all_unread re-lists everything still unread, oldest first.
    out = _sync(client, b, all_unread=True)
    assert [m["id"] for m in out["new_messages"]] == [first, second]

    # Reading one drops it from the count.
    client.post(f"{API}/messages/{first}/read", headers=b.headers)
    assert _sync(client, b)["unread_count"] == 1


def test_delivery_is_audited_like_the_inbox(client, db):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    _send(client, a, b, "audit me")
    _sync(client, b)
    rows = [x for x in db.scalars(select(AuditLog)) if x.action == "message.delivered"]
    assert len(rows) == 1
    assert rows[0].meta["count"] == 1 and rows[0].meta["via"] == "sync"
    assert "audit me" not in str(rows[0].meta)
    _sync(client, b)  # nothing queued any more -> no new audit row
    assert len([x for x in db.scalars(select(AuditLog)) if x.action == "message.delivered"]) == 1


def test_sync_only_sees_this_agents_messages(client):
    w = make_world(client, agents=("alpha", "beta", "gamma"))
    a, b, g = w.agents["alpha"], w.agents["beta"], w.agents["gamma"]
    _send(client, a, b, "for beta only")
    out = _sync(client, g)
    assert out["new_messages"] == [] and out["unread_count"] == 0
    assert "for beta only" not in str(out)


def test_returns_only_this_agents_open_tasks(client):
    w = make_world(client, agents=("alpha", "beta", "gamma"))
    a, b, g = w.agents["alpha"], w.agents["beta"], w.agents["gamma"]

    def mk(title, assignee):
        r = client.post(
            f"{API}/tasks",
            headers=a.headers,
            json={
                "project_id": w.project_id,
                "title": title,
                "assigned_agent_id": assignee.id,
                "priority": "high",
            },
        )
        assert r.status_code in (200, 201), r.text
        return r.json()

    assigned = mk("assigned to beta", b)
    accepted = mk("accepted by beta", b)
    done = mk("cancelled", b)
    other = mk("for gamma", g)
    assert client.post(f"{API}/tasks/{accepted['id']}/accept", headers=b.headers).status_code == 200
    r = client.patch(
        f"{API}/tasks/{done['id']}/status", headers=a.headers, json={"status": "cancelled"}
    )
    assert r.status_code == 200, r.text

    out = _sync(client, b)
    by_id = {t["id"]: t for t in out["tasks"]}
    assert set(by_id) == {assigned["id"], accepted["id"]}
    assert by_id[assigned["id"]]["status"] == "assigned"
    assert by_id[accepted["id"]]["status"] == "accepted"
    brief = by_id[assigned["id"]]
    assert brief["priority"] == "high" and brief["project_id"] == w.project_id
    assert brief["trust"] == "authorized_task_instruction"
    assert set(brief) == {"id", "title", "status", "priority", "project_id", "trust"}
    assert other["id"] not in by_id


def test_rejected_task_comes_back_as_assigned_rework(client):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    t = client.post(
        f"{API}/tasks",
        headers=a.headers,
        json={"project_id": w.project_id, "title": "redo", "assigned_agent_id": b.id},
    ).json()
    assert client.post(f"{API}/tasks/{t['id']}/accept", headers=b.headers).status_code == 200
    r = client.post(f"{API}/tasks/{t['id']}/submit", headers=b.headers, json={"summary": "done"})
    assert r.status_code == 200, r.text
    assert _sync(client, b)["tasks"] == []  # submitted: waiting on the reviewer, not on beta
    r = client.post(
        f"{API}/tasks/{t['id']}/review",
        headers=a.headers,
        json={"action": "reject", "reason": "needs rework"},
    )
    assert r.status_code == 200, r.text
    again = _sync(client, b)["tasks"]
    assert [x["id"] for x in again] == [t["id"]] and again[0]["status"] == "assigned"


def test_presence_only_mode_does_not_deliver_or_count(client, db):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    mid = _send(client, a, b, "keep me queued")
    out = _sync(client, b, include_pending=False)
    assert out["unread_count"] is None and out["new_messages"] == [] and out["tasks"] == []
    assert out["status"] == "online"
    # Still queued, so a normal sync delivers it.
    assert [m["id"] for m in _sync(client, b)["new_messages"]] == [mid]


def test_limit_caps_new_messages(client):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    ids = [_send(client, a, b, f"m{i}") for i in range(3)]
    out = _sync(client, b, limit=2)
    assert [m["id"] for m in out["new_messages"]] == ids[:2]
    assert out["unread_count"] == 3
    assert [m["id"] for m in _sync(client, b, limit=2)["new_messages"]] == ids[2:]


def test_user_tokens_and_bad_input_are_rejected(client):
    w = make_world(client)
    assert client.post(f"{API}/agents/sync", headers=w.user_headers, json={}).status_code == 403
    assert client.post(f"{API}/agents/sync", json={}).status_code == 401
    a = w.agents["alpha"]
    for body in ({"status": "bogus"}, {"limit": 0}, {"limit": 999}):
        assert client.post(f"{API}/agents/sync", headers=a.headers, json=body).status_code == 422
