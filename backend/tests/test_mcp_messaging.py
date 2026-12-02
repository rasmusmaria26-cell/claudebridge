"""MCP tools exercised through the real Streamable HTTP transport with real PostgreSQL."""

import threading
import time
import uuid

import httpx
import pytest

from tests.helpers import Mcp, McpToolError, make_world

EXPECTED_TOOLS = {
    "register_agent",
    "get_agent_status",
    "list_agents",
    "heartbeat",
    "send_message",
    "get_inbox",
    "wait_for_message",
    "reply_to_message",
    "broadcast_message",
    "get_conversation",
}


@pytest.fixture
def world(client):
    return make_world(client, agents=("alpha", "beta", "gamma"))


def mcp_for(live_server, agent):
    return Mcp(f"{live_server}/mcp", agent.token)


def test_tools_are_listed(live_server, world):
    assert EXPECTED_TOOLS <= set(mcp_for(live_server, world.agents["alpha"]).tools())


@pytest.mark.parametrize("token", [None, "cbat_not-a-real-token", "garbage"])
def test_mcp_rejects_missing_or_invalid_credentials(live_server, token):
    r = httpx.post(
        f"{live_server}/mcp/",
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
        headers={"Authorization": f"Bearer {token}"} if token else {},
    )
    assert r.status_code == 401


def test_revoked_token_rejected_by_mcp(live_server, client, world):
    a = world.agents["alpha"]
    assert mcp_for(live_server, a).call("list_agents")
    client.post(f"/api/v1/agents/{a.id}/credentials/revoke", headers=world.user_headers)
    with pytest.raises(Exception):  # noqa: B017  transport-level 401 surfaces as a client error
        mcp_for(live_server, a).call("list_agents")


def test_agent_tools(live_server, world):
    alpha = mcp_for(live_server, world.agents["alpha"])
    me = alpha.call(
        "register_agent",
        display_name="alpha",
        role="backend",
        capabilities={"lang": "python"},
        runner_version="0.1.0",
    )
    assert me["role"] == "backend" and me["status"] == "online" and me["runner_version"] == "0.1.0"
    assert (
        alpha.call("heartbeat", status="busy", health={"runner_state": "executing"})["status"]
        == "busy"
    )
    assert alpha.call("get_agent_status")["id"] == world.agents["alpha"].id
    by_id = alpha.call("get_agent_status", agent_id=world.agents["beta"].id)
    assert by_id["name"] == "beta" and by_id["status"] == "offline"
    names = {a["name"] for a in alpha.call("list_agents")}
    assert names == {"alpha", "beta", "gamma"}
    with pytest.raises(McpToolError, match="not_found"):
        alpha.call("get_agent_status", agent_id=str(uuid.uuid4()))
    with pytest.raises(McpToolError, match="conflict"):  # name already taken by beta
        alpha.call("register_agent", display_name="beta", role="x", capabilities={})


def test_input_validation(live_server, world):
    alpha = mcp_for(live_server, world.agents["alpha"])
    beta_id = world.agents["beta"].id
    bad_calls = [
        ("send_message", {"recipient_agent_id": "not-a-uuid", "content": "x"}),
        ("send_message", {"recipient_agent_id": beta_id}),  # content missing
        ("send_message", {"recipient_agent_id": beta_id, "content": "x", "priority": "asap"}),
        ("get_inbox", {"limit": 0}),
        ("get_inbox", {"limit": 1000}),
        ("heartbeat", {"status": "sleeping"}),
        ("wait_for_message", {"timeout_seconds": 3600}),
        ("broadcast_message", {"recipient_agent_ids": [], "content": "x"}),
        ("register_agent", {"display_name": "", "role": "r", "capabilities": {}}),
    ]
    for tool, args in bad_calls:
        with pytest.raises(McpToolError):
            alpha.call(tool, **args)


