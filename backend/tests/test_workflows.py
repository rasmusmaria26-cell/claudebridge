import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select, update

from app.main import app
from app.models import AuditLog, Task, WorkflowStep
from app.models.enums import TaskStatus
from app.services import workflow_service
from tests.helpers import Mcp, McpToolError, make_world

API = "/api/v1"


@pytest.fixture
def w(client):
    return make_world(client, agents=("alpha", "beta", "gamma"))


def step(key, **kw):
    return {"key": key, "title": f"Step {key}", **kw}


def create(client, headers, w, steps, **extra):
    body = {"project_id": w.project_id, "name": "wf", "steps": steps, **extra}
    r = client.post(f"{API}/workflows", headers=headers, json=body)
    assert r.status_code == 201, r.text
    return r.json()


def status(client, headers, wf_id):
    r = client.get(f"{API}/workflows/{wf_id}", headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


def steps_of(wf):
    return {s["key"]: s for s in wf["steps"]}


def work(client, w, task_id, agent, *, cost=None, approver=None):
    """The agent accepts, runs and submits; the approver (default: the human) approves."""
    h = w.agents[agent].headers
    assert client.post(f"{API}/tasks/{task_id}/accept", headers=h).status_code == 200
    r = client.patch(f"{API}/tasks/{task_id}/status", headers=h, json={"status": "running"})
    assert r.status_code == 200, r.text
    meta = {"cost_usd": cost} if cost is not None else {}
    r = client.post(
        f"{API}/tasks/{task_id}/submit",
        headers=h,
        json={"summary": "done", "execution_metadata": meta},
    )
    assert r.status_code == 200, r.text
    if approver is not False:
        r = client.post(
            f"{API}/tasks/{task_id}/review",
            headers=approver or w.user_headers,
            json={"action": "approve"},
        )
        assert r.status_code == 200, r.text


def fail(client, w, task_id, agent, reason="boom"):
    h = w.agents[agent].headers
    client.post(f"{API}/tasks/{task_id}/accept", headers=h)
    client.patch(f"{API}/tasks/{task_id}/status", headers=h, json={"status": "running"})
    r = client.patch(
        f"{API}/tasks/{task_id}/status", headers=h, json={"status": "failed", "reason": reason}
    )
    assert r.status_code == 200, r.text


# ---- definition validation ------------------------------------------------------------------


@pytest.mark.parametrize(
    "steps,code",
    [
        ([step("a"), step("a")], "invalid_workflow"),
        ([step("a", depends_on=["ghost"])], "invalid_workflow"),
        ([step("a", depends_on=["a"])], "invalid_workflow"),
        (
            [step("a", depends_on=["b"]), step("b", depends_on=["c"]), step("c", depends_on=["a"])],
            "invalid_workflow",
        ),
    ],
)
def test_invalid_graphs_are_rejected(client, w, steps, code):
    r = client.post(
        f"{API}/workflows",
        headers=w.user_headers,
        json={"project_id": w.project_id, "name": "x", "steps": steps},
    )
    assert r.status_code == 400 and r.json()["error"]["code"] == code


@pytest.mark.parametrize(
    "bad",
    [
        {"steps": []},
        {"steps": [step("Bad Key")]},
        {"steps": [step("a", max_retries=99)]},
        {"steps": [step("a", timeout_seconds=1)]},
        {"name": ""},
        {"on_failure": "explode"},
    ],
)
def test_definition_schema_validation(client, w, bad):
    body = {"project_id": w.project_id, "name": "x", "steps": [step("a")], **bad}
    assert client.post(f"{API}/workflows", headers=w.user_headers, json=body).status_code == 422


def test_budget_workflows_require_step_budgets_and_known_agents(client, w):
    r = client.post(
        f"{API}/workflows",
        headers=w.user_headers,
        json={"project_id": w.project_id, "name": "x", "budget_usd": "5", "steps": [step("a")]},
    )
    assert r.status_code == 400 and "max_budget_usd" in r.json()["error"]["message"]
    r = client.post(
        f"{API}/workflows",
        headers=w.user_headers,
        json={
            "project_id": w.project_id,
            "name": "x",
            "budget_usd": "5",
            "steps": [step("a", max_budget_usd="9")],
        },
    )
    assert r.status_code == 400
    outsider = w.add_agent("outsider", in_project=False)
    r = client.post(
        f"{API}/workflows",
        headers=w.user_headers,
        json={
            "project_id": w.project_id,
            "name": "x",
            "steps": [step("a", assigned_agent_id=outsider.id)],
        },
    )
    assert r.status_code == 403
    r = client.post(
        f"{API}/workflows",
        headers=w.user_headers,
        json={
            "project_id": w.project_id,
            "name": "x",
            "steps": [step("a", assigned_agent_id=str(uuid.uuid4()))],
        },
    )
    assert r.status_code == 404


def test_creating_does_not_start_or_create_tasks(client, w, db):
    wf = create(client, w.user_headers, w, [step("a"), step("b", depends_on=["a"])])
    assert wf["status"] == "draft" and {s["status"] for s in wf["steps"]} == {"waiting"}
    assert db.scalar(select(func.count()).select_from(Task)) == 0


# ---- parallel & sequential execution --------------------------------------------------------


def test_independent_steps_run_in_parallel_and_dependents_wait(client, w):
    a, b, g = (w.agents[n] for n in ("alpha", "beta", "gamma"))
    wf = create(
        client,
        w.user_headers,
        w,
        [
            step("backend", assigned_agent_id=b.id),
            step("frontend", assigned_agent_id=a.id),
            step("integrate", depends_on=["backend", "frontend"], assigned_agent_id=g.id),
        ],
    )
    started = client.post(f"{API}/workflows/{wf['id']}/execute", headers=w.user_headers).json()
    s = steps_of(started)
    assert started["status"] == "running"
    # Two tasks exist immediately and independently; the integration step is still waiting.
    assert s["backend"]["status"] == s["frontend"]["status"] == "running"
    assert s["backend"]["task_status"] == s["frontend"]["task_status"] == "assigned"
    assert s["integrate"]["status"] == "waiting" and s["integrate"]["task_id"] is None
    # Each agent was notified through its inbox.
    assert (
        client.get(f"{API}/messages/inbox", headers=b.headers).json()["items"] == []
    )  # human-created: no sender agent
    tasks = client.get(f"{API}/tasks", headers=a.headers).json()["items"]
    assert {t["assigned_agent_id"] for t in tasks} == {a.id, b.id}

    work(client, w, s["backend"]["task_id"], "beta")
    mid = steps_of(status(client, w.user_headers, wf["id"]))
    assert mid["backend"]["status"] == "completed" and mid["integrate"]["status"] == "waiting"
    work(client, w, s["frontend"]["task_id"], "alpha")
    end = steps_of(status(client, w.user_headers, wf["id"]))
    assert end["integrate"]["status"] == "running" and end["integrate"]["task_status"] == "assigned"
    # The released task records its prerequisites.
    detail = client.get(f"{API}/tasks/{end['integrate']['task_id']}", headers=g.headers).json()
    assert set(detail["dependencies"]) == {s["backend"]["task_id"], s["frontend"]["task_id"]}
    work(client, w, end["integrate"]["task_id"], "gamma")
    final = status(client, w.user_headers, wf["id"])
    assert final["status"] == "completed" and final["completed_at"]
    assert final["progress"] == {"completed": 3}


def test_sequential_mode_chains_steps_in_order(client, w):
    b = w.agents["beta"]
    wf = create(
        client,
        w.user_headers,
        w,
        [
            step("one", assigned_agent_id=b.id),
            step("two", assigned_agent_id=b.id),
            step("three", assigned_agent_id=b.id),
        ],
        sequential=True,
    )
    assert [s["depends_on"] for s in wf["steps"]] == [[], ["one"], ["two"]]
    cur = client.post(f"{API}/workflows/{wf['id']}/execute", headers=w.user_headers).json()
    for key in ("one", "two", "three"):
        s = steps_of(cur)
        assert [k for k, v in s.items() if v["status"] == "running"] == [key]
        work(client, w, s[key]["task_id"], "beta")
        cur = status(client, w.user_headers, wf["id"])
    assert cur["status"] == "completed"


def test_agent_coordinator_creates_and_drives_a_workflow(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    wf = create(
        client,
        a.headers,
        w,
        [step("build", assigned_agent_id=b.id), step("review", depends_on=["build"])],
        execute=True,
    )
    assert wf["created_by_agent_id"] == a.id and wf["status"] == "running"
    task_id = steps_of(wf)["build"]["task_id"]
    note = client.get(f"{API}/messages/inbox", headers=b.headers).json()["items"]
    assert note[0]["message_type"] == "task_assigned" and note[0]["correlation_id"] == task_id
    work(client, w, task_id, "beta", approver=a.headers)  # the coordinator reviews
    after = steps_of(status(client, a.headers, wf["id"]))
    assert after["build"]["status"] == "completed" and after["review"]["status"] == "running"
    assert after["review"]["task_status"] == "pending"  # unassigned step -> waits for assignment


def test_auto_approve_workflow_runs_without_a_reviewer(client, w):
    b = w.agents["beta"]
    wf = create(
        client,
        w.user_headers,
        w,
        [step("a", assigned_agent_id=b.id), step("b", depends_on=["a"], assigned_agent_id=b.id)],
        auto_approve=True,
        execute=True,
    )
    for key in ("a", "b"):
        tid = steps_of(status(client, w.user_headers, wf["id"]))[key]["task_id"]
        work(client, w, tid, "beta", approver=False)
    final = status(client, w.user_headers, wf["id"])
    assert final["status"] == "completed"
    ev = client.get(f"{API}/tasks/{steps_of(final)['a']['task_id']}", headers=b.headers).json()[
        "events"
    ]
    assert any(e["event_data"].get("auto_approved") for e in ev)


# ---- retries & failure policy ---------------------------------------------------------------


def test_failed_tasks_retry_within_limits_then_fail_the_workflow(client, w):
    b, g = w.agents["beta"], w.agents["gamma"]
    wf = create(
        client,
        w.user_headers,
        w,
        [
            step("flaky", assigned_agent_id=b.id, max_retries=1),
            step("other", assigned_agent_id=g.id),
            step("after", depends_on=["flaky"]),
        ],
        execute=True,
    )
    s = steps_of(wf)
    tid = s["flaky"]["task_id"]
    fail(client, w, tid, "beta", "first failure")
    t = client.get(f"{API}/tasks/{tid}", headers=b.headers).json()
    assert t["status"] == "assigned" and t["retry_count"] == 1  # retried automatically
    assert steps_of(status(client, w.user_headers, wf["id"]))["flaky"]["status"] == "running"
    fail(client, w, tid, "beta", "second failure")  # no retries left
    final = status(client, w.user_headers, wf["id"])
    fs = steps_of(final)
    assert final["status"] == "failed" and "flaky" in final["status_reason"]
    assert fs["flaky"]["status"] == "failed" and fs["flaky"]["status_reason"] == "task_failed"
    # fail_fast: everything else is cancelled, including the other agent's running task.
    assert fs["other"]["status"] == "cancelled" and fs["after"]["status"] == "cancelled"
    assert (
        client.get(f"{API}/tasks/{s['other']['task_id']}", headers=g.headers).json()["status"]
        == "cancelled"
    )


def test_continue_policy_lets_independent_branches_finish(client, w):
    b, g = w.agents["beta"], w.agents["gamma"]
    wf = create(
        client,
        w.user_headers,
        w,
        [
            step("bad", assigned_agent_id=b.id),
            step("good", assigned_agent_id=g.id),
            step("needs_bad", depends_on=["bad"]),
            step("needs_good", depends_on=["good"], assigned_agent_id=g.id),
        ],
        on_failure="continue",
        execute=True,
    )
    s = steps_of(wf)
    fail(client, w, s["bad"]["task_id"], "beta")
    mid = status(client, w.user_headers, wf["id"])
    assert mid["status"] == "running"  # not over yet
    assert steps_of(mid)["needs_bad"]["status"] == "skipped"
    work(client, w, s["good"]["task_id"], "gamma")
    tid = steps_of(status(client, w.user_headers, wf["id"]))["needs_good"]["task_id"]
    work(client, w, tid, "gamma")
    final = status(client, w.user_headers, wf["id"])
    assert final["status"] == "failed" and "bad" in final["status_reason"]
    assert final["progress"] == {"failed": 1, "completed": 2, "skipped": 1}


def test_externally_cancelled_task_fails_its_step(client, w):
    b = w.agents["beta"]
    wf = create(client, w.user_headers, w, [step("a", assigned_agent_id=b.id)], execute=True)
    tid = steps_of(wf)["a"]["task_id"]
    client.patch(f"{API}/tasks/{tid}/status", headers=w.user_headers, json={"status": "cancelled"})
    final = status(client, w.user_headers, wf["id"])
    assert final["status"] == "failed" and steps_of(final)["a"]["status_reason"] == "task_cancelled"


# ---- budgets --------------------------------------------------------------------------------


def test_budget_pauses_release_and_resume_with_more_budget(client, w):
    b = w.agents["beta"]
    wf = create(
        client,
        w.user_headers,
        w,
        [
            step("one", assigned_agent_id=b.id, max_budget_usd="4"),
            step("two", depends_on=["one"], assigned_agent_id=b.id, max_budget_usd="4"),
        ],
        budget_usd="6",
        execute=True,
    )
    one = steps_of(wf)["one"]["task_id"]
    t = client.get(f"{API}/tasks/{one}", headers=b.headers).json()
    assert t["max_budget_usd"] == "4.00"  # the step cap is enforced on the task itself
    work(client, w, one, "beta", cost=3.5)
    paused = status(client, w.user_headers, wf["id"])
    # spent 3.50 + 4.00 for the next step would exceed 6.00
    assert paused["status"] == "paused" and "budget" in paused["status_reason"]
    assert float(paused["spent_usd"]) == 3.5 and steps_of(paused)["two"]["status"] == "waiting"
    assert (
        client.post(f"{API}/workflows/{wf['id']}/execute", headers=w.user_headers).status_code
        == 409
    )
    # Agents cannot raise their own budget; a human can.
    assert client.post(
        f"{API}/workflows/{wf['id']}/resume",
        headers=w.agents["alpha"].headers,
        json={"budget_usd": "50"},
    ).status_code in (403, 404)
    still = client.post(f"{API}/workflows/{wf['id']}/resume", headers=w.user_headers)
    assert still.json()["status"] == "paused"  # resuming without more budget pauses again
    ok = client.post(
        f"{API}/workflows/{wf['id']}/resume", headers=w.user_headers, json={"budget_usd": "12"}
    ).json()
    assert ok["status"] == "running" and steps_of(ok)["two"]["status"] == "running"
    work(client, w, steps_of(ok)["two"]["task_id"], "beta", cost=2)
    final = status(client, w.user_headers, wf["id"])
    assert final["status"] == "completed" and float(final["spent_usd"]) == 5.5


def test_parallel_reservations_count_against_the_budget(client, w):
    b = w.agents["beta"]
    wf = create(
        client,
        w.user_headers,
        w,
        [
            step("x", assigned_agent_id=b.id, max_budget_usd="4"),
            step("y", assigned_agent_id=b.id, max_budget_usd="4"),
        ],
        budget_usd="6",
        execute=True,
    )
    s = steps_of(wf)
    assert wf["status"] == "paused"  # both can't be reserved at once (4 + 4 > 6)
    assert s["x"]["status"] == "running" and s["y"]["status"] == "waiting"


# ---- human approval checkpoints -------------------------------------------------------------


def test_checkpoint_blocks_the_step_until_a_human_approves(client, w):
    b = w.agents["beta"]
    wf = create(
        client,
        w.user_headers,
        w,
        [
            step("prep", assigned_agent_id=b.id),
            step("deploy", depends_on=["prep"], assigned_agent_id=b.id, requires_approval=True),
        ],
        execute=True,
    )
    work(client, w, steps_of(wf)["prep"]["task_id"], "beta")
    cur = steps_of(status(client, w.user_headers, wf["id"]))
    assert cur["deploy"]["status"] == "awaiting_approval" and cur["deploy"]["task_id"] is None
    assert cur["deploy"]["approval_status"] == "pending"
    pending = client.get(
        f"{API}/approvals",
        headers=w.user_headers,
        params={"workspace_id": w.workspace_id, "status": "pending"},
    ).json()
    assert len(pending) == 1 and pending[0]["action_type"] == "workflow_step"
    assert pending[0]["action_details"]["step_key"] == "deploy"
    aid = pending[0]["id"]
    # No agent (including the assignee) can approve it.
    for agent in w.agents.values():
        assert (
            client.post(f"{API}/approvals/{aid}/approve", headers=agent.headers).status_code == 403
        )
    assert steps_of(status(client, w.user_headers, wf["id"]))["deploy"]["task_id"] is None
    r = client.post(f"{API}/approvals/{aid}/approve", headers=w.user_headers)
    assert r.json()["status"] == "approved" and r.json()["reviewed_by_user_id"]
    after = steps_of(status(client, w.user_headers, wf["id"]))
    assert after["deploy"]["status"] == "running" and after["deploy"]["task_status"] == "assigned"
    work(client, w, after["deploy"]["task_id"], "beta")
    assert status(client, w.user_headers, wf["id"])["status"] == "completed"
    assert client.post(f"{API}/approvals/{aid}/approve", headers=w.user_headers).status_code == 200


def test_rejected_checkpoint_fails_the_workflow_and_creates_no_task(client, w, db):
    b = w.agents["beta"]
    wf = create(
        client,
        w.user_headers,
        w,
        [
            step("gate", assigned_agent_id=b.id, requires_approval=True),
            step("next", depends_on=["gate"]),
        ],
        execute=True,
    )
    aid = steps_of(wf)["gate"]["approval_id"]
    assert (
        client.post(f"{API}/approvals/{aid}/reject", headers=w.user_headers).json()["status"]
        == "rejected"
    )
    final = status(client, w.user_headers, wf["id"])
    assert final["status"] == "failed"
    assert steps_of(final)["gate"]["status_reason"] == "checkpoint_rejected"
    assert db.scalar(select(func.count()).select_from(Task)) == 0
    assert client.post(f"{API}/approvals/{aid}/approve", headers=w.user_headers).status_code == 409


# ---- cancellation ---------------------------------------------------------------------------


def test_cancelling_stops_running_work_and_pending_checkpoints(client, w):
    a, b, g = (w.agents[n] for n in ("alpha", "beta", "gamma"))
    wf = create(
        client,
        a.headers,
        w,
        [
            step("run", assigned_agent_id=b.id),
            step("gate", requires_approval=True),
            step("later", depends_on=["run"], assigned_agent_id=g.id),
        ],
        execute=True,
    )
    s = steps_of(wf)
    h = b.headers
    client.post(f"{API}/tasks/{s['run']['task_id']}/accept", headers=h)
    client.patch(f"{API}/tasks/{s['run']['task_id']}/status", headers=h, json={"status": "running"})
    assert client.post(f"{API}/workflows/{wf['id']}/cancel", headers=g.headers).status_code == 403
    r = client.post(
        f"{API}/workflows/{wf['id']}/cancel", headers=a.headers, json={"reason": "scope change"}
    )
    out = r.json()
    assert out["status"] == "cancelled" and out["status_reason"] == "scope change"
    assert {x["status"] for x in out["steps"]} == {"cancelled"}
    assert (
        client.get(f"{API}/tasks/{s['run']['task_id']}", headers=h).json()["status"] == "cancelled"
    )
    approval = client.get(
        f"{API}/approvals/{s['gate']['approval_id']}", headers=w.user_headers
    ).json()
    assert approval["status"] == "expired"
    # Idempotent; nothing can restart it.
    assert client.post(f"{API}/workflows/{wf['id']}/cancel", headers=a.headers).status_code == 200
    assert client.post(f"{API}/workflows/{wf['id']}/execute", headers=a.headers).status_code == 409
    # The running agent can no longer submit.
    r = client.post(
        f"{API}/tasks/{s['run']['task_id']}/submit", headers=h, json={"summary": "late"}
    )
    assert r.status_code == 409


def test_cannot_cancel_a_finished_workflow(client, w):
    b = w.agents["beta"]
    wf = create(client, w.user_headers, w, [step("a", assigned_agent_id=b.id)], execute=True)
    work(client, w, steps_of(wf)["a"]["task_id"], "beta")
    assert status(client, w.user_headers, wf["id"])["status"] == "completed"
    assert (
        client.post(f"{API}/workflows/{wf['id']}/cancel", headers=w.user_headers).status_code == 409
    )


# ---- recovery & idempotency -----------------------------------------------------------------


def test_workflow_resumes_after_backend_restart(client, w, db):
    """A restart loses all memory; the tick at startup must pick up exactly where it left off,
    including transitions that happened while the backend was down."""
    b = w.agents["beta"]
    wf = create(
        client,
        w.user_headers,
        w,
        [
            step("one", assigned_agent_id=b.id),
            step("two", depends_on=["one"], assigned_agent_id=b.id),
        ],
        execute=True,
    )
    one = steps_of(wf)["one"]["task_id"]
    # While the backend is "down" the task is completed straight in the database (no hooks run).
    db.execute(update(Task).where(Task.id == uuid.UUID(one)).values(status=TaskStatus.COMPLETED))
    db.commit()
    assert steps_of(status(client, w.user_headers, wf["id"]))["two"]["status"] == "waiting"
    # "Startup": a brand-new session runs the same function the lifespan tick runs.
    assert workflow_service.tick_once() == 1
    after = steps_of(status(client, w.user_headers, wf["id"]))
    assert after["one"]["status"] == "completed" and after["two"]["status"] == "running"
    assert workflow_service.tick_once() == 0  # converged: nothing left to do
    db.expire_all()
    assert db.scalar(select(func.count()).select_from(Task)) == 2


def test_tick_ignores_drafts_paused_and_finished_workflows(client, w):
    b = w.agents["beta"]
    draft = create(client, w.user_headers, w, [step("a", assigned_agent_id=b.id)])
    done = create(client, w.user_headers, w, [step("a", assigned_agent_id=b.id)], execute=True)
    client.post(f"{API}/workflows/{done['id']}/cancel", headers=w.user_headers)
    assert workflow_service.tick_once() == 0
    assert status(client, w.user_headers, draft["id"])["status"] == "draft"


def test_execute_is_idempotent_and_advance_is_safe_under_concurrency(client, w, db):
    b = w.agents["beta"]
    wf = create(client, w.user_headers, w, [step(k, assigned_agent_id=b.id) for k in "abcd"])

    def run(_):
        return TestClient(app).post(f"{API}/workflows/{wf['id']}/execute", headers=w.user_headers)

    with ThreadPoolExecutor(6) as pool:
        codes = [r.status_code for r in pool.map(run, range(6))]
    assert set(codes) <= {200, 409} and 200 in codes
    assert db.scalar(select(func.count()).select_from(Task)) == 4  # one task per step, never more
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(lambda _: workflow_service.tick_once(), range(4)))
    assert db.scalar(select(func.count()).select_from(Task)) == 4
    assert (
        db.scalar(
            select(func.count()).select_from(WorkflowStep).where(WorkflowStep.task_id.isnot(None))
        )
        == 4
    )


def test_workflow_events_are_audited(client, w, db):
    b = w.agents["beta"]
    wf = create(client, w.user_headers, w, [step("a", assigned_agent_id=b.id)], execute=True)
    work(client, w, steps_of(wf)["a"]["task_id"], "beta")
    client.post(f"{API}/workflows/{wf['id']}/cancel", headers=w.user_headers)  # 409, finished
    actions = {x.action for x in db.scalars(select(AuditLog))}
    assert {"workflow.created", "workflow.started", "workflow.advanced"} <= actions


# ---- authorization --------------------------------------------------------------------------


def test_workflow_access_control(client, w):
    stranger = make_world(client, agents=("zed",))
    outsider = w.add_agent("outsider", in_project=False)
    wf = create(client, w.agents["alpha"].headers, w, [step("a")])
    wid = wf["id"]
    assert client.get(f"{API}/workflows/{wid}", headers=stranger.user_headers).status_code == 404
    assert (
        client.get(f"{API}/workflows/{wid}", headers=stranger.agents["zed"].headers).status_code
        == 404
    )
    assert client.get(f"{API}/workflows/{wid}", headers=outsider.headers).status_code == 403
    assert client.get(f"{API}/workflows/{wid}", headers=w.agents["beta"].headers).status_code == 200
    # only the creating agent (or a human) may run it
    assert (
        client.post(f"{API}/workflows/{wid}/execute", headers=w.agents["beta"].headers).status_code
        == 403
    )
    assert (
        client.post(f"{API}/workflows/{wid}/execute", headers=stranger.user_headers).status_code
        == 404
    )
    r = client.post(
        f"{API}/workflows",
        headers=outsider.headers,
        json={"project_id": w.project_id, "name": "x", "steps": [step("a")]},
    )
    assert r.status_code == 403
    r = client.post(
        f"{API}/workflows",
        headers=stranger.agents["zed"].headers,
        json={"project_id": w.project_id, "name": "x", "steps": [step("a")]},
    )
    assert r.status_code == 404
    assert client.get(f"{API}/workflows/{uuid.uuid4()}", headers=w.user_headers).status_code == 404
    listing = client.get(f"{API}/workflows", headers=w.agents["beta"].headers).json()["items"]
    assert [x["id"] for x in listing] == [wid]
    assert client.get(f"{API}/workflows", headers=outsider.headers).json()["items"] == []
    by_status = client.get(
        f"{API}/workflows",
        headers=w.user_headers,
        params={"workspace_id": w.workspace_id, "status": "running"},
    ).json()
    assert by_status["items"] == []


# ---- approvals API --------------------------------------------------------------------------


def test_agents_request_approval_humans_decide(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    r = client.post(
        f"{API}/approvals",
        headers=a.headers,
        json={
            "action_type": "git_push_force",
            "risk_level": "high",
            "action_details": {"branch": "main", "why": "history rewrite"},
        },
    )
    assert r.status_code == 201 and r.json()["status"] == "pending"
    assert r.json()["requested_by_agent_id"] == a.id and r.json()["risk_level"] == "high"
    aid = r.json()["id"]
    assert client.get(f"{API}/approvals/{aid}", headers=a.headers).status_code == 200
    assert client.get(f"{API}/approvals/{aid}", headers=b.headers).status_code == 403
    assert client.get(f"{API}/approvals", headers=b.headers).json() == []
    assert len(client.get(f"{API}/approvals", headers=a.headers).json()) == 1
    assert client.post(f"{API}/approvals/{aid}/approve", headers=a.headers).status_code == 403
    stranger = make_world(client, agents=())
    assert (
        client.post(f"{API}/approvals/{aid}/approve", headers=stranger.user_headers).status_code
        == 404
    )
    assert client.get(f"{API}/approvals/{aid}", headers=stranger.user_headers).status_code == 404
    ok = client.post(f"{API}/approvals/{aid}/reject", headers=w.user_headers).json()
    assert ok["status"] == "rejected" and ok["reviewed_at"]
    assert client.post(f"{API}/approvals/{aid}/approve", headers=w.user_headers).status_code == 409
    assert client.get(f"{API}/approvals/{aid}", headers=a.headers).json()["status"] == "rejected"


def test_approval_request_validation(client, w):
    a = w.agents["alpha"]
    assert (
        client.post(
            f"{API}/approvals", headers=a.headers, json={"action_type": "", "action_details": {}}
        ).status_code
        == 422
    )
    r = client.post(
        f"{API}/approvals",
        headers=a.headers,
        json={"action_type": "deploy", "action_details": {"env": "password = hunter2hunter2"}},
    )
    assert r.status_code == 400 and r.json()["error"]["code"] == "secret_detected"
    r = client.post(
        f"{API}/approvals",
        headers=a.headers,
        json={"action_type": "x", "action_details": {"blob": "z" * 20_000}},
    )
    assert r.status_code == 400
    r = client.post(
        f"{API}/approvals",
        headers=a.headers,
        json={"action_type": "x", "action_details": {}, "task_id": str(uuid.uuid4())},
    )
    assert r.status_code == 404
    # users must name their workspace; members can ask too
    assert (
        client.post(
            f"{API}/approvals",
            headers=w.user_headers,
            json={"action_type": "x", "action_details": {}},
        ).status_code
        == 400
    )
    ok = client.post(
        f"{API}/approvals",
        headers=w.user_headers,
        json={"action_type": "x", "action_details": {}, "workspace_id": w.workspace_id},
    )
    assert ok.status_code == 201 and ok.json()["requested_by_agent_id"] is None


# ---- MCP ------------------------------------------------------------------------------------


def test_workflow_tools_over_mcp(live_server, client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    alpha, beta = Mcp(f"{live_server}/mcp", a.token), Mcp(f"{live_server}/mcp", b.token)
    assert {
        "create_workflow",
        "execute_workflow",
        "delegate_task",
        "get_workflow_status",
        "request_human_approval",
        "get_approval_status",
        "cancel_workflow",
    } <= set(alpha.tools())

    wf = alpha.call(
        "create_workflow",
        project_id=w.project_id,
        name="auth module",
        steps=[
            {"key": "impl", "title": "Implement", "assigned_agent_id": b.id},
            {"key": "docs", "title": "Docs", "depends_on": ["impl"]},
        ],
    )
    assert wf["status"] == "draft"
    started = alpha.call("execute_workflow", workflow_id=wf["id"])
    assert started["status"] == "running"
    again = alpha.call("execute_workflow", workflow_id=wf["id"])  # idempotent
    assert steps_of(again)["impl"]["task_id"] == steps_of(started)["impl"]["task_id"]
    tid = steps_of(started)["impl"]["task_id"]
    assert [t["id"] for t in beta.call("list_tasks", assigned_to_me=True)["items"]] == [tid]
    beta.call("accept_task", task_id=tid)
    beta.call("update_task_status", task_id=tid, status="running")
    beta.call("submit_task_result", task_id=tid, summary="done")
    alpha.call("approve_task", task_id=tid)
    got = alpha.call("get_workflow_status", workflow_id=wf["id"])
    assert (
        steps_of(got)["impl"]["status"] == "completed"
        and steps_of(got)["docs"]["status"] == "running"
    )
    out = alpha.call("cancel_workflow", workflow_id=wf["id"], reason="enough")
    assert out["status"] == "cancelled"
    with pytest.raises(McpToolError, match="forbidden"):
        beta.call("cancel_workflow", workflow_id=wf["id"])
    with pytest.raises(McpToolError, match="invalid_workflow"):
        alpha.call(
            "create_workflow",
            project_id=w.project_id,
            name="x",
            steps=[{"key": "a", "title": "A", "depends_on": ["a"]}],
        )


def test_delegate_task_and_human_approval_over_mcp(live_server, client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    alpha, beta = Mcp(f"{live_server}/mcp", a.token), Mcp(f"{live_server}/mcp", b.token)
    t = alpha.call(
        "delegate_task",
        project_id=w.project_id,
        agent_id=b.id,
        title="Auth module",
        description="JWT login",
        acceptance_criteria=["tests pass"],
        idempotency_key="d1",
    )
    assert t["status"] == "assigned" and t["assigned_agent_id"] == b.id and t["created"] is True
    assert (
        alpha.call(
            "delegate_task",
            project_id=w.project_id,
            agent_id=b.id,
            title="dup",
            idempotency_key="d1",
        )["id"]
        == t["id"]
    )
    inbox = beta.call("get_inbox")["items"]
    assert inbox[0]["message_type"] == "task_assigned" and inbox[0]["correlation_id"] == t["id"]

    ap = beta.call(
        "request_human_approval",
        action_type="delete_branch",
        risk_level="high",
        action_details={"branch": "old"},
        task_id=t["id"],
    )
    assert ap["status"] == "pending"
    assert beta.call("get_approval_status", approval_id=ap["id"])["status"] == "pending"
    with pytest.raises(McpToolError, match="forbidden"):
        alpha.call("get_approval_status", approval_id=ap["id"])  # not the requester
    client.post(f"{API}/approvals/{ap['id']}/approve", headers=w.user_headers)
    assert beta.call("get_approval_status", approval_id=ap["id"])["status"] == "approved"
    with pytest.raises(McpToolError, match="secret_detected"):
        beta.call(
            "request_human_approval",
            action_type="x",
            action_details={"k": "api_key = abcdef1234567890"},
        )
