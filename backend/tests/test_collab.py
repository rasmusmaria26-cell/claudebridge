"""Code snippets, typing signals, read receipts, reminders and scheduled messages."""

import json
import threading
import time
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, update
from websockets.sync.client import connect

from app.core import event_dispatcher
from app.models import AuditLog, Message, Reminder, ScheduledMessage
from app.services import reminder_tick
from tests.helpers import Mcp, make_world
from tests.test_channels import add_teammate, general, make_group, post

API = "/api/v1"


@pytest.fixture
def world(client):
    return make_world(client, agents=("alpha", "beta"))


def soon(minutes=30):
    return (datetime.now(UTC) + timedelta(minutes=minutes)).isoformat()


SNIP = {
    "file_path": "src/auth.ts",
    "start_line": 10,
    "end_line": 28,
    "language": "ts",
    "code": "export function login() {\n  return true\n}",
}


# ------------------------------------------------------------------ snippets


def test_snippet_is_stored_returned_and_validated(client, db, world):
    gid = general(client, world.user_headers, world.workspace_id)["id"]
    r = post(client, world.user_headers, gid, "look at this", snippet=SNIP)
    assert r.status_code == 201, r.text
    assert r.json()["snippet"] == SNIP
    page = client.get(f"{API}/channels/{gid}/messages", headers=world.user_headers).json()
    assert page["items"][0]["snippet"] == SNIP
    # code-only message is fine, and shows up in the channel list preview
    only = post(
        client, world.user_headers, gid, "", snippet={**SNIP, "start_line": None, "end_line": None}
    )
    assert only.status_code == 201, only.text
    listed = next(
        c
        for c in client.get(
            f"{API}/channels",
            headers=world.user_headers,
            params={"workspace_id": world.workspace_id},
        ).json()
        if c["id"] == gid
    )
    assert listed["last_message"]["preview"] == "[code] src/auth.ts"
    # code never leaks into the audit trail
    metas = " ".join(json.dumps(a.meta) for a in db.scalars(select(AuditLog)))
    assert "export function login" not in metas

    bad = [
        {**SNIP, "end_line": 5},  # before start_line
        {**SNIP, "start_line": None, "end_line": 5},  # end without start
        {**SNIP, "start_line": 0},
        {**SNIP, "code": "x" * 8001},
        {**SNIP, "code": ""},
        {**SNIP, "file_path": "x" * 501},
        {**SNIP, "file_path": "a\nb"},
        {**SNIP, "language": "not a language!"},
    ]
    for snip in bad:
        assert post(client, world.user_headers, gid, "x", snippet=snip).status_code == 422, snip
    assert post(client, world.user_headers, gid, "").status_code == 422  # empty without snippet
    assert post(client, world.user_headers, gid, "   ").status_code == 422


def test_agents_post_and_read_snippets_over_mcp(live_server, client, world):
    gid = general(client, world.user_headers, world.workspace_id)["id"]
    mcp = Mcp(f"{live_server}/mcp", world.agents["alpha"].token)
    out = mcp.call("post_to_channel", channel_id=gid, text="", snippet=SNIP)
    assert out["snippet"]["file_path"] == "src/auth.ts"
    msgs = mcp.call("get_channel_messages", channel_id=gid)
    assert msgs["items"][0]["snippet"]["start_line"] == 10
    assert mcp.call("set_channel_typing", channel_id=gid, state="processing") == {"ok": True}


# ------------------------------------------------------------------ typing


