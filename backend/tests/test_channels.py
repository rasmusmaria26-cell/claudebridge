"""Team chat: channels, private groups, DMs, @mentions, unread counts, privacy and MCP access."""

import itertools

import pytest
from sqlalchemy import select

from app.models import AuditLog, Message
from tests.helpers import PW, Mcp, make_world

API = "/api/v1"
_n = itertools.count(1)


@pytest.fixture
def world(client):
    return make_world(client, agents=("alpha", "beta"))


def add_teammate(client, world, role="member", name=None):
    """Signs a new user up and adds them to the world's workspace. Returns (headers, user_id, name)."""
    n = next(_n)
    name = name or f"Mate {n}"
    email = f"mate{n}-{world.workspace_id[:6]}@example.com"
    client.post(f"{API}/auth/signup", json={"email": email, "password": PW, "display_name": name})
    r = client.post(
        f"{API}/workspaces/{world.workspace_id}/members",
        headers=world.user_headers,
        json={"email": email, "role": role},
    )
    assert r.status_code == 201, r.text
    tok = client.post(f"{API}/auth/login", json={"email": email, "password": PW}).json()
    headers = {"Authorization": f"Bearer {tok['access_token']}"}
    me = client.get(f"{API}/auth/me", headers=headers).json()["user"]
    return headers, me["id"], name


def channels(client, headers, ws):
    r = client.get(f"{API}/channels", headers=headers, params={"workspace_id": ws})
    assert r.status_code == 200, r.text
    return {c["id"]: c for c in r.json()}


def general(client, headers, ws):
    return next(c for c in channels(client, headers, ws).values() if c["name"] == "general")


def post(client, headers, channel_id, text, **extra):
    return client.post(
        f"{API}/channels/{channel_id}/messages", headers=headers, json={"text": text, **extra}
    )


def make_group(client, world, name, users=(), agents=()):
    r = client.post(
        f"{API}/channels",
        headers=world.user_headers,
        json={
            "workspace_id": world.workspace_id,
            "name": name,
            "kind": "group",
            "member_user_ids": list(users),
            "member_agent_ids": list(agents),
        },
    )
    assert r.status_code == 201, r.text
    return r.json()


# ------------------------------------------------------------------ channels and groups


def test_new_workspace_has_general_and_signup_emits_no_chat_noise(client, db, world):
    g = general(client, world.user_headers, world.workspace_id)
    assert g["kind"] == "channel" and g["last_message"] is None and g["unread_count"] == 0
    assert db.scalar(select(AuditLog).where(AuditLog.action.like("channel.%"))) is None


def test_create_channel_and_group_rules(client, world):
    ws = world.workspace_id
    r = client.post(
        f"{API}/channels",
        headers=world.user_headers,
        json={"workspace_id": ws, "name": "#Backend-Team", "description": "api work"},
    )
    assert r.status_code == 201, r.text
    assert r.json()["name"] == "backend-team" and r.json()["kind"] == "channel"
    dup = client.post(
        f"{API}/channels",
        headers=world.user_headers,
        json={"workspace_id": ws, "name": "backend-team"},
    )
    assert dup.status_code == 409 and dup.json()["error"]["code"] == "channel_exists"
    for bad in ("has space", "UPPER!", "-lead", "x" * 41):
        r = client.post(
            f"{API}/channels", headers=world.user_headers, json={"workspace_id": ws, "name": bad}
        )
        assert r.status_code == 422, bad
    g = make_group(client, world, "secret-ops", agents=[world.agents["alpha"].id])
    assert g["kind"] == "group" and g["member_count"] == 2
    assert {m["kind"] for m in g["members"]} == {"user", "agent"}
    # An agent cannot create channels; a stranger's agent or user cannot name this workspace.
    r = client.post(
        f"{API}/channels",
        headers=world.agents["alpha"].headers,
        json={"workspace_id": ws, "name": "nope"},
    )
    assert r.status_code == 403
    unknown = client.post(
        f"{API}/channels",
        headers=world.user_headers,
        json={
            "workspace_id": ws,
            "name": "ghost",
            "kind": "group",
            "member_user_ids": [world.project_id],
        },
    )
    assert unknown.status_code == 404