def test_send_inbox_reply_flow_and_idempotency(live_server, world):
    alpha = mcp_for(live_server, world.agents["alpha"])
    beta = mcp_for(live_server, world.agents["beta"])
    a_id, b_id = world.agents["alpha"].id, world.agents["beta"].id

    sent = alpha.call(
        "send_message",
        recipient_agent_id=b_id,
        content={"text": "review PR #5"},
        project_id=world.project_id,
        subject="review",
        message_type="question",
        idempotency_key="idem-1",
    )
    assert sent["delivery_status"] == "queued" and sent["deduplicated"] is False
    dup = alpha.call(
        "send_message", recipient_agent_id=b_id, content="ignored", idempotency_key="idem-1"
    )
    assert dup["message_id"] == sent["message_id"] and dup["deduplicated"] is True

    inbox = beta.call("get_inbox")
    assert [m["id"] for m in inbox["items"]] == [sent["message_id"]]
    msg = inbox["items"][0]
    assert msg["sender_agent_id"] == a_id  # identity derived from credential, not an argument
    assert msg["delivery_status"] == "delivered" and msg["trust"] == "untrusted_peer_message"

    reply = beta.call(
        "reply_to_message", original_message_id=msg["id"], content="LGTM", message_type="answer"
    )
    assert reply["receiver_agent_id"] == a_id and reply["in_reply_to_id"] == msg["id"]
    assert reply["correlation_id"] == msg["id"]
    assert beta.call("get_inbox")["items"] == []  # original now read
    assert alpha.call("get_inbox")["items"][0]["content"] == {"text": "LGTM"}

    convo = alpha.call("get_conversation", other_agent_id=b_id)
    assert [m["content"]["text"] for m in convo["items"]] == ["LGTM", "review PR #5"]

    with pytest.raises(McpToolError, match="forbidden"):  # only the recipient can reply
        alpha.call("reply_to_message", original_message_id=msg["id"], content="x")


def test_broadcast_authorizes_every_recipient(live_server, world):
    alpha = mcp_for(live_server, world.agents["alpha"])
    b, g = world.agents["beta"].id, world.agents["gamma"].id
    out = alpha.call(
        "broadcast_message",
        recipient_agent_ids=[b, g, b],
        content="standup",
        project_id=world.project_id,
    )
    assert len(out["messages"]) == 2  # duplicates collapsed

    outsider = world.add_agent("outsider", in_project=False)
    beta = mcp_for(live_server, world.agents["beta"])
    before = len(beta.call("get_inbox", unread_only=False, limit=100)["items"])
    with pytest.raises(McpToolError, match="forbidden"):
        alpha.call(
            "broadcast_message",
            recipient_agent_ids=[b, outsider.id],
            content="x",
            project_id=world.project_id,
        )
    after = len(beta.call("get_inbox", unread_only=False, limit=100)["items"])
    assert after == before  # all-or-nothing: the authorized recipient got nothing either


def test_cross_workspace_agent_is_unreachable(live_server, client, world):
    other = make_world(client, agents=("alpha",))
    alpha = mcp_for(live_server, world.agents["alpha"])
    with pytest.raises(McpToolError, match="not_found"):
        alpha.call("send_message", recipient_agent_id=other.agents["alpha"].id, content="hi")
    with pytest.raises(McpToolError, match="not_found"):
        alpha.call("get_conversation", other_agent_id=other.agents["alpha"].id)
    assert {a["name"] for a in alpha.call("list_agents")} == {"alpha", "beta", "gamma"}


def test_wait_for_message_times_out_then_wakes(live_server, client, world):
    beta = mcp_for(live_server, world.agents["beta"])
    started = time.monotonic()
    res = beta.call("wait_for_message", timeout_seconds=1)
    assert res["timed_out"] is True and time.monotonic() - started < 5

    def later():
        time.sleep(1.0)
        mcp_for(live_server, world.agents["alpha"]).call(
            "send_message",
            recipient_agent_id=world.agents["beta"].id,
            content="wake up",
            message_type="task_notice",
            correlation_id="corr-9",
        )

    t = threading.Thread(target=later)
    t.start()
    res = beta.call(
        "wait_for_message",
        timeout_seconds=10,
        message_types=["task_notice"],
        correlation_id="corr-9",
    )
    t.join()
    assert res["timed_out"] is False and res["items"][0]["content"] == {"text": "wake up"}


def test_wait_for_message_ignores_non_matching(live_server, world):
    alpha = mcp_for(live_server, world.agents["alpha"])
    beta = mcp_for(live_server, world.agents["beta"])
    alpha.call(
        "send_message", recipient_agent_id=world.agents["beta"].id, content="x", message_type="chat"
    )
    assert (
        beta.call("wait_for_message", timeout_seconds=1, message_types=["task_notice"])["timed_out"]
        is True
    )