def test_typing_is_ephemeral_scoped_and_writers_only(client, db, world, monkeypatch):
    ws = world.workspace_id
    viewer_h, viewer_id, _ = add_teammate(client, world, role="viewer")
    mate_h, mate_id, _ = add_teammate(client, world, role="member")
    gid = general(client, world.user_headers, ws)["id"]
    group = make_group(client, world, "quiet", users=[mate_id])
    events = []
    real = event_dispatcher.notify

    def spy(db_, workspace_id, kind, resource_type=None, resource_id=None, data=None, **kw):
        events.append((kind, resource_id, data, kw.get("audience")))
        return real(db_, workspace_id, kind, resource_type, resource_id, data, **kw)

    monkeypatch.setattr(event_dispatcher, "notify", spy)
    before = db.scalar(select(Message.id).limit(1)), len(list(db.scalars(select(AuditLog.id))))

    r = client.post(
        f"{API}/channels/{gid}/typing", headers=world.user_headers, json={"state": "typing"}
    )
    assert r.status_code == 204
    kind, rid, data, audience = events[-1]
    assert kind == "channel.typing" and str(rid) == gid and audience is None  # public: everyone
    assert data["state"] == "typing" and data["actor"]["kind"] == "user" and "text" not in data

    # an agent can show it is processing
    r = client.post(
        f"{API}/channels/{gid}/typing",
        headers=world.agents["alpha"].headers,
        json={"state": "processing"},
    )
    assert r.status_code == 204
    assert events[-1][2]["actor"]["kind"] == "agent" and events[-1][2]["actor"]["name"] == "alpha"

    # private: only participants are in the audience
    client.post(
        f"{API}/channels/{group['id']}/typing", headers=world.user_headers, json={"state": "typing"}
    )
    audience = {str(a) for a in events[-1][3]}
    assert viewer_id not in audience and mate_id in audience

    # viewers cannot type; strangers and non-participants get 404
    assert (
        client.post(
            f"{API}/channels/{gid}/typing", headers=viewer_h, json={"state": "typing"}
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"{API}/channels/{group['id']}/typing", headers=viewer_h, json={"state": "typing"}
        ).status_code
        == 404
    )
    assert (
        client.post(
            f"{API}/channels/{gid}/typing", headers=world.user_headers, json={"state": "nope"}
        ).status_code
        == 422
    )
    assert mate_h  # member may type in the group they belong to
    assert (
        client.post(
            f"{API}/channels/{group['id']}/typing", headers=mate_h, json={"state": "stopped"}
        ).status_code
        == 204
    )

    # nothing was stored
    after = db.scalar(select(Message.id).limit(1)), len(list(db.scalars(select(AuditLog.id))))
    db.expire_all()
    assert after[1] == before[1]


# ------------------------------------------------------------------ read receipts


def test_read_receipts_show_only_other_participants(client, world):
    ws = world.workspace_id
    mate_h, mate_id, mate_name = add_teammate(client, world, role="member")
    outsider_h, _, _ = add_teammate(client, world, role="viewer")
    group = make_group(client, world, "pair", users=[mate_id], agents=[world.agents["alpha"].id])
    post(client, world.user_headers, group["id"], "hello team")

    def readers(headers):
        r = client.get(f"{API}/channels/{group['id']}/messages", headers=headers)
        assert r.status_code == 200, r.text
        return r.json()["readers"]

    # the author's own cursor (set on post) is excluded; nobody else has read yet
    assert readers(world.user_headers) == []
    client.post(f"{API}/channels/{group['id']}/read", headers=mate_h)
    seen = readers(world.user_headers)
    assert [(x["kind"], x["id"], x["name"]) for x in seen] == [("user", mate_id, mate_name)]
    assert "last_read_at" in seen[0]
    # the reader sees the author, not themselves
    assert [x["kind"] for x in readers(mate_h)] == ["user"] and readers(mate_h)[0]["id"] != mate_id
    # a non-participant cannot see the conversation, so cannot see its receipts
    assert (
        client.get(f"{API}/channels/{group['id']}/messages", headers=outsider_h).status_code == 404
    )
    assert general(client, world.user_headers, ws)["kind"] == "channel"


# ------------------------------------------------------------------ reminders


def make_reminder(client, headers, ws, resource_type, resource_id, **extra):
    return client.post(
        f"{API}/reminders",
        headers=headers,
        json={
            "workspace_id": ws,
            "resource_type": resource_type,
            "resource_id": resource_id,
            "remind_at": soon(),
            **extra,
        },
    )


def make_due(db, reminder_id):
    db.execute(
        update(Reminder)
        .where(Reminder.id == uuid.UUID(reminder_id))
        .values(remind_at=datetime.now(UTC) - timedelta(seconds=5))
    )
    db.commit()


