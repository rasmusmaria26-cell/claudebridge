import itertools
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.core import task_engine
from app.main import app
from app.models import AuditLog, Project, Task, TaskDependency
from app.models.enums import TaskStatus
from app.utils.errors import AppError, ConflictError
from tests.helpers import make_world

API = "/api/v1"
S = TaskStatus


@pytest.fixture
def w(client):
    return make_world(client, agents=("alpha", "beta", "gamma"))


def new_task(client, creator_headers, w, **extra):
    body = {"project_id": w.project_id, "title": "Build auth", **extra}
    r = client.post(f"{API}/tasks", headers=creator_headers, json=body)
    assert r.status_code in (200, 201), r.text
    return r.json()


def act(client, headers, task_id, endpoint, /, **body):
    return client.post(f"{API}/tasks/{task_id}/{endpoint}", headers=headers, json=body or None)


def to_running(client, w, task_id, assignee="beta"):
    h = w.agents[assignee].headers
    assert act(client, h, task_id, "accept").status_code == 200
    r = client.patch(f"{API}/tasks/{task_id}/status", headers=h, json={"status": "running"})
    assert r.status_code == 200, r.text


def submit(client, w, task_id, assignee="beta", **over):
    body = {
        "summary": "implemented",
        "branch": "agent/beta/auth",
        "commit_hash": "abc1234def",
        "tests": {"passed": 12, "failed": 0},
        **over,
    }
    return act(client, w.agents[assignee].headers, task_id, "submit", **body)


def status_of(client, headers, task_id):
    return client.get(f"{API}/tasks/{task_id}", headers=headers).json()["status"]


# ---- the headline scenario ------------------------------------------------------------------


def test_alpha_delegates_beta_executes_alpha_reviews(client, db):
    w = make_world(client)
    a, b = w.agents["alpha"], w.agents["beta"]
    t = new_task(
        client,
        a.headers,
        w,
        description="Implement login",
        acceptance_criteria=["login works", {"type": "tests", "min": 10}],
        priority="high",
        timeout_seconds=600,
        max_turns=15,
        max_budget_usd="2.50",
        assigned_agent_id=b.id,
    )
    tid = t["id"]
    assert t["status"] == "assigned" and t["assigned_agent_id"] == b.id
    assert t["created_by_agent_id"] == a.id and t["max_budget_usd"] == "2.50"

    # Beta is notified through its inbox (the message references the task, it doesn't copy it).
    inbox = client.get(f"{API}/messages/inbox", headers=b.headers).json()["items"]
    assert inbox[0]["message_type"] == "task_assigned"
    assert inbox[0]["correlation_id"] == tid and inbox[0]["sender_agent_id"] == a.id

    assert act(client, b.headers, tid, "accept").json()["status"] == "accepted"
    r = client.patch(f"{API}/tasks/{tid}/status", headers=b.headers, json={"status": "running"})
    assert r.json()["status"] == "running" and r.json()["started_at"]

    r = submit(client, w, tid)
    assert r.status_code == 200
    assert r.json()["git_branch"] == "agent/beta/auth" and r.json()["test_results"]["passed"] == 12

    # Alpha is notified and retrieves the evidence.
    note = client.get(f"{API}/messages/inbox", headers=a.headers).json()["items"][0]
    assert note["message_type"] == "task_submitted"
    detail = client.get(f"{API}/tasks/{tid}", headers=a.headers).json()
    assert detail["status"] == "submitted" and detail["results"][0]["git_commit"] == "abc1234def"

    assert (
        act(client, a.headers, tid, "review", action="request_review").json()["status"]
        == "reviewing"
    )
    done = act(client, a.headers, tid, "review", action="approve", reason="looks good").json()
    assert done["status"] == "completed" and done["completed_at"]

    events = client.get(f"{API}/tasks/{tid}", headers=a.headers).json()["events"]
    path = [e["event_data"]["to"] for e in events if e["event_type"] == "status_changed"]
    assert path == ["assigned", "accepted", "running", "submitted", "reviewing", "completed"]
    actions = {x.action for x in db.scalars(select(AuditLog))}
    assert {
        "task.created",
        "task.assigned",
        "task.accepted",
        "task.submitted",
        "task.approved",
    } <= actions


