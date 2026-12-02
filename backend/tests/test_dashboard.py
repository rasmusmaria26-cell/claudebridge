import json
import time

import pytest
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

from tests.helpers import make_world

API = "/api/v1"


@pytest.fixture
def w(client):
    return make_world(client, agents=("alpha", "beta"))


def user_token(client, w):
    # make_world logs in with the shared password; reuse the bearer from its headers
    return w.user_headers["Authorization"].split(" ", 1)[1]


# ---- REST ----------------------------------------------------------------------------------


def test_overview_counts(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    client.post(f"{API}/agents/heartbeat", headers=a.headers, json={"status": "busy"})
    t = client.post(
        f"{API}/tasks",
        headers=a.headers,
        json={"project_id": w.project_id, "title": "x", "assigned_agent_id": b.id},
    ).json()
    client.post(f"{API}/tasks/{t['id']}/accept", headers=b.headers)
    client.patch(f"{API}/tasks/{t['id']}/status", headers=b.headers, json={"status": "running"})
    client.post(
        f"{API}/approvals", headers=a.headers, json={"action_type": "x", "action_details": {}}
    )
    client.post(
        f"{API}/messages", headers=a.headers, json={"recipient_agent_id": b.id, "content": "hi"}
    )
    o = client.get(
        f"{API}/overview", headers=w.user_headers, params={"workspace_id": w.workspace_id}
    ).json()
    assert o["agents"] == {"total": 2, "online": 0, "busy": 1, "idle": 0, "error": 0, "offline": 1}
    assert o["active_projects"] == 1 and o["running_tasks"] == 1
    assert o["tasks_by_status"] == {"running": 1}
    assert (
        o["pending_approvals"] == 1 and o["messages_last_24h"] >= 1 and o["running_workflows"] == 0
    )


def test_dashboard_endpoints_are_human_only_and_workspace_scoped(client, w):
    stranger = make_world(client, agents=("zed",))
    for path in ("/overview", "/activity", "/messages"):
        assert client.get(f"{API}{path}", headers=w.agents["alpha"].headers).status_code == 403
        r = client.get(
            f"{API}{path}", headers=stranger.user_headers, params={"workspace_id": w.workspace_id}
        )
        assert r.status_code == 404
        assert (
            client.get(f"{API}{path}", headers=w.user_headers).status_code == 403
        )  # needs workspace_id
        assert client.get(f"{API}{path}").status_code == 401


def test_activity_feed_pagination_and_filters(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    for i in range(3):
        client.post(
            f"{API}/tasks", headers=a.headers, json={"project_id": w.project_id, "title": f"t{i}"}
        )
    client.post(
        f"{API}/messages", headers=a.headers, json={"recipient_agent_id": b.id, "content": "x"}
    )
    params = {"workspace_id": w.workspace_id}
    page = client.get(
        f"{API}/activity", headers=w.user_headers, params={**params, "limit": 2}
    ).json()
    assert len(page["items"]) == 2 and page["next_cursor"]
    seen = list(page["items"])
    while page["next_cursor"]:
        page = client.get(
            f"{API}/activity",
            headers=w.user_headers,
            params={**params, "limit": 2, "cursor": page["next_cursor"]},
        ).json()
        seen += page["items"]
    ids = [x["id"] for x in seen]
    assert len(ids) == len(set(ids)) and {"task.created", "message.sent", "project.created"} <= {
        x["action"] for x in seen
    }
    created = [x["created_at"] for x in seen]
    assert created == sorted(created, reverse=True)
    only_tasks = client.get(
        f"{API}/activity", headers=w.user_headers, params={**params, "resource_type": "task"}
    ).json()["items"]
    assert only_tasks and {x["resource_type"] for x in only_tasks} == {"task"}
    prefix = client.get(
        f"{API}/activity", headers=w.user_headers, params={**params, "action_prefix": "message."}
    ).json()["items"]
    assert {x["action"] for x in prefix} == {"message.sent"}
    assert (
        client.get(
            f"{API}/activity", headers=w.user_headers, params={**params, "cursor": "nope"}
        ).status_code
        == 400
    )
    # message content never leaks into the activity feed
    client.post(
        f"{API}/messages",
        headers=a.headers,
        json={"recipient_agent_id": b.id, "content": "zzq-private-body"},
    )
    dump = json.dumps(client.get(f"{API}/activity", headers=w.user_headers, params=params).json())
    assert "zzq-private-body" not in dump


def test_workspace_message_list_for_humans(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    g = w.add_agent("gamma")
    client.post(
        f"{API}/messages", headers=a.headers, json={"recipient_agent_id": b.id, "content": "1"}
    )
    client.post(
        f"{API}/messages", headers=b.headers, json={"recipient_agent_id": a.id, "content": "2"}
    )
    client.post(
        f"{API}/messages",
        headers=a.headers,
        json={"recipient_agent_id": g.id, "content": "3", "project_id": w.project_id},
    )
    p = {"workspace_id": w.workspace_id}
    allm = client.get(f"{API}/messages", headers=w.user_headers, params=p).json()["items"]
    assert [m["content"]["text"] for m in allm] == ["3", "2", "1"]
    pair = client.get(
        f"{API}/messages", headers=w.user_headers, params={**p, "agent_id": b.id}
    ).json()
    assert {m["content"]["text"] for m in pair["items"]} == {"1", "2"}
    proj = client.get(
        f"{API}/messages", headers=w.user_headers, params={**p, "project_id": w.project_id}
    )
    assert [m["content"]["text"] for m in proj.json()["items"]] == ["3"]
    page = client.get(f"{API}/messages", headers=w.user_headers, params={**p, "limit": 2}).json()
    rest = client.get(
        f"{API}/messages", headers=w.user_headers, params={**p, "cursor": page["next_cursor"]}
    ).json()
    assert [m["content"]["text"] for m in page["items"] + rest["items"]] == ["3", "2", "1"]
    # monitoring does not mark anything as read
    assert allm[-1]["delivery_status"] == "queued"


def test_project_members_expose_permissions(client, w):
    g = w.add_agent("gamma", in_project=False)
    client.post(
        f"{API}/projects/{w.project_id}/agents",
        headers=w.user_headers,
        json={"agent_id": g.id, "permissions": {"can_review": True}},
    )
    rows = client.get(f"{API}/projects/{w.project_id}/members", headers=w.user_headers).json()
    perms = {r["agent"]["name"]: r["permissions"] for r in rows}
    assert perms == {"alpha": {}, "beta": {}, "gamma": {"can_review": True}}
    assert (
        client.get(
            f"{API}/projects/{w.project_id}/members", headers=w.agents["alpha"].headers
        ).status_code
        == 200
    )
    stranger = make_world(client, agents=("zed",))
    assert (
        client.get(
            f"{API}/projects/{w.project_id}/members", headers=stranger.user_headers
        ).status_code
        == 404
    )


def test_agents_report_their_current_task(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    listing = lambda: {  # noqa: E731
        x["name"]: x
        for x in client.get(  # noqa: E731
            f"{API}/agents", headers=w.user_headers, params={"workspace_id": w.workspace_id}
        ).json()
    }
    assert listing()["beta"]["current_task"] is None
    t = client.post(
        f"{API}/tasks",
        headers=a.headers,
        json={"project_id": w.project_id, "title": "Build auth", "assigned_agent_id": b.id},
    ).json()
    assert listing()["beta"]["current_task"] is None  # merely assigned
    client.post(f"{API}/tasks/{t['id']}/accept", headers=b.headers)
    assert listing()["beta"]["current_task"]["status"] == "accepted"
    client.patch(f"{API}/tasks/{t['id']}/status", headers=b.headers, json={"status": "running"})
    cur = listing()["beta"]["current_task"]
    assert cur == {"id": t["id"], "title": "Build auth", "status": "running"}
    assert listing()["alpha"]["current_task"] is None
    one = client.get(f"{API}/agents/{b.id}", headers=w.user_headers).json()
    assert one["current_task"]["id"] == t["id"]


# ---- WebSocket ------------------------------------------------------------------------------


def ws_url(live_server):
    return live_server.replace("http://", "ws://") + "/api/v1/ws"


def open_ws(live_server, token, workspace_id):
    sock = connect(ws_url(live_server))
    sock.send(json.dumps({"type": "auth", "token": token, "workspace_id": workspace_id}))
    return sock


def recv_json(sock, timeout=5):
    return json.loads(sock.recv(timeout=timeout))


def wait_for_event(sock, predicate, timeout=8):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        msg = recv_json(sock, timeout=max(0.1, deadline - time.monotonic()))
        if msg["type"] == "event" and predicate(msg["event"]):
            return msg["event"]
    raise AssertionError("expected event not received")


def collect_kinds(sock, kinds, timeout=8):
    """Reads events until every wanted kind has been seen (order is not guaranteed)."""
    found = {}
    deadline = time.monotonic() + timeout
    while set(kinds) - set(found):
        if time.monotonic() > deadline:
            raise AssertionError(f"missing events: {set(kinds) - set(found)}")
        msg = recv_json(sock, timeout=max(0.1, deadline - time.monotonic()))
        if msg["type"] == "event" and msg["event"]["kind"] in kinds:
            found[msg["event"]["kind"]] = msg["event"]
    return found


def test_websocket_streams_workspace_events(live_server, client, w):
    a = w.agents["alpha"]
    sock = open_ws(live_server, user_token(client, w), w.workspace_id)
    try:
        assert recv_json(sock) == {"type": "ready", "workspace_id": w.workspace_id}
        client.post(f"{API}/agents/heartbeat", headers=a.headers, json={"status": "idle"})
        hb = wait_for_event(sock, lambda e: e["kind"] == "agent.heartbeat")
        assert hb["resource_id"] == a.id and hb["workspace_id"] == w.workspace_id
        client.post(
            f"{API}/tasks", headers=a.headers, json={"project_id": w.project_id, "title": "live"}
        )
        seen = collect_kinds(sock, {"task.created", "task.event"})
        assert seen["task.created"]["resource_type"] == "task"
        client.post(
            f"{API}/messages",
            headers=a.headers,
            json={"recipient_agent_id": w.agents["beta"].id, "content": "secret body"},
        )
        msg = wait_for_event(sock, lambda e: e["kind"] == "message.sent")
        assert "secret body" not in json.dumps(msg)  # ids only, never content
    finally:
        sock.close()


def test_websocket_is_workspace_isolated(live_server, client, w):
    other = make_world(client, agents=("zed",))
    mine = open_ws(live_server, user_token(client, w), w.workspace_id)
    theirs = open_ws(live_server, user_token(client, other), other.workspace_id)
    try:
        recv_json(mine)
        recv_json(theirs)
        client.post(f"{API}/agents/heartbeat", headers=other.agents["zed"].headers, json={})
        wait_for_event(theirs, lambda e: e["kind"] == "agent.heartbeat")
        with pytest.raises(TimeoutError):  # nothing from the other workspace ever arrives
            for _ in range(3):
                m = recv_json(mine, timeout=1.0)
                assert m["type"] != "event", m
    finally:
        mine.close()
        theirs.close()


@pytest.mark.parametrize("variant", ["garbage_token", "other_workspace", "not_json", "agent_token"])
def test_websocket_rejects_bad_auth(live_server, client, w, variant):
    other = make_world(client, agents=())
    sock = connect(ws_url(live_server))
    try:
        if variant == "not_json":
            sock.send("hello")
            expected = 4401
        else:
            token = {
                "garbage_token": "nope",
                "other_workspace": user_token(client, other),
                "agent_token": w.agents["alpha"].token,
            }[variant]
            sock.send(json.dumps({"type": "auth", "token": token, "workspace_id": w.workspace_id}))
            expected = 4403
        with pytest.raises(ConnectionClosed) as exc:
            sock.recv(timeout=5)
        assert exc.value.rcvd.code == expected
    finally:
        sock.close()


def test_websocket_reconnect_resumes_streaming(live_server, client, w):
    a = w.agents["alpha"]
    first = open_ws(live_server, user_token(client, w), w.workspace_id)
    recv_json(first)
    first.close()
    second = open_ws(live_server, user_token(client, w), w.workspace_id)
    try:
        recv_json(second)
        client.post(f"{API}/agents/heartbeat", headers=a.headers, json={})
        wait_for_event(second, lambda e: e["kind"] == "agent.heartbeat")
        second.send("ping")
        assert wait_pong(second)
    finally:
        second.close()


def wait_pong(sock):
    for _ in range(10):
        if recv_json(sock)["type"] == "pong":
            return True
    return False


def test_events_only_fire_after_commit(live_server, client, w, db):
    """pg_notify is transactional: a rolled-back change must not produce an event."""
    from sqlalchemy import text

    from app.core import event_dispatcher

    sock = open_ws(live_server, user_token(client, w), w.workspace_id)
    try:
        recv_json(sock)
        event_dispatcher.notify(db, __import__("uuid").UUID(w.workspace_id), "ghost.event")
        db.rollback()
        db.execute(text("SELECT 1"))
        with pytest.raises(TimeoutError):
            recv_json(sock, timeout=1.5)
        event_dispatcher.notify(db, __import__("uuid").UUID(w.workspace_id), "real.event")
        db.commit()
        assert wait_for_event(sock, lambda e: e["kind"] == "real.event")
    finally:
        sock.close()


def test_delivery_and_read_changes_are_streamed(live_server, client, w):
    """Inbox fetches and acknowledgements aren't audited, but the dashboard still needs to see them."""
    a, b = w.agents["alpha"], w.agents["beta"]
    mid = client.post(
        f"{API}/messages", headers=a.headers, json={"recipient_agent_id": b.id, "content": "hi"}
    ).json()["message_id"]
    sock = open_ws(live_server, user_token(client, w), w.workspace_id)
    try:
        recv_json(sock)
        client.get(f"{API}/messages/inbox", headers=b.headers)
        wait_for_event(sock, lambda e: e["kind"] == "message.delivered")
        client.post(f"{API}/messages/{mid}/read", headers=b.headers)
        wait_for_event(sock, lambda e: e["kind"] == "message.read")
    finally:
        sock.close()