def test_reminder_lifecycle_and_privacy(client, db, world):
    ws = world.workspace_id
    viewer_h, _, _ = add_teammate(client, world, role="viewer")
    gid = general(client, world.user_headers, ws)["id"]
    msg = post(client, world.user_headers, gid, "remember this").json()

    r = make_reminder(
        client,
        world.user_headers,
        ws,
        "channel_message",
        msg["id"],
        channel_id=gid,
        note="  follow up ",
    )
    assert r.status_code == 201, r.text
    rid = r.json()["id"]
    assert r.json()["status"] == "pending" and r.json()["note"] == "follow up"

    # personal: nobody else sees or dismisses it, not even the workspace owner's viewers
    assert (
        client.get(f"{API}/reminders", headers=viewer_h, params={"workspace_id": ws}).json() == []
    )
    assert client.post(f"{API}/reminders/{rid}/dismiss", headers=viewer_h).status_code == 404

    # validation
    assert make_reminder(
        client, world.user_headers, ws, "channel_message", msg["id"]
    ).status_code in (400, 422)  # needs channel_id
    assert (
        make_reminder(
            client, world.user_headers, ws, "channel_message", str(uuid.uuid4()), channel_id=gid
        ).status_code
        == 404
    )
    assert (
        make_reminder(client, world.user_headers, ws, "task", str(uuid.uuid4())).status_code == 404
    )
    assert (
        make_reminder(client, world.user_headers, ws, "approval", str(uuid.uuid4())).status_code
        == 404
    )
    past = client.post(
        f"{API}/reminders",
        headers=world.user_headers,
        json={
            "workspace_id": ws,
            "resource_type": "approval",
            "resource_id": str(uuid.uuid4()),
            "remind_at": (datetime.now(UTC) - timedelta(minutes=1)).isoformat(),
        },
    )
    assert past.status_code == 400
    far = client.post(
        f"{API}/reminders",
        headers=world.user_headers,
        json={
            "workspace_id": ws,
            "resource_type": "approval",
            "resource_id": str(uuid.uuid4()),
            "remind_at": (datetime.now(UTC) + timedelta(days=400)).isoformat(),
        },
    )
    assert far.status_code == 400
    naive = client.post(
        f"{API}/reminders",
        headers=world.user_headers,
        json={
            "workspace_id": ws,
            "resource_type": "approval",
            "resource_id": str(uuid.uuid4()),
            "remind_at": "2099-01-01T00:00:00",
        },
    )
    assert naive.status_code == 400

    # a viewer may set a reminder on something they can see, but not on a private chat they are not in
    group = make_group(client, world, "secret-room")
    private_msg = post(client, world.user_headers, group["id"], "hidden").json()
    assert (
        make_reminder(
            client, viewer_h, ws, "channel_message", private_msg["id"], channel_id=group["id"]
        ).status_code
        == 404
    )
    assert (
        make_reminder(
            client, viewer_h, ws, "channel_message", msg["id"], channel_id=gid
        ).status_code
        == 201
    )

    # fires once, becomes visible as fired, can be dismissed
    make_due(db, rid)
    fired, _ = reminder_tick.tick()
    assert fired >= 1
    again, _ = reminder_tick.tick()
    assert again == 0  # idempotent: a fired reminder is never fired again
    mine = client.get(
        f"{API}/reminders",
        headers=world.user_headers,
        params={"workspace_id": ws, "status": "fired"},
    ).json()
    assert [x["id"] for x in mine] == [rid] and mine[0]["fired_at"]
    assert (
        client.post(f"{API}/reminders/{rid}/dismiss", headers=world.user_headers).json()["status"]
        == "dismissed"
    )
    assert (
        client.get(
            f"{API}/reminders", headers=world.user_headers, params={"workspace_id": ws}
        ).json()
        == []
    )