# ---- state machine --------------------------------------------------------------------------


def test_every_illegal_transition_is_rejected_and_legal_ones_allowed(db, client):
    w = make_world(client, agents=())
    task = Task(project_id=uuid.UUID(w.project_id), title="t")
    db.add(task)
    db.flush()
    for src, dst in itertools.product(S, S):
        task.status = src
        legal = dst in task_engine.TRANSITIONS[src]
        if legal:
            task_engine.transition(db, task, dst)
            assert task.status == dst
        else:
            with pytest.raises(ConflictError) as exc:
                task_engine.transition(db, task, dst)
            assert exc.value.code == "invalid_transition" and task.status == src
    for terminal in (S.COMPLETED, S.CANCELLED):
        assert task_engine.TRANSITIONS[terminal] == frozenset()


def test_rest_rejects_invalid_transitions(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    tid = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    # assigned -> submitted is not allowed (must be accepted/running first)
    assert submit(client, w, tid).status_code == 409
    # assigned -> failed is not allowed either
    r = client.patch(
        f"{API}/tasks/{tid}/status", headers=b.headers, json={"status": "failed", "reason": "x"}
    )
    assert r.status_code == 409 and r.json()["error"]["code"] == "invalid_transition"
    # cannot approve something that was never submitted
    assert act(client, a.headers, tid, "review", action="approve").status_code == 409
    # terminal states are final
    assert act(client, a.headers, tid, "review", action="approve").status_code == 409
    client.patch(f"{API}/tasks/{tid}/status", headers=a.headers, json={"status": "cancelled"})
    assert act(client, b.headers, tid, "accept").status_code == 409
    r = client.patch(f"{API}/tasks/{tid}/status", headers=a.headers, json={"status": "pending"})
    assert r.status_code in (403, 409)
    assert status_of(client, a.headers, tid) == "cancelled"


# ---- authorization --------------------------------------------------------------------------


def test_only_the_assignee_may_accept_run_and_submit(client, w):
    a, b, g = w.agents["alpha"], w.agents["beta"], w.agents["gamma"]
    tid = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    assert act(client, g.headers, tid, "accept").status_code == 403
    assert act(client, a.headers, tid, "accept").status_code == 403  # even the creator
    act(client, b.headers, tid, "accept")
    for h in (g.headers, a.headers):
        r = client.patch(f"{API}/tasks/{tid}/status", headers=h, json={"status": "running"})
        assert r.status_code == 403
    to_status = client.patch(
        f"{API}/tasks/{tid}/status", headers=b.headers, json={"status": "running"}
    )
    assert to_status.status_code == 200
    assert submit(client, w, tid, assignee="gamma").status_code == 403


def test_assignee_cannot_approve_own_work_and_outsiders_cannot_review(client, w):
    a, b, g = w.agents["alpha"], w.agents["beta"], w.agents["gamma"]
    tid = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    to_running(client, w, tid)
    submit(client, w, tid)
    assert act(client, b.headers, tid, "review", action="approve").status_code == 403
    assert act(client, g.headers, tid, "review", action="approve").status_code == 403
    assert act(client, g.headers, tid, "review", action="request_review").status_code == 403
    # Granting gamma the reviewer permission on the project lets it review.
    r = client.post(
        f"{API}/projects/{w.project_id}/agents",
        headers=w.user_headers,
        json={"agent_id": g.id, "permissions": {"can_review": True}},
    )
    assert r.status_code == 204
    assert act(client, g.headers, tid, "review", action="approve").json()["status"] == "completed"


def test_only_manager_can_assign_or_cancel(client, w):
    a, b, g = w.agents["alpha"], w.agents["beta"], w.agents["gamma"]
    tid = new_task(client, a.headers, w)["id"]
    assert act(client, g.headers, tid, "assign", agent_id=b.id).status_code == 403
    assert act(client, b.headers, tid, "assign", agent_id=b.id).status_code == 403
    r = client.patch(f"{API}/tasks/{tid}/status", headers=g.headers, json={"status": "cancelled"})
    assert r.status_code == 403
    assert act(client, a.headers, tid, "assign", agent_id=b.id).json()["status"] == "assigned"
    # a human workspace member may reassign and cancel
    assert (
        act(client, w.user_headers, tid, "assign", agent_id=g.id).json()["assigned_agent_id"]
        == g.id
    )
    r = client.patch(
        f"{API}/tasks/{tid}/status", headers=w.user_headers, json={"status": "cancelled"}
    )
    assert r.json()["status"] == "cancelled"


def test_assignee_must_belong_to_the_project(client, w):
    outsider = w.add_agent("outsider", in_project=False)
    tid = new_task(client, w.agents["alpha"].headers, w)["id"]
    r = act(client, w.agents["alpha"].headers, tid, "assign", agent_id=outsider.id)
    assert r.status_code == 403
    r = client.post(
        f"{API}/tasks",
        headers=w.agents["alpha"].headers,
        json={"project_id": w.project_id, "title": "x", "assigned_agent_id": outsider.id},
    )
    assert r.status_code == 403


def test_cross_workspace_and_non_member_access(client, w):
    other = make_world(client)
    tid = new_task(client, w.agents["alpha"].headers, w)["id"]
    assert client.get(f"{API}/tasks/{tid}", headers=other.agents["alpha"].headers).status_code in (
        403,
        404,
    )
    assert client.get(f"{API}/tasks/{tid}", headers=other.user_headers).status_code == 404
    r = client.post(
        f"{API}/tasks",
        headers=other.agents["alpha"].headers,
        json={"project_id": w.project_id, "title": "x"},
    )
    assert r.status_code == 404
    r = client.post(
        f"{API}/tasks", headers=other.user_headers, json={"project_id": w.project_id, "title": "x"}
    )
    assert r.status_code == 404
    loner = w.add_agent("loner", in_project=False)
    assert client.get(f"{API}/tasks/{tid}", headers=loner.headers).status_code == 403
    assert act(client, loner.headers, tid, "accept").status_code == 403
    assert client.get(f"{API}/tasks/{uuid.uuid4()}", headers=w.user_headers).status_code == 404


def test_humans_can_create_and_oversee_tasks(client, w):
    t = new_task(client, w.user_headers, w, assigned_agent_id=w.agents["beta"].id)
    assert t["created_by_user_id"] and t["created_by_agent_id"] is None
    to_running(client, w, t["id"])
    submit(client, w, t["id"])
    r = act(client, w.user_headers, t["id"], "review", action="approve")
    assert r.json()["status"] == "completed"


# ---- dependencies ---------------------------------------------------------------------------


def test_dependent_tasks_wait_until_prerequisite_is_approved(client, w):
    a, b, g = w.agents["alpha"], w.agents["beta"], w.agents["gamma"]
    contract = new_task(client, a.headers, w, title="API contract", assigned_agent_id=b.id)["id"]
    frontend = new_task(
        client, a.headers, w, title="Frontend", dependencies=[contract], assigned_agent_id=g.id
    )
    assert frontend["status"] == "blocked" and frontend["dependencies"] == [contract]
    fid = frontend["id"]
    # A blocked task cannot be started or submitted.
    assert act(client, g.headers, fid, "accept").status_code == 409
    to_running(client, w, contract)
    submit(client, w, contract)
    assert status_of(client, a.headers, fid) == "blocked"  # submitted is not complete
    act(client, a.headers, contract, "review", action="approve")
    assert status_of(client, a.headers, fid) == "assigned"  # released, keeps its assignee
    assert act(client, g.headers, fid, "accept").status_code == 200
    ev = client.get(f"{API}/tasks/{fid}", headers=a.headers).json()["events"]
    assert any(e["event_data"].get("reason") == "dependencies_completed" for e in ev)


def test_unassigned_dependent_returns_to_pending(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    first = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    second = new_task(client, a.headers, w, dependencies=[first])["id"]
    assert status_of(client, a.headers, second) == "blocked"
    to_running(client, w, first)
    submit(client, w, first)
    act(client, a.headers, first, "review", action="approve")
    assert status_of(client, a.headers, second) == "pending"


def test_fan_in_waits_for_all_prerequisites(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    p1 = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    p2 = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    child = new_task(client, a.headers, w, dependencies=[p1, p2])["id"]
    for p in (p1,):
        to_running(client, w, p)
        submit(client, w, p)
        act(client, a.headers, p, "review", action="approve")
    assert status_of(client, a.headers, child) == "blocked"
    to_running(client, w, p2)
    submit(client, w, p2)
    act(client, a.headers, p2, "review", action="approve")
    assert status_of(client, a.headers, child) == "pending"


def test_dependency_validation(client, db, w):
    a = w.agents["alpha"]
    t1 = new_task(client, a.headers, w)["id"]
    r = client.post(
        f"{API}/tasks",
        headers=a.headers,
        json={"project_id": w.project_id, "title": "x", "dependencies": [str(uuid.uuid4())]},
    )
    assert r.status_code == 404
    # cross-project dependency
    other_proj = client.post(
        f"{API}/projects",
        headers=w.user_headers,
        json={"workspace_id": w.workspace_id, "name": "second"},
    ).json()["id"]
    client.post(
        f"{API}/projects/{other_proj}/agents", headers=w.user_headers, json={"agent_id": a.id}
    )
    r = client.post(
        f"{API}/tasks",
        headers=a.headers,
        json={"project_id": other_proj, "title": "x", "dependencies": [t1]},
    )
    assert r.status_code == 404
    # engine-level cycle detection: A -> B -> C, then C -> A must be refused
    tasks = [Task(project_id=uuid.UUID(w.project_id), title=n) for n in "ABC"]
    db.add_all(tasks)
    db.flush()
    A, B, C = tasks
    task_engine.add_dependency(db, A, B)
    task_engine.add_dependency(db, B, C)
    with pytest.raises(AppError) as exc:
        task_engine.add_dependency(db, C, A)
    assert exc.value.code == "dependency_cycle"
    with pytest.raises(AppError):
        task_engine.add_dependency(db, A, A)
    task_engine.add_dependency(db, A, B)  # re-adding an existing edge is a no-op
    assert len(db.scalars(select(TaskDependency)).all()) == 2


# ---- rework, retries, cancellation ----------------------------------------------------------


def test_reject_requires_reason_returns_to_assignee_and_allows_resubmission(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    tid = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    to_running(client, w, tid)
    submit(client, w, tid)
    assert act(client, a.headers, tid, "review", action="reject").status_code == 400
    assert act(client, a.headers, tid, "review", action="reject", reason="  ").status_code in (
        400,
        422,
    )
    r = act(client, a.headers, tid, "review", action="reject", reason="missing tests")
    assert r.json()["status"] == "assigned"
    msg = [
        m
        for m in client.get(f"{API}/messages/inbox", headers=b.headers).json()["items"]
        if m["message_type"] == "task_rejected"
    ]
    assert msg and msg[0]["content"]["note"] == "missing tests"
    to_running(client, w, tid)
    assert submit(client, w, tid, summary="added tests", commit_hash="deadbee1").status_code == 200
    detail = client.get(f"{API}/tasks/{tid}", headers=a.headers).json()
    assert [r["result_summary"] for r in detail["results"]] == ["added tests", "implemented"]
    assert any(
        e["event_type"] == "rejected" and e["event_data"]["reason"] == "missing tests"
        for e in detail["events"]
    )
    assert act(client, a.headers, tid, "review", action="approve").json()["status"] == "completed"


def test_failure_needs_reason_and_retry_is_bounded(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    tid = new_task(client, a.headers, w, assigned_agent_id=b.id, max_retries=1)["id"]
    to_running(client, w, tid)
    bad = client.patch(f"{API}/tasks/{tid}/status", headers=b.headers, json={"status": "failed"})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "reason_required"
    ok = client.patch(
        f"{API}/tasks/{tid}/status",
        headers=b.headers,
        json={"status": "failed", "reason": "tests red"},
    )
    assert ok.json()["status"] == "failed" and ok.json()["completed_at"]
    assert act(client, b.headers, tid, "retry").status_code == 403  # only managers
    again = act(client, a.headers, tid, "retry").json()
    assert (
        again["status"] == "assigned"
        and again["retry_count"] == 1
        and again["completed_at"] is None
    )
    to_running(client, w, tid)
    client.patch(
        f"{API}/tasks/{tid}/status", headers=b.headers, json={"status": "failed", "reason": "again"}
    )
    r = act(client, a.headers, tid, "retry")
    assert r.status_code == 409 and r.json()["error"]["code"] == "retries_exhausted"


def test_cancelling_a_running_task(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    tid = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    to_running(client, w, tid)
    r = client.patch(f"{API}/tasks/{tid}/status", headers=a.headers, json={"status": "cancelled"})
    assert r.json()["status"] == "cancelled" and r.json()["completed_at"]
    assert submit(client, w, tid).status_code == 409


# ---- idempotency ----------------------------------------------------------------------------


def test_idempotent_create_accept_submit_and_approve(client, w, db):
    a, b = w.agents["alpha"], w.agents["beta"]
    first = client.post(
        f"{API}/tasks",
        headers=a.headers,
        json={"project_id": w.project_id, "title": "once", "idempotency_key": "k1"},
    )
    again = client.post(
        f"{API}/tasks",
        headers=a.headers,
        json={"project_id": w.project_id, "title": "once", "idempotency_key": "k1"},
    )
    assert first.status_code == 201 and again.status_code == 200
    assert first.json()["id"] == again.json()["id"]
    assert len(db.scalars(select(Task)).all()) == 1
    tid = first.json()["id"]
    act(client, a.headers, tid, "assign", agent_id=b.id)
    assert act(client, b.headers, tid, "accept").status_code == 200
    assert act(client, b.headers, tid, "accept").status_code == 200  # retry is harmless
    client.patch(f"{API}/tasks/{tid}/status", headers=b.headers, json={"status": "running"})
    client.patch(f"{API}/tasks/{tid}/status", headers=b.headers, json={"status": "running"})
    r1, r2 = submit(client, w, tid), submit(client, w, tid)
    assert r1.json()["id"] == r2.json()["id"]
    detail = client.get(f"{API}/tasks/{tid}", headers=a.headers).json()
    assert len(detail["results"]) == 1
    assert act(client, a.headers, tid, "review", action="approve").status_code == 200
    assert act(client, a.headers, tid, "review", action="approve").status_code == 200


# ---- validation -----------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad",
    [
        {"branch": "--upload-pack=evil"},
        {"branch": "feature/../../etc"},
        {"branch": "has space"},
        {"commit_hash": "not-hex!"},
        {"commit_hash": "abc"},
        {"summary": ""},
    ],
)
def test_submit_validation(client, w, bad):
    a, b = w.agents["alpha"], w.agents["beta"]
    tid = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    to_running(client, w, tid)
    assert submit(client, w, tid, **bad).status_code == 422
    assert status_of(client, a.headers, tid) == "running"


@pytest.mark.parametrize(
    "bad",
    [
        {"title": ""},
        {"max_budget_usd": "-1"},
        {"timeout_seconds": 1},
        {"max_turns": 0},
        {"priority": "whenever"},
        {"max_retries": 99},
        {"acceptance_criteria": "just text"},
    ],
)
def test_create_validation(client, w, bad):
    body = {"project_id": w.project_id, "title": "ok", **bad}
    assert (
        client.post(f"{API}/tasks", headers=w.agents["alpha"].headers, json=body).status_code == 422
    )


# ---- queries --------------------------------------------------------------------------------


def test_list_filters_pagination_and_agent_scoping(client, w, db):
    a, b = w.agents["alpha"], w.agents["beta"]
    ids = [new_task(client, a.headers, w, title=f"t{i}")["id"] for i in range(5)]
    act(client, a.headers, ids[0], "assign", agent_id=b.id)
    seen, cursor = [], None
    while True:
        params = {"limit": 2, **({"cursor": cursor} if cursor else {})}
        page = client.get(f"{API}/tasks", headers=a.headers, params=params).json()
        seen += [t["title"] for t in page["items"]]
        cursor = page["next_cursor"]
        if not cursor:
            break
    assert seen == ["t4", "t3", "t2", "t1", "t0"]  # newest first, no gaps
    only = client.get(f"{API}/tasks", headers=a.headers, params={"status": "assigned"}).json()
    assert [t["id"] for t in only["items"]] == [ids[0]]
    mine = client.get(f"{API}/tasks", headers=a.headers, params={"assigned_agent_id": b.id}).json()
    assert len(mine["items"]) == 1
    multi = client.get(
        f"{API}/tasks", headers=a.headers, params=[("status", "assigned"), ("status", "pending")]
    ).json()
    assert len(multi["items"]) == 5
    # A user sees tasks per workspace; an agent outside the project sees none.
    as_user = client.get(
        f"{API}/tasks", headers=w.user_headers, params={"workspace_id": w.workspace_id}
    ).json()
    assert len(as_user["items"]) == 5
    loner = w.add_agent("loner", in_project=False)
    assert client.get(f"{API}/tasks", headers=loner.headers).json()["items"] == []
    assert (
        client.get(f"{API}/tasks", headers=a.headers, params={"cursor": "zzz"}).status_code == 400
    )
    assert db.scalar(select(Project)) is not None


# ---- concurrency ----------------------------------------------------------------------------


def _client_call(fn):
    return fn(TestClient(app))  # no lifespan: each thread gets its own client


def test_concurrent_approve_and_cancel_have_exactly_one_winner(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    tid = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    to_running(client, w, tid)
    submit(client, w, tid)

    def approve(c):
        return act(c, a.headers, tid, "review", action="approve").status_code

    def cancel(c):
        return c.patch(
            f"{API}/tasks/{tid}/status", headers=a.headers, json={"status": "cancelled"}
        ).status_code

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(_client_call, [approve, cancel, approve, cancel]))
    final = status_of(client, a.headers, tid)
    assert final in ("completed", "cancelled")
    winners = [r for r in results if r == 200]
    losers = [r for r in results if r == 409]
    # Same-action retries are idempotent (200), the opposing action loses with 409.
    assert len(winners) + len(losers) == 4 and losers
    assert (final == "completed") == (results[0] == 200)


def test_concurrent_accepts_are_idempotent_and_assign_races_are_consistent(client, w):
    a, b, g = w.agents["alpha"], w.agents["beta"], w.agents["gamma"]
    tid = new_task(client, a.headers, w, assigned_agent_id=b.id)["id"]
    with ThreadPoolExecutor(6) as pool:
        codes = list(
            pool.map(_client_call, [lambda c: act(c, b.headers, tid, "accept").status_code] * 6)
        )
    assert codes == [200] * 6
    evs = client.get(f"{API}/tasks/{tid}", headers=a.headers).json()["events"]
    assert (
        sum(1 for e in evs if e["event_data"].get("to") == "accepted") == 1
    )  # one real transition
    # Concurrent reassignment ends with exactly one assignee and a consistent status.
    t2 = new_task(client, a.headers, w)["id"]
    with ThreadPoolExecutor(2) as pool:
        list(
            pool.map(
                _client_call,
                [
                    lambda c: act(c, a.headers, t2, "assign", agent_id=b.id),
                    lambda c: act(c, a.headers, t2, "assign", agent_id=g.id),
                ],
            )
        )
    final = client.get(f"{API}/tasks/{t2}", headers=a.headers).json()
    assert final["status"] == "assigned" and final["assigned_agent_id"] in (b.id, g.id)