def test_private_groups_and_dms_are_invisible_to_non_participants(client, world):
    ws = world.workspace_id
    mate_h, mate_id, _ = add_teammate(client, world)
    viewer_h, _, _ = add_teammate(client, world, role="viewer")
    group = make_group(client, world, "leadership")
    assert post(client, world.user_headers, group["id"], "salary-secret-text").status_code == 201
    dm = client.post(
        f"{API}/channels/dm",
        headers=world.user_headers,
        json={"workspace_id": ws, "agent_id": world.agents["alpha"].id},
    ).json()
    assert post(client, world.user_headers, dm["id"], "dm-secret-text").status_code == 201

    for who in (mate_h, viewer_h, world.agents["beta"].headers):
        listing = client.get(f"{API}/channels", headers=who, params={"workspace_id": ws})
        assert group["id"] not in listing.text and dm["id"] not in listing.text
        assert "salary-secret-text" not in listing.text and "dm-secret-text" not in listing.text
        for cid in (group["id"], dm["id"]):
            for r in (
                client.get(f"{API}/channels/{cid}/messages", headers=who),
                post(client, who, cid, "intrusion"),
                client.post(f"{API}/channels/{cid}/read", headers=who),
            ):
                assert r.status_code == 404, r.text
                assert "secret-text" not in r.text
    # The dashboard's workspace message monitor never shows channel traffic.
    mon = client.get(f"{API}/messages", headers=world.user_headers, params={"workspace_id": ws})
    assert mon.status_code == 200 and "secret-text" not in mon.text
    # Participants do see their conversation.
    assert (
        client.get(
            f"{API}/channels/{dm['id']}/messages", headers=world.agents["alpha"].headers
        ).status_code
        == 200
    )
    # Adding a member shows the group to them.
    g2 = make_group(client, world, "inner", users=[mate_id])
    assert g2["id"] in channels(client, mate_h, ws)


def test_project_channel_hides_from_agents_outside_the_project(client, world):
    outsider = world.add_agent("outsider", in_project=False)
    r = client.post(
        f"{API}/channels",
        headers=world.user_headers,
        json={
            "workspace_id": world.workspace_id,
            "name": "proj-chat",
            "project_id": world.project_id,
        },
    )
    cid = r.json()["id"]
    assert cid in channels(client, world.agents["alpha"].headers, world.workspace_id)
    assert cid not in channels(client, outsider.headers, world.workspace_id)
    assert post(client, outsider.headers, cid, "hi").status_code == 404
    assert post(client, world.agents["alpha"].headers, cid, "hi").status_code == 201


# ------------------------------------------------------------------ messages, mentions, unread


def test_post_read_history_and_replies(client, world):
    ws, gid = world.workspace_id, general(client, world.user_headers, world.workspace_id)["id"]
    mate_h, _, mate_name = add_teammate(client, world, name="Ada Lovelace")
    first = post(client, world.user_headers, gid, "hello team").json()
    assert first["sender"]["kind"] == "user" and first["text"] == "hello team"
    reply = post(client, mate_h, gid, "hi back", in_reply_to_id=first["id"]).json()
    assert reply["reply_to"]["preview"] == "hello team" and reply["sender"]["name"] == mate_name
    agent_msg = post(client, world.agents["alpha"].headers, gid, "agent here").json()
    assert agent_msg["sender"]["kind"] == "agent"

    page = client.get(f"{API}/channels/{gid}/messages", headers=mate_h, params={"limit": 2}).json()
    assert [m["text"] for m in page["items"]] == ["agent here", "hi back"]  # newest first
    older = client.get(
        f"{API}/channels/{gid}/messages",
        headers=mate_h,
        params={"limit": 2, "cursor": page["next_cursor"]},
    ).json()
    assert [m["text"] for m in older["items"]] == ["hello team"] and older["next_cursor"] is None
    # Replies must stay inside the channel; empty and oversized text are refused.
    other = make_group(client, world, "elsewhere")
    assert (
        post(client, world.user_headers, other["id"], "x", in_reply_to_id=first["id"]).status_code
        == 404
    )
    assert post(client, world.user_headers, gid, "   ").status_code in (400, 422)
    assert post(client, world.user_headers, gid, "x" * 16001).status_code == 422
    # Text never reaches audit metadata.
    rows = client.get(
        f"{API}/activity", headers=world.user_headers, params={"workspace_id": ws}
    ).text
    assert "hello team" not in rows and "channel.message_posted" in rows