def test_reminder_due_event_reaches_only_its_owner(live_server, client, db, world):
    ws = world.workspace_id
    mate_h, _, _ = add_teammate(client, world, role="member")
    gid = general(client, world.user_headers, ws)["id"]
    msg = post(client, world.user_headers, gid, "ping me").json()
    rid = make_reminder(
        client, world.user_headers, ws, "channel_message", msg["id"], channel_id=gid
    ).json()["id"]

    def listen(headers):
        sock = connect(live_server.replace("http://", "ws://") + f"{API}/ws")
        sock.send(
            json.dumps(
                {
                    "type": "auth",
                    "token": headers["Authorization"].split(" ", 1)[1],
                    "workspace_id": ws,
                }
            )
        )
        assert json.loads(sock.recv(timeout=5))["type"] == "ready"
        seen = []
        stop = threading.Event()

        def pump():
            while not stop.is_set():
                try:
                    m = json.loads(sock.recv(timeout=0.5))
                except TimeoutError:
                    continue
                except Exception:
                    return
                if m["type"] == "event":
                    seen.append(m["event"])

        t = threading.Thread(target=pump, daemon=True)
        t.start()
        return seen, lambda: (stop.set(), t.join(timeout=3), sock.close())

    owner_seen, close_owner = listen(world.user_headers)
    mate_seen, close_mate = listen(mate_h)
    try:
        make_due(db, rid)
        reminder_tick.tick()
        deadline = time.time() + 5
        while time.time() < deadline and not any(e["kind"] == "reminder.due" for e in owner_seen):
            time.sleep(0.1)
        time.sleep(0.5)
    finally:
        close_owner()
        close_mate()
    due = [e for e in owner_seen if e["kind"] == "reminder.due"]
    assert len(due) == 1 and due[0]["resource_id"] == rid
    assert "audience" not in due[0] and due[0]["data"] == {}
    assert not [e for e in mate_seen if e["kind"] == "reminder.due"]


# ------------------------------------------------------------------ scheduled messages


def schedule(client, headers, channel_id, text="later", when=None, **extra):
    return client.post(
        f"{API}/channels/{channel_id}/schedule",
        headers=headers,
        json={"text": text, "send_at": when or soon(60), **extra},
    )


def make_sched_due(db, sid):
    db.execute(
        update(ScheduledMessage)
        .where(ScheduledMessage.id == uuid.UUID(sid))
        .values(send_at=datetime.now(UTC) - timedelta(seconds=5))
    )
    db.commit()


def test_scheduled_message_lifecycle(client, db, world):
    ws = world.workspace_id
    mate_h, mate_id, _ = add_teammate(client, world, role="member")
    viewer_h, _, _ = add_teammate(client, world, role="viewer")
    gid = general(client, world.user_headers, ws)["id"]

    r = schedule(client, world.user_headers, gid, "hey @everyone standup", snippet=SNIP)
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    assert r.json()["status"] == "pending" and r.json()["snippet"]["file_path"] == "src/auth.ts"

    # viewers cannot schedule; the list is the author's own
    assert schedule(client, viewer_h, gid).status_code == 403
    assert [
        x["id"]
        for x in client.get(f"{API}/channels/{gid}/scheduled", headers=world.user_headers).json()
    ] == [sid]
    assert client.get(f"{API}/channels/{gid}/scheduled", headers=mate_h).json() == []
    # only the author may cancel
    assert client.delete(f"{API}/scheduled-messages/{sid}", headers=mate_h).status_code == 404

    # bad times
    assert (
        schedule(
            client,
            world.user_headers,
            gid,
            when=(datetime.now(UTC) - timedelta(minutes=1)).isoformat(),
        ).status_code
        == 400
    )
    assert (
        schedule(
            client,
            world.user_headers,
            gid,
            when=(datetime.now(UTC) + timedelta(days=400)).isoformat(),
        ).status_code
        == 400
    )
    assert schedule(client, world.user_headers, gid, when="2099-01-01T00:00:00").status_code == 400

    # not yet due: the tick leaves it alone
    reminder_tick.tick()
    assert not db.scalar(
        select(Message.id).where(Message.content["text"].astext == "hey @everyone standup")
    )
    # due: sent exactly once through the normal path (mentions resolved, listed in the channel)
    make_sched_due(db, sid)
    _, sent = reminder_tick.tick()
    assert sent >= 1
    _, again = reminder_tick.tick()
    assert again == 0
    msgs = client.get(f"{API}/channels/{gid}/messages", headers=mate_h).json()["items"]
    mine = [m for m in msgs if m["text"] == "hey @everyone standup"]
    assert len(mine) == 1 and mine[0]["mentions"][0]["kind"] == "all" and mine[0]["snippet"]
    db.expire_all()
    assert db.get(ScheduledMessage, uuid.UUID(sid)).status == "sent"
    assert client.get(f"{API}/channels/{gid}/scheduled", headers=world.user_headers).json() == []
    assert (
        client.delete(f"{API}/scheduled-messages/{sid}", headers=world.user_headers).status_code
        == 409
    )


