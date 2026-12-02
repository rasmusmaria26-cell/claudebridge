"""Task tools over real MCP Streamable HTTP: alpha delegates, beta executes, alpha reviews."""

import uuid

import pytest

from tests.helpers import Mcp, McpToolError, make_world

TASK_TOOLS = {
    "create_task",
    "assign_task",
    "accept_task",
    "update_task_status",
    "submit_task_result",
    "request_review",
    "approve_task",
    "reject_task",
    "get_task",
    "list_tasks",
}


@pytest.fixture
def world(client):
    return make_world(client, agents=("alpha", "beta", "gamma"))


def mcp(live_server, agent):
    return Mcp(f"{live_server}/mcp", agent.token)


def test_tools_listed(live_server, world):
    assert TASK_TOOLS <= set(mcp(live_server, world.agents["alpha"]).tools())


def test_delegation_flow(live_server, world):
    a, b = world.agents["alpha"], world.agents["beta"]
    alpha, beta = mcp(live_server, a), mcp(live_server, b)

    t = alpha.call(
        "create_task",
        project_id=world.project_id,
        title="Authentication module",
        description="JWT login",
        acceptance_criteria=["login works"],
        dependencies=[],
        timeout_seconds=900,
        max_turns=10,
        max_budget_usd="1.50",
        idempotency_key="auth-1",
    )
    assert t["status"] == "pending" and t["created"] is True
    again = alpha.call(
        "create_task", project_id=world.project_id, title="dup", idempotency_key="auth-1"
    )
    assert again["id"] == t["id"] and again["created"] is False

    assigned = alpha.call("assign_task", task_id=t["id"], agent_id=b.id)
    assert assigned["status"] == "assigned" and assigned["assigned_agent_id"] == b.id

    # Beta sees both the notification message and the task assigned to it.
    inbox = beta.call("get_inbox")["items"]
    assert inbox[0]["message_type"] == "task_assigned" and inbox[0]["correlation_id"] == t["id"]
    mine = beta.call("list_tasks", assigned_to_me=True)["items"]
    assert [x["id"] for x in mine] == [t["id"]]

    assert beta.call("accept_task", task_id=t["id"])["status"] == "accepted"
    assert beta.call("update_task_status", task_id=t["id"], status="running")["status"] == "running"
    sub = beta.call(
        "submit_task_result",
        task_id=t["id"],
        summary="Implemented JWT auth",
        branch="agent/beta/auth",
        commit_hash="abc1234",
        tests={"passed": 8, "failed": 0},
        artifacts=[{"type": "file", "path": "auth.py"}],
    )
    assert sub["status"] == "submitted" and sub["result_id"]

    detail = alpha.call("get_task", task_id=t["id"])
    assert detail["status"] == "submitted"
    res = detail["results"][0]
    assert res["git_branch"] == "agent/beta/auth" and res["git_commit"] == "abc1234"
    assert res["test_results"] == {"passed": 8, "failed": 0}
    assert alpha.call("request_review", task_id=t["id"])["status"] == "reviewing"
    assert alpha.call("approve_task", task_id=t["id"], note="ship")["status"] == "completed"
    assert alpha.call("list_tasks", status=["completed"])["items"][0]["id"] == t["id"]


def test_rejection_and_errors_come_back_as_tool_errors(live_server, world):
    a, b, g = (world.agents[n] for n in ("alpha", "beta", "gamma"))
    alpha, beta, gamma = (mcp(live_server, x) for x in (a, b, g))
    t = alpha.call("create_task", project_id=world.project_id, title="x", assigned_agent_id=b.id)

    with pytest.raises(McpToolError, match="invalid_transition"):
        beta.call("submit_task_result", task_id=t["id"], summary="too early")
    with pytest.raises(McpToolError, match="forbidden"):
        gamma.call("accept_task", task_id=t["id"])
    with pytest.raises(McpToolError, match="not_found"):
        alpha.call("get_task", task_id=str(uuid.uuid4()))
    with pytest.raises(McpToolError):  # branch fails input validation before reaching the service
        beta.call("submit_task_result", task_id=t["id"], summary="s", branch="--evil")

    beta.call("accept_task", task_id=t["id"])
    beta.call("update_task_status", task_id=t["id"], status="running")
    beta.call("submit_task_result", task_id=t["id"], summary="first try")
    with pytest.raises(McpToolError, match="forbidden"):  # no self-approval
        beta.call("approve_task", task_id=t["id"])
    with pytest.raises(McpToolError):  # reason is mandatory
        alpha.call("reject_task", task_id=t["id"], reason="")
    back = alpha.call("reject_task", task_id=t["id"], reason="needs tests")
    assert back["status"] == "assigned"
    note = [m for m in beta.call("get_inbox")["items"] if m["message_type"] == "task_rejected"]
    assert note and note[0]["content"]["note"] == "needs tests"


def test_task_tools_are_workspace_isolated(live_server, client, world):
    other = make_world(client, agents=("alpha",))
    t = mcp(live_server, other.agents["alpha"]).call(
        "create_task", project_id=other.project_id, title="secret"
    )
    intruder = mcp(live_server, world.agents["alpha"])
    with pytest.raises(McpToolError):
        intruder.call("get_task", task_id=t["id"])
    with pytest.raises(McpToolError):
        intruder.call("create_task", project_id=other.project_id, title="x")
    assert intruder.call("list_tasks")["items"] == []


def test_dependencies_over_mcp(live_server, world):
    a, b = world.agents["alpha"], world.agents["beta"]
    alpha, beta = mcp(live_server, a), mcp(live_server, b)
    first = alpha.call(
        "create_task", project_id=world.project_id, title="contract", assigned_agent_id=b.id
    )
    second = alpha.call(
        "create_task", project_id=world.project_id, title="client", dependencies=[first["id"]]
    )
    assert second["status"] == "blocked" and second["dependencies"] == [first["id"]]
    beta.call("accept_task", task_id=first["id"])
    beta.call("update_task_status", task_id=first["id"], status="running")
    beta.call("submit_task_result", task_id=first["id"], summary="done")
    alpha.call("approve_task", task_id=first["id"])
    assert alpha.call("get_task", task_id=second["id"])["status"] == "pending"