def test_mentions_resolve_inside_the_workspace_only(client, world):
    gid = general(client, world.user_headers, world.workspace_id)["id"]
    mate_h, mate_id, _ = add_teammate(client, world, name="Grace Hopper")
    alpha = world.agents["alpha"]
    msg = post(
        client,
        world.user_headers,
        gid,
        f"@grace-hopper and @{alpha.name} and @channel, not @nobody or me@example.com",
    ).json()
    got = {(m["kind"], m["name"]) for m in msg["mentions"]}
    assert got == {("user", "Grace Hopper"), ("agent", alpha.name), ("all", "channel")}
    # A group never mentions people who are not in it.
    grp = make_group(client, world, "closed", agents=[alpha.id])
    m2 = post(client, world.user_headers, grp["id"], "@grace-hopper @alpha").json()
    assert {m["name"] for m in m2["mentions"]} == {alpha.name}


def test_unread_counts_mentions_and_mark_read(client, world):
    ws = world.workspace_id
    gid = general(client, world.user_headers, ws)["id"]
    mate_h, _, _ = add_teammate(client, world, name="Linus T")
    viewer_h, _, _ = add_teammate(client, world, role="viewer", name="Vera Viewer")
    post(client, world.user_headers, gid, "plain")
    post(client, world.user_headers, gid, "ping @linus-t")
    post(client, world.user_headers, gid, "ping everyone @channel")
    c = channels(client, mate_h, ws)[gid]
    assert c["unread_count"] == 3 and c["unread_mentions"] == 2
    assert c["last_message"]["preview"] == "ping everyone @channel"
    # My own messages never count as unread for me.
    assert channels(client, world.user_headers, ws)[gid]["unread_count"] == 0
    # Viewers may mark a channel read (it only moves their own cursor).
    r = client.post(f"{API}/channels/{gid}/read", headers=viewer_h)
    assert r.status_code == 200 and r.json()["unread_count"] == 0
    assert channels(client, viewer_h, ws)[gid]["unread_count"] == 0
    assert client.post(f"{API}/channels/{gid}/read", headers=mate_h).status_code == 200
    assert channels(client, mate_h, ws)[gid]["unread_count"] == 0
    post(client, world.user_headers, gid, "after")
    assert channels(client, mate_h, ws)[gid]["unread_count"] == 1
    # Posting counts as having read everything before it.
    post(client, mate_h, gid, "my reply")
    assert channels(client, mate_h, ws)[gid]["unread_count"] == 0


def test_viewers_cannot_write_to_chat(client, world):
    ws = world.workspace_id
    gid = general(client, world.user_headers, ws)["id"]
    viewer_h, _, _ = add_teammate(client, world, role="viewer")
    assert post(client, viewer_h, gid, "hi").status_code == 403
    assert (
        client.post(
            f"{API}/channels", headers=viewer_h, json={"workspace_id": ws, "name": "mine"}
        ).status_code
        == 403
    )
    r = client.post(
        f"{API}/channels/dm",
        headers=viewer_h,
        json={"workspace_id": ws, "agent_id": world.agents["alpha"].id},
    )
    assert r.status_code == 403
    assert client.get(f"{API}/channels/{gid}/messages", headers=viewer_h).status_code == 200


def test_idempotent_send_never_double_posts(client, db, world):
    gid = general(client, world.user_headers, world.workspace_id)["id"]
    a = post(client, world.user_headers, gid, "once", idempotency_key="compose-0001")
    b = post(client, world.user_headers, gid, "once", idempotency_key="compose-0001")
    assert a.status_code == 201 and b.status_code == 200 and a.json()["id"] == b.json()["id"]
    assert len(db.scalars(select(Message).where(Message.channel_id.is_not(None))).all()) == 1
    other = make_group(client, world, "second")
    clash = post(client, world.user_headers, other["id"], "x", idempotency_key="compose-0001")
    assert clash.status_code == 409


# ------------------------------------------------------------------ direct messages