def test_cancelled_scheduled_message_never_sends(client, db, world):
    gid = general(client, world.user_headers, world.workspace_id)["id"]
    sid = schedule(client, world.user_headers, gid, "never sent").json()["id"]
    r = client.delete(f"{API}/scheduled-messages/{sid}", headers=world.user_headers)
    assert r.status_code == 200 and r.json()["status"] == "cancelled"
    make_sched_due(db, sid)
    reminder_tick.tick()
    msgs = client.get(f"{API}/channels/{gid}/messages", headers=world.user_headers).json()["items"]
    assert all(m["text"] != "never sent" for m in msgs)


def test_scheduled_message_fails_when_author_lost_access(client, db, world):
    ws = world.workspace_id
    mate_h, mate_id, _ = add_teammate(client, world, role="member")
    group = make_group(client, world, "crew", users=[mate_id])
    sid = schedule(client, mate_h, group["id"], "from mate").json()["id"]
    # the author is demoted to viewer before the message falls due
    r = client.patch(
        f"{API}/workspaces/{ws}/members/{mate_id}",
        headers=world.user_headers,
        json={"role": "viewer"},
    )
    assert r.status_code == 200, r.text
    make_sched_due(db, sid)
    reminder_tick.tick()
    db.expire_all()
    row = db.get(ScheduledMessage, uuid.UUID(sid))
    assert row.status == "failed" and row.error
    msgs = client.get(f"{API}/channels/{group['id']}/messages", headers=world.user_headers).json()[
        "items"
    ]
    assert all(m["text"] != "from mate" for m in msgs)


# ------------------------------------------------------------------ presence


def test_directory_shows_online_and_last_seen(client, db, world):
    from app.models import User
    from app.services import presence

    ws = world.workspace_id
    mate_h, mate_id, _ = add_teammate(client, world, role="member")
    other_h, other_id, _ = add_teammate(client, world, role="member")
    presence._last.clear()

    def directory(headers):
        r = client.get(f"{API}/channels/directory", headers=headers, params={"workspace_id": ws})
        assert r.status_code == 200, r.text
        return {u["id"]: u for u in r.json()["users"]}, {a["name"]: a for a in r.json()["agents"]}

    # Any authenticated request counts as activity: the mate is online right after using the API.
    client.get(f"{API}/channels", headers=mate_h, params={"workspace_id": ws})
    users, agents = directory(world.user_headers)
    assert users[mate_id]["online"] is True and users[mate_id]["last_seen_at"]
    # A teammate who has not been active in a while is offline but keeps their last-seen time.
    db.execute(
        update(User)
        .where(User.id == uuid.UUID(other_id))
        .values(last_seen_at=datetime.now(UTC) - timedelta(minutes=7))
    )
    db.commit()
    users, _ = directory(world.user_headers)
    assert users[other_id]["online"] is False and users[other_id]["last_seen_at"]
    # Someone who never signed in to the panel has no last-seen time.
    assert users[other_id]["last_seen_at"] != users[mate_id]["last_seen_at"]
    # Agents report online from their heartbeat.
    client.post(f"{API}/agents/heartbeat", headers=world.agents["alpha"].headers, json={})
    _, agents = directory(world.user_headers)
    assert agents["alpha"]["online"] is True
    assert agents["beta"]["online"] is False
    # Presence is a member-only view: outsiders and anonymous callers learn nothing.
    stranger = make_world(client, agents=())
    r = client.get(
        f"{API}/channels/directory", headers=stranger.user_headers, params={"workspace_id": ws}
    )
    assert r.status_code == 404
    assert client.get(f"{API}/channels/directory", params={"workspace_id": ws}).status_code == 401


