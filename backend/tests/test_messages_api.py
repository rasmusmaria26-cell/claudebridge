import base64
import uuid

from sqlalchemy import func, select

from app.models import AuditLog, Message
from tests.helpers import make_world

API = "/api/v1"


def send(client, sender, to, content="hello", **extra):
    return client.post(
        f"{API}/messages",
        headers=sender.headers,
        json={"recipient_agent_id": to.id, "content": content, **extra},
    )


def test_alpha_sends_beta_receives_and_acknowledges(client):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    r = send(
        client,
        a,
        b,
        {"text": "ship it"},
        subject="deploy",
        project_id=w.project_id,
        message_type="question",
        priority="high",
        correlation_id="c-1",
    )
    assert r.status_code == 201 and r.json()["delivery_status"] == "queued"

    inbox = client.get(f"{API}/messages/inbox", headers=b.headers).json()
    assert len(inbox["items"]) == 1
    m = inbox["items"][0]
    assert m["content"] == {"text": "ship it"} and m["sender_agent_id"] == a.id
    assert m["subject"] == "deploy" and m["priority"] == "high" and m["message_type"] == "question"
    assert m["trust"] == "untrusted_peer_message"
    assert m["delivery_status"] == "delivered" and m["delivered_at"]

    read = client.post(f"{API}/messages/{m['id']}/read", headers=b.headers).json()
    assert read["delivery_status"] == "read" and read["read_at"]
    assert client.get(f"{API}/messages/inbox", headers=b.headers).json()["items"] == []
    both = client.get(f"{API}/messages/inbox", headers=b.headers, params={"unread_only": False})
    assert len(both.json()["items"]) == 1


def test_offline_agent_receives_pending_messages_after_reconnect(client):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    for i in range(3):
        send(client, a, b, f"msg {i}")
    # Beta has never connected (offline); nothing was lost. It comes online and drains its queue.
    client.post(f"{API}/agents/heartbeat", headers=b.headers, json={"status": "online"})
    items = client.get(f"{API}/messages/inbox", headers=b.headers).json()["items"]
    assert [i["content"]["text"] for i in items] == ["msg 0", "msg 1", "msg 2"]  # in order


def test_idempotency_key_prevents_duplicates(client, db):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    first = send(client, a, b, "once", idempotency_key="k-1")
    again = send(client, a, b, "once", idempotency_key="k-1")
    assert first.status_code == 201 and again.status_code == 200
    assert again.json()["message_id"] == first.json()["message_id"]
    assert again.json()["deduplicated"] is True
    assert db.scalar(select(func.count()).select_from(Message)) == 1
    # The same key from a different sender is independent.
    assert send(client, b, a, "x", idempotency_key="k-1").status_code == 201


def test_pagination_with_cursor(client):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    for i in range(5):
        send(client, a, b, f"m{i}")
    seen, cursor = [], None
    while True:
        params = {"limit": 2, **({"cursor": cursor} if cursor else {})}
        page = client.get(f"{API}/messages/inbox", headers=b.headers, params=params).json()
        seen += [m["content"]["text"] for m in page["items"]]
        cursor = page["next_cursor"]
        if not cursor:
            break
    assert seen == [f"m{i}" for i in range(5)]
    bad = client.get(f"{API}/messages/inbox", headers=b.headers, params={"cursor": "not-a-cursor"})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "invalid_cursor"
    forged = base64.urlsafe_b64encode(b'["nope", "nope"]').decode()
    assert (
        client.get(
            f"{API}/messages/inbox", headers=b.headers, params={"cursor": forged}
        ).status_code
        == 400
    )


def test_get_message_only_for_participants(client):
    w = make_world(client, agents=("alpha", "beta", "gamma"))
    a, b, g = (w.agents[n] for n in ("alpha", "beta", "gamma"))
    mid = send(client, a, b, "secret").json()["message_id"]
    assert client.get(f"{API}/messages/{mid}", headers=a.headers).status_code == 200
    assert client.get(f"{API}/messages/{mid}", headers=b.headers).status_code == 200
    assert client.get(f"{API}/messages/{mid}", headers=g.headers).status_code == 404
    assert client.post(f"{API}/messages/{mid}/read", headers=g.headers).status_code == 404
    # The sender may not mark the recipient's copy as read.
    assert client.post(f"{API}/messages/{mid}/read", headers=a.headers).status_code == 403
    assert client.get(f"{API}/messages/{uuid.uuid4()}", headers=a.headers).status_code == 404


def test_cross_workspace_messaging_rejected(client):
    w1, w2 = make_world(client), make_world(client)
    r = send(client, w1.agents["alpha"], w2.agents["alpha"])
    assert r.status_code == 404  # same as a nonexistent recipient
    assert (
        send(client, w1.agents["alpha"], type("X", (), {"id": str(uuid.uuid4())})()).status_code
        == 404
    )


def test_cannot_message_self_or_oversized(client):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    assert send(client, a, a).status_code == 400
    big = send(client, a, b, {"blob": "x" * 70_000})
    assert big.status_code == 400 and big.json()["error"]["code"] == "content_too_large"
    assert send(client, a, b, content=123).status_code == 422


def test_project_scoped_messaging_requires_membership_of_both(client):
    w = make_world(client, agents=("alpha", "beta"))
    outsider = w.add_agent("outsider", in_project=False)
    a, b = w.agents["alpha"], w.agents["beta"]
    assert send(client, a, b, project_id=w.project_id).status_code == 201
    assert send(client, a, outsider, project_id=w.project_id).status_code == 403
    assert send(client, outsider, b, project_id=w.project_id).status_code == 403
    assert send(client, a, outsider).status_code == 201  # no project: workspace-level is fine
    ghost = send(client, a, b, project_id=str(uuid.uuid4()))
    assert ghost.status_code == 404


def test_conversation_history_newest_first(client):
    w = make_world(client, agents=("alpha", "beta", "gamma"))
    a, b, g = (w.agents[n] for n in ("alpha", "beta", "gamma"))
    send(client, a, b, "1")
    send(client, b, a, "2")
    send(client, a, g, "other thread")
    send(client, a, b, "3")
    conv = client.get(f"{API}/conversations/{b.id}", headers=a.headers).json()
    assert [m["content"]["text"] for m in conv["items"]] == ["3", "2", "1"]
    p1 = client.get(f"{API}/conversations/{b.id}", headers=a.headers, params={"limit": 2}).json()
    p2 = client.get(
        f"{API}/conversations/{b.id}", headers=a.headers, params={"cursor": p1["next_cursor"]}
    ).json()
    assert [m["content"]["text"] for m in p1["items"] + p2["items"]] == ["3", "2", "1"]
    assert client.get(f"{API}/conversations/{uuid.uuid4()}", headers=a.headers).status_code == 404


def test_messages_do_not_leak_to_audit_log(client, db):
    w = make_world(client)
    send(client, w.agents["alpha"], w.agents["beta"], "top secret payload")
    entry = db.scalar(select(AuditLog).where(AuditLog.action == "message.sent"))
    assert entry is not None and "top secret" not in str(entry.meta)