def test_dm_open_is_idempotent_symmetric_and_validated(client, world):
    ws = world.workspace_id
    mate_h, mate_id, mate_name = add_teammate(client, world, name="Dee Mate")
    owner_id = client.get(f"{API}/auth/me", headers=world.user_headers).json()["user"]["id"]
    first = client.post(
        f"{API}/channels/dm",
        headers=world.user_headers,
        json={"workspace_id": ws, "user_id": mate_id},
    )
    assert first.status_code == 201
    again = client.post(
        f"{API}/channels/dm",
        headers=world.user_headers,
        json={"workspace_id": ws, "user_id": mate_id},
    )
    assert again.status_code == 200 and again.json()["id"] == first.json()["id"]
    assert first.json()["dm_peer"] == {"kind": "user", "id": mate_id, "name": mate_name}
    back = client.post(
        f"{API}/channels/dm", headers=mate_h, json={"workspace_id": ws, "user_id": owner_id}
    )
    assert back.json()["id"] == first.json()["id"]
    assert back.json()["dm_peer"]["id"] == owner_id
    for body in (
        {"workspace_id": ws},
        {"workspace_id": ws, "user_id": mate_id, "agent_id": world.agents["alpha"].id},
        {"workspace_id": ws, "user_id": owner_id},
    ):
        assert (
            client.post(f"{API}/channels/dm", headers=world.user_headers, json=body).status_code
            == 400
        )
    assert (
        client.post(
            f"{API}/channels/dm",
            headers=world.user_headers,
            json={"workspace_id": ws, "user_id": world.project_id},
        ).status_code
        == 404
    )


def test_dm_unread_counts_as_a_mention_and_agents_can_dm(client, world):
    ws = world.workspace_id
    alpha = world.agents["alpha"]
    dm = client.post(
        f"{API}/channels/dm",
        headers=world.user_headers,
        json={"workspace_id": ws, "agent_id": alpha.id},
    ).json()
    assert dm["dm_peer"]["kind"] == "agent"
    post(client, world.user_headers, dm["id"], "please look at the build")
    mine = channels(client, alpha.headers, ws)[dm["id"]]
    assert mine["unread_count"] == 1 and mine["unread_mentions"] == 1
    assert mine["dm_peer"]["kind"] == "user"
    # The agent answers in the DM; DMs never enter the agent inbox.
    assert post(client, alpha.headers, dm["id"], "on it").status_code == 201
    assert client.get(f"{API}/messages/inbox", headers=alpha.headers).json()["items"] == []
    # An agent can open a DM with a teammate (agent token, no workspace_id needed).
    owner_id = client.get(f"{API}/auth/me", headers=world.user_headers).json()["user"]["id"]
    r = client.post(
        f"{API}/channels/dm", headers=world.agents["beta"].headers, json={"user_id": owner_id}
    )
    assert r.status_code == 201 and r.json()["dm_peer"]["id"] == owner_id


def test_directory_lists_people_without_emails(client, world):
    add_teammate(client, world, name="Ken Thompson")
    viewer_h, _, _ = add_teammate(client, world, role="viewer")
    r = client.get(
        f"{API}/channels/directory", headers=viewer_h, params={"workspace_id": world.workspace_id}
    )
    assert r.status_code == 200
    body = r.json()
    assert "@example.com" not in r.text
    assert {"ken-thompson"} <= {u["handle"] for u in body["users"]}
    assert {a["name"] for a in body["agents"]} == {"alpha", "beta"}
    assert all(a["tool"] in (None, "claude", "codex", "agy") for a in body["agents"])


def test_existing_agent_messaging_still_works_and_hides_chat(client, world):
    """Agent-to-agent mail is unchanged; channel traffic never appears in inbox or sync."""
    a, b = world.agents["alpha"], world.agents["beta"]
    sent = client.post(
        f"{API}/messages", headers=a.headers, json={"recipient_agent_id": b.id, "content": "mail"}
    )
    assert sent.status_code == 201
    gid = general(client, world.user_headers, world.workspace_id)["id"]
    post(client, world.user_headers, gid, "@beta hello via chat")
    sync = client.post(f"{API}/agents/sync", headers=b.headers, json={}).json()
    assert [m["content"]["text"] for m in sync["new_messages"]] == ["mail"]
    assert sync["new_messages"][0]["sender_agent_id"] == a.id
    # ...and the chat mention is delivered once, through new_mentions.
    assert [m["message"]["text"] for m in sync["new_mentions"]] == ["@beta hello via chat"]
    assert sync["new_mentions"][0]["channel_name"] == "general"
    inbox = client.get(f"{API}/messages/inbox", headers=b.headers, params={"unread_only": False})
    assert [m["content"]["text"] for m in inbox.json()["items"]] == ["mail"]  # chat is not mail
    again = client.post(f"{API}/agents/sync", headers=b.headers, json={}).json()
    assert again["new_mentions"] == []