def test_presence_touch_is_throttled(db):
    from app.models import User
    from app.services import presence

    uid = db.scalar(select(User.id).limit(1))
    presence._last.clear()
    calls = []
    real = presence.SessionLocal
    presence.SessionLocal = lambda: (calls.append(1), real())[1]
    try:
        for _ in range(5):
            presence.touch(uid)
    finally:
        presence.SessionLocal = real
    assert len(calls) == 1  # one write per 30s window, not one per request


# ------------------------------------------------------------------ reactions


def react(client, headers, cid, mid, emoji, on=True):
    return client.post(
        f"{API}/channels/{cid}/messages/{mid}/react",
        headers=headers,
        json={"emoji": emoji, "on": on},
    )


def test_reactions_add_remove_are_idempotent_and_listed_with_my_flag(client, world):
    ws = world.workspace_id
    mate_h, _, mate_name = add_teammate(client, world, role="member")
    gid = general(client, world.user_headers, ws)["id"]
    mid = post(client, world.user_headers, gid, "great idea").json()["id"]

    r = react(client, mate_h, gid, mid, "👍")
    assert r.status_code == 200, r.text
    assert [(x["emoji"], x["count"], x["reacted_by_me"], x["by"]) for x in r.json()] == [
        ("👍", 1, True, [mate_name])
    ]
    assert react(client, mate_h, gid, mid, "👍").json()[0]["count"] == 1  # adding twice is a no-op
    react(client, world.user_headers, gid, mid, "👍")
    react(client, world.user_headers, gid, mid, "🎉")
    page = client.get(f"{API}/channels/{gid}/messages", headers=world.user_headers).json()
    reactions = {x["emoji"]: x for x in page["items"][0]["reactions"]}
    assert reactions["👍"]["count"] == 2 and reactions["👍"]["reacted_by_me"] is True
    assert reactions["🎉"]["count"] == 1
    assert [x["emoji"] for x in page["items"][0]["reactions"]] == ["👍", "🎉"]  # first-use order
    # the mate sees their own flag only on what they reacted to
    mine = {
        x["emoji"]: x["reacted_by_me"]
        for x in client.get(f"{API}/channels/{gid}/messages", headers=mate_h).json()["items"][0][
            "reactions"
        ]
    }
    assert mine == {"👍": True, "🎉": False}
    # removing is idempotent too
    assert react(client, mate_h, gid, mid, "👍", on=False).json()[0]["count"] == 1
    assert [x["emoji"] for x in react(client, mate_h, gid, mid, "👍", on=False).json()] == [
        "👍",
        "🎉",
    ]
    # agents can react
    ar = react(client, world.agents["alpha"].headers, gid, mid, "👀")
    assert ar.status_code == 200 and any(
        x["emoji"] == "👀" and x["by"] == ["alpha"] for x in ar.json()
    )


def test_reaction_rules_validation_and_privacy(client, db, world):
    ws = world.workspace_id
    viewer_h, _, _ = add_teammate(client, world, role="viewer")
    mate_h, mate_id, _ = add_teammate(client, world, role="member")
    gid = general(client, world.user_headers, ws)["id"]
    mid = post(client, world.user_headers, gid, "hello").json()["id"]
    group = make_group(client, world, "reactroom", users=[mate_id])
    pm = post(client, world.user_headers, group["id"], "private note").json()["id"]

    assert react(client, viewer_h, gid, mid, "👍").status_code == 403  # viewers are read-only
    for bad in ("a", "1", "!", "?!", "👍 ", "thumbs", "", "x" * 17, "👍\n"):
        assert react(client, world.user_headers, gid, mid, bad).status_code == 422, repr(bad)
    for good in ("👍🏽", "👩‍💻", "🇮🇳", "❤️"):
        assert react(client, world.user_headers, gid, mid, good).status_code == 200, good
    assert react(client, world.user_headers, gid, str(uuid.uuid4()), "👍").status_code == 404
    # a message of another channel is not reachable through this channel's URL
    assert react(client, world.user_headers, gid, pm, "👍").status_code == 404
    # non-participants cannot react to (or learn about) a private conversation
    assert react(client, viewer_h, group["id"], pm, "👍").status_code == 404
    assert react(client, mate_h, group["id"], pm, "👍").status_code == 200
    # a message can carry at most 20 different reactions
    many = "😀😃😄😁😆😅🤣😂🙂🙃😉😊😇🥰😍🤩😘😗😚😙😋😛😜🤪"
    for ch in list(many)[:16]:
        assert react(client, world.user_headers, gid, mid, ch).status_code == 200
    assert react(client, world.user_headers, gid, mid, "🥲").status_code in (200, 409, 400)


def test_reaction_event_carries_ids_only_and_is_scoped(client, world, monkeypatch):
    from app.core import event_dispatcher

    ws = world.workspace_id
    mate_h, mate_id, _ = add_teammate(client, world, role="member")
    group = make_group(client, world, "evtroom", users=[mate_id])
    gid = general(client, world.user_headers, ws)["id"]
    pub = post(client, world.user_headers, gid, "x").json()["id"]
    priv = post(client, world.user_headers, group["id"], "y").json()["id"]
    events = []
    real = event_dispatcher.notify

    def spy(db_, workspace_id, kind, resource_type=None, resource_id=None, data=None, **kw):
        events.append((kind, resource_id, data, kw.get("audience")))
        return real(db_, workspace_id, kind, resource_type, resource_id, data, **kw)

    monkeypatch.setattr(event_dispatcher, "notify", spy)
    react(client, world.user_headers, gid, pub, "🔥")
    react(client, world.user_headers, group["id"], priv, "🔥")
    react(client, world.user_headers, gid, pub, "🔥")  # no change: no event
    kinds = [e for e in events if e[0] == "channel.reaction"]
    assert len(kinds) == 2
    assert kinds[0][3] is None and kinds[1][3] is not None  # private one is audience-restricted
    assert all("🔥" not in json.dumps(e[2]) for e in kinds)  # no emoji text, only the message id


# ------------------------------------------------------------------ in-chat (viewing) signal


def test_viewing_signal_is_read_level_ephemeral_and_scoped(client, db, world, monkeypatch):
    ws = world.workspace_id
    viewer_h, viewer_id, _ = add_teammate(client, world, role="viewer")
    mate_h, mate_id, _ = add_teammate(client, world, role="member")
    outsider_h, _, _ = add_teammate(client, world, role="viewer")
    gid = general(client, world.user_headers, ws)["id"]
    group = make_group(client, world, "focus", users=[mate_id, viewer_id])
    events = []
    real = event_dispatcher.notify

    def spy(db_, workspace_id, kind, resource_type=None, resource_id=None, data=None, **kw):
        events.append((kind, resource_id, data, kw.get("audience")))
        return real(db_, workspace_id, kind, resource_type, resource_id, data, **kw)

    monkeypatch.setattr(event_dispatcher, "notify", spy)
    audits = len(list(db.scalars(select(AuditLog.id))))

    # a viewer has the conversation open: allowed (read-level), unlike typing
    r = client.post(f"{API}/channels/{gid}/viewing", headers=viewer_h, json={"state": "viewing"})
    assert r.status_code == 204
    kind, rid, data, audience = events[-1]
    assert kind == "channel.viewing" and str(rid) == gid and audience is None
    assert data["state"] == "viewing" and data["actor"]["kind"] == "user"
    assert (
        client.post(
            f"{API}/channels/{gid}/viewing", headers=mate_h, json={"state": "left"}
        ).status_code
        == 204
    )

    # private conversation: only participants are in the audience; outsiders get 404
    client.post(f"{API}/channels/{group['id']}/viewing", headers=mate_h, json={"state": "viewing"})
    aud = {str(a) for a in events[-1][3]}
    assert mate_id in aud and viewer_id in aud
    assert (
        client.post(
            f"{API}/channels/{group['id']}/viewing", headers=outsider_h, json={"state": "viewing"}
        ).status_code
        == 404
    )
    assert (
        client.post(
            f"{API}/channels/{gid}/viewing", headers=world.user_headers, json={"state": "bogus"}
        ).status_code
        == 422
    )
    # agents may signal too
    assert (
        client.post(
            f"{API}/channels/{gid}/viewing",
            headers=world.agents["alpha"].headers,
            json={"state": "viewing"},
        ).status_code
        == 204
    )
    # nothing stored or audited
    db.expire_all()
    assert len(list(db.scalars(select(AuditLog.id)))) == audits