# ------------------------------------------------------------------ MCP


def test_mcp_channel_tools(live_server, client, world):
    alpha, beta = world.agents["alpha"], world.agents["beta"]
    mcp = Mcp(f"{live_server}/mcp", alpha.token)
    tools = set(mcp.tools())
    assert {"list_channels", "post_to_channel", "get_channel_messages", "get_mentions"} <= tools
    listing = mcp.call("list_channels")["items"]
    gid = next(c["id"] for c in listing if c["name"] == "general")
    posted = mcp.call(
        "post_to_channel", channel_id=gid, text="from claude @beta", idempotency_key="mcp-key-0001"
    )
    again = mcp.call(
        "post_to_channel", channel_id=gid, text="from claude @beta", idempotency_key="mcp-key-0001"
    )
    assert posted["id"] == again["id"]
    msgs = mcp.call("get_channel_messages", channel_id=gid)["items"]
    assert [m["text"] for m in msgs] == ["from claude @beta"]
    beta_mcp = Mcp(f"{live_server}/mcp", beta.token)
    first = beta_mcp.call("get_mentions")["items"]
    assert [i["message"]["text"] for i in first] == ["from claude @beta"]
    assert (
        first[0]["message"]["sender"]["name"] == "alpha" and first[0]["channel_name"] == "general"
    )
    assert beta_mcp.call("get_mentions")["items"] == []  # shown once
    # A private group the agent is not in is not reachable through MCP either.
    secret = make_group(client, world, "humans-only")
    from tests.helpers import McpToolError

    with pytest.raises(McpToolError):
        mcp.call("post_to_channel", channel_id=secret["id"], text="let me in")


def test_private_conversations_leave_no_ids_in_live_events_or_activity(client, world, monkeypatch):
    """Members must not learn who talks to whom: no channel id in events, no rows in /activity."""
    from app.core import event_dispatcher

    ws = world.workspace_id
    viewer_h, _, _ = add_teammate(client, world, role="viewer")
    gid = general(client, world.user_headers, ws)["id"]
    events = []
    real = event_dispatcher.notify

    def spy(db, workspace_id, kind, resource_type=None, resource_id=None, data=None, **kw):
        events.append((kind, resource_type, resource_id))
        return real(db, workspace_id, kind, resource_type, resource_id, data, **kw)

    monkeypatch.setattr(event_dispatcher, "notify", spy)
    group = make_group(client, world, "hush")
    dm = client.post(
        f"{API}/channels/dm",
        headers=world.user_headers,
        json={"workspace_id": ws, "agent_id": world.agents["alpha"].id},
    ).json()
    post(client, world.user_headers, group["id"], "private words")
    post(client, world.user_headers, dm["id"], "private dm words")
    post(client, world.user_headers, gid, "public words")

    chat_events = [e for e in events if e[0].startswith("channel.")]
    assert len(chat_events) == 5  # group created, dm created, three posts
    by_channel = {e[2] for e in chat_events if e[2] is not None}
    assert by_channel == {uuid_of(gid)}  # only the public channel's id is ever broadcast
    assert all(e[1] == "channel" for e in chat_events)

    def activity(headers):
        r = client.get(
            f"{API}/activity", headers=headers, params={"workspace_id": ws, "limit": 100}
        )
        assert r.status_code == 200
        return r.text

    seen_by_viewer = activity(viewer_h)
    assert group["id"] not in seen_by_viewer and dm["id"] not in seen_by_viewer
    assert gid in seen_by_viewer  # the public channel's activity is still listed
    seen_by_owner = activity(world.user_headers)
    assert group["id"] in seen_by_owner and dm["id"] in seen_by_owner
    for text in ("private words", "private dm words", "public words"):
        assert text not in seen_by_viewer and text not in seen_by_owner


def uuid_of(value):
    import uuid

    return uuid.UUID(value)