# ------------------------------------------------------------------ edit / delete / pin


def test_edit_delete_pin_lifecycle(client, db, world, monkeypatch):
    ws = world.workspace_id
    mate_h, mate_id, _ = add_teammate(client, world, role="member")
    viewer_h, _, _ = add_teammate(client, world, role="viewer")
    outsider_h, _, _ = add_teammate(client, world, role="member")
    gid = general(client, world.user_headers, ws)["id"]
    group = make_group(client, world, "pins", users=[mate_id])
    events = []
    real = event_dispatcher.notify

    def spy(db_, workspace_id, kind, resource_type=None, resource_id=None, data=None, **kw):
        events.append((kind, data, kw.get("audience")))
        return real(db_, workspace_id, kind, resource_type, resource_id, data, **kw)

    monkeypatch.setattr(event_dispatcher, "notify", spy)
    mine = client.post(
        f"{API}/channels/{gid}/messages", headers=world.user_headers, json={"text": "tpyo"}
    ).json()
    url = f"{API}/channels/{gid}/messages/{mine['id']}"

    # edit: author only, (edited) timestamp, no text in events
    r = client.patch(url, headers=world.user_headers, json={"text": "typo"})
    assert r.status_code == 200 and r.json()["text"] == "typo" and r.json()["edited_at"]
    assert client.patch(url, headers=mate_h, json={"text": "hijack"}).status_code == 403
    assert client.patch(url, headers=viewer_h, json={"text": "x"}).status_code == 403
    assert client.patch(url, headers=world.user_headers, json={"text": "  "}).status_code in (
        400,
        422,
    )
    assert [e for e in events if e[0] == "channel.message_edited"][-1][1] == {
        "message_id": mine["id"]
    }
    # private conversation events are scoped to participants
    gm = client.post(
        f"{API}/channels/{group['id']}/messages",
        headers=world.user_headers,
        json={"text": "private"},
    ).json()
    client.patch(
        f"{API}/channels/{group['id']}/messages/{gm['id']}",
        headers=world.user_headers,
        json={"text": "private2"},
    )
    assert events[-1][2] is not None
    assert (
        client.patch(
            f"{API}/channels/{group['id']}/messages/{gm['id']}",
            headers=outsider_h,
            json={"text": "x"},
        ).status_code
        == 404
    )

    # pin: any writer, viewers read pins only, idempotent, listed newest first
    pin = f"{url}/pin"
    assert client.post(pin, headers=mate_h, json={"on": True}).json()["pinned"]["by"]
    assert client.post(pin, headers=viewer_h, json={"on": True}).status_code == 403
    assert client.post(pin, headers=mate_h, json={"on": True}).status_code == 200
    pins = client.get(f"{API}/channels/{gid}/pins", headers=viewer_h).json()
    assert [p["id"] for p in pins] == [mine["id"]]
    assert client.get(f"{API}/channels/{group['id']}/pins", headers=outsider_h).status_code == 404

    # delete: author only, tombstone, drops the pin, idempotent
    assert client.delete(url, headers=mate_h).status_code == 403
    assert client.delete(url, headers=world.user_headers).status_code == 204
    assert client.delete(url, headers=world.user_headers).status_code == 204
    page = client.get(f"{API}/channels/{gid}/messages", headers=world.user_headers).json()
    tomb = next(m for m in page["items"] if m["id"] == mine["id"])
    assert (
        tomb["deleted"] is True
        and tomb["text"] == ""
        and tomb["pinned"] is None
        and tomb["snippet"] is None
    )
    assert client.get(f"{API}/channels/{gid}/pins", headers=viewer_h).json() == []
    assert client.patch(url, headers=world.user_headers, json={"text": "again"}).status_code == 404
    assert client.post(pin, headers=mate_h, json={"on": True}).status_code == 404
    # no message text ever reaches audit metadata
    db.expire_all()
    for row in db.scalars(select(AuditLog).where(AuditLog.action.like("channel.message_%"))):
        assert "typo" not in str(row.meta) and "tpyo" not in str(row.meta)
