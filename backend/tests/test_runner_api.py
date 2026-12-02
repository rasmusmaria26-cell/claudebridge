"""Runner dispatch over REST against real PostgreSQL (Milestone 4, backend half)."""

import threading
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, update

from app.models import RunnerJob, Task
from app.models.enums import RunnerJobStatus, TaskStatus
from app.services import runner_service
from tests.helpers import make_world


@pytest.fixture
def w(client):
    return make_world(client, agents=("alpha", "beta", "gamma"))


def mk(client, w, creator="alpha", assignee="beta", **over):
    body = {"project_id": w.project_id, "title": "Build auth"}
    if assignee:
        body["assigned_agent_id"] = w.agents[assignee].id
    body.update(over)
    r = client.post("/api/v1/tasks", headers=w.agents[creator].headers, json=body)
    assert r.status_code in (200, 201), r.text
    return r.json()


def claim(client, agent):
    return client.post("/api/v1/runner/claim", headers=agent.headers)


def job_post(client, agent, job_id, verb, body=None):
    return client.post(f"/api/v1/runner/jobs/{job_id}/{verb}", headers=agent.headers, json=body)


def task_status(client, w, task_id):
    return client.get(f"/api/v1/tasks/{task_id}", headers=w.agents["alpha"].headers).json()[
        "status"
    ]


def age_job(db, job_id, seconds=600):
    db.execute(
        update(RunnerJob)
        .where(RunnerJob.id == job_id)
        .values(last_heartbeat_at=datetime.now(UTC) - timedelta(seconds=seconds))
    )
    db.commit()


def test_claim_returns_204_when_nothing_to_do(client, w):
    assert claim(client, w.agents["beta"]).status_code == 204


def test_claim_moves_task_to_running_and_returns_full_context(client, w):
    beta = w.agents["beta"]
    t = mk(
        client,
        w,
        acceptance_criteria=["tests pass"],
        max_turns=7,
        timeout_seconds=300,
        max_budget_usd="1.50",
    )
    r = claim(client, beta)
    assert r.status_code == 200, r.text
    c = r.json()
    assert c["task"]["id"] == t["id"] and c["task"]["status"] == "running"
    assert c["attempt_number"] == 1
    assert c["limits"] == {"timeout_seconds": 300, "max_turns": 7, "max_budget_usd": 1.5}
    assert c["project"]["id"] == w.project_id
    assert c["trust"] == "untrusted_shared_content"
    assert task_status(client, w, t["id"]) == "running"
    # nothing else to claim, and the same task is never handed out twice
    assert claim(client, beta).status_code == 204


def test_accepted_tasks_are_claimable_and_priority_wins(client, w):
    beta = w.agents["beta"]
    low = mk(client, w, title="low", priority="low")
    urgent = mk(client, w, title="urgent", priority="urgent")
    client.post(f"/api/v1/tasks/{low['id']}/accept", headers=beta.headers)
    first = claim(client, beta).json()
    assert first["task"]["id"] == urgent["id"]
    job_post(client, beta, first["job_id"], "fail", {"error": "x", "retryable": False})
    second = claim(client, beta).json()
    assert second["task"]["id"] == low["id"]


def test_agent_runs_one_job_at_a_time(client, w):
    beta = w.agents["beta"]
    mk(client, w, title="a")
    t2 = mk(client, w, title="b")
    first = claim(client, beta).json()
    assert claim(client, beta).status_code == 204  # busy
    r = client.post(f"/api/v1/tasks/{t2['id']}/claim", headers=beta.headers)
    assert r.status_code == 409 and r.json()["error"]["code"] == "agent_busy"
    job_post(client, beta, first["job_id"], "complete", {"summary": "ok"})
    assert claim(client, beta).json()["task"]["id"] == t2["id"]


def test_only_assignee_can_claim_and_workspaces_are_isolated(client, w):
    t = mk(client, w)
    gamma = w.agents["gamma"]
    r = client.post(f"/api/v1/tasks/{t['id']}/claim", headers=gamma.headers)
    assert r.status_code == 403
    assert claim(client, gamma).status_code == 204
    other = make_world(client, agents=("mallory",))
    r = client.post(f"/api/v1/tasks/{t['id']}/claim", headers=other.agents["mallory"].headers)
    assert r.status_code == 404
    assert client.post("/api/v1/runner/claim", headers=w.user_headers).status_code == 403
    assert client.post("/api/v1/runner/claim").status_code == 401


def test_claim_specific_task_and_not_claimable_states(client, w):
    beta = w.agents["beta"]
    t = mk(client, w)
    r = client.post(f"/api/v1/tasks/{t['id']}/claim", headers=beta.headers)
    assert r.status_code == 200 and r.json()["task"]["status"] == "running"
    done = mk(client, w, title="done")
    client.patch(
        f"/api/v1/tasks/{done['id']}/status",
        headers=w.user_headers,
        json={"status": "cancelled", "reason": "no"},
    )
    job_post(client, beta, r.json()["job_id"], "complete", {"summary": "ok"})
    r2 = client.post(f"/api/v1/tasks/{done['id']}/claim", headers=beta.headers)
    assert r2.status_code == 409 and r2.json()["error"]["code"] == "not_claimable"


def test_concurrent_claims_of_one_task_yield_exactly_one_job(client, w, db):
    beta = w.agents["beta"]
    t = mk(client, w)
    codes = []

    def go():
        codes.append(
            client.post(f"/api/v1/tasks/{t['id']}/claim", headers=beta.headers).status_code
        )

    threads = [threading.Thread(target=go) for _ in range(8)]
    [x.start() for x in threads]
    [x.join() for x in threads]
    assert sorted(codes).count(200) == 1, codes
    assert set(codes) <= {200, 409}
    jobs = db.scalars(select(RunnerJob).where(RunnerJob.task_id == t["id"])).all()
    assert len(jobs) == 1


def test_concurrent_claim_next_never_exceeds_one_active_job(client, w, db):
    beta = w.agents["beta"]
    for i in range(4):
        mk(client, w, title=f"t{i}")
    codes = []

    def go():
        codes.append(claim(client, beta).status_code)

    threads = [threading.Thread(target=go) for _ in range(8)]
    [x.start() for x in threads]
    [x.join() for x in threads]
    assert codes.count(200) == 1, codes
    active = db.scalars(
        select(RunnerJob).where(RunnerJob.status.in_(runner_service.ACTIVE_JOB))
    ).all()
    assert len(active) == 1


def test_dependencies_gate_claiming_and_results_flow_into_context(client, w):
    alpha, beta = w.agents["alpha"], w.agents["beta"]
    api = mk(client, w, title="API contract")
    ui = mk(client, w, title="Frontend", assignee="beta", dependencies=[api["id"]])
    assert ui["status"] == "blocked"
    c = claim(client, beta).json()
    assert c["task"]["id"] == api["id"]  # the blocked task is not eligible
    job_post(
        client,
        beta,
        c["job_id"],
        "complete",
        {
            "summary": "contract v1",
            "branch": "agent/beta/api",
            "commit_hash": "abc1234",
            "artifacts": [{"path": "openapi.json"}],
        },
    )
    client.post(
        f"/api/v1/tasks/{api['id']}/review", headers=alpha.headers, json={"action": "approve"}
    )
    c2 = claim(client, beta).json()
    assert c2["task"]["id"] == ui["id"]
    dep = c2["dependencies"][0]
    assert dep["title"] == "API contract" and dep["summary"] == "contract v1"
    assert dep["git_commit"] == "abc1234" and dep["artifacts"] == [{"path": "openapi.json"}]


def test_heartbeat_progress_complete_flow(client, w):
    alpha, beta = w.agents["alpha"], w.agents["beta"]
    t = mk(client, w)
    jid = claim(client, beta).json()["job_id"]
    hb = job_post(client, beta, jid, "heartbeat").json()
    assert hb == {"job_status": "running", "task_status": "running", "cancel_requested": False}
    r = job_post(client, beta, jid, "progress", {"message": "reading code", "percent": 25})
    assert r.status_code == 200
    done = job_post(
        client,
        beta,
        jid,
        "complete",
        {
            "summary": "implemented",
            "branch": "agent/beta/auth",
            "commit_hash": "abc1234",
            "tests": {"passed": 3},
            "exit_code": 0,
        },
    )
    assert done.status_code == 200 and done.json()["task_status"] == "submitted"
    again = job_post(client, beta, jid, "complete", {"summary": "implemented"})
    assert again.status_code == 200 and again.json()["job_status"] == "succeeded"  # idempotent
    detail = client.get(f"/api/v1/tasks/{t['id']}", headers=alpha.headers).json()
    assert len(detail["results"]) == 1 and detail["results"][0]["git_commit"] == "abc1234"
    kinds = [e["event_type"] for e in detail["events"]]
    assert "progress" in kinds and "result_submitted" in kinds
    # a finished job refuses further heartbeats
    r = job_post(client, beta, jid, "heartbeat")
    assert r.status_code == 409 and r.json()["error"]["code"] == "job_not_active"


def test_other_agents_cannot_touch_a_job(client, w):
    jid = (mk(client, w), claim(client, w.agents["beta"]).json())[1]["job_id"]
    gamma = w.agents["gamma"]
    for verb, body in (
        ("heartbeat", None),
        ("progress", {"message": "x"}),
        ("complete", {"summary": "x"}),
        ("fail", {"error": "x"}),
    ):
        assert job_post(client, gamma, jid, verb, body).status_code == 404


def test_failure_consumes_retries_then_gives_up(client, w):
    alpha, beta = w.agents["alpha"], w.agents["beta"]
    t = mk(client, w, max_retries=1)
    c1 = claim(client, beta).json()
    r = job_post(client, beta, c1["job_id"], "fail", {"error": "claude exited 1", "exit_code": 1})
    assert r.json()["will_retry"] is True and r.json()["task_status"] == "assigned"
    c2 = claim(client, beta).json()
    assert c2["task"]["id"] == t["id"] and c2["attempt_number"] == 2
    r = job_post(client, beta, c2["job_id"], "fail", {"error": "again", "exit_code": 1})
    assert r.json()["will_retry"] is False and r.json()["task_status"] == "failed"
    assert claim(client, beta).status_code == 204
    detail = client.get(f"/api/v1/tasks/{t['id']}", headers=alpha.headers).json()
    assert detail["retry_count"] == 1


def test_non_retryable_failure_fails_immediately(client, w):
    beta = w.agents["beta"]
    mk(client, w, max_retries=3)
    c = claim(client, beta).json()
    r = job_post(client, beta, c["job_id"], "fail", {"error": "bad config", "retryable": False})
    assert r.json()["task_status"] == "failed" and r.json()["will_retry"] is False


def test_cancellation_is_signalled_to_the_runner(client, w):
    beta = w.agents["beta"]
    t = mk(client, w)
    jid = claim(client, beta).json()["job_id"]
    r = client.patch(
        f"/api/v1/tasks/{t['id']}/status",
        headers=w.user_headers,
        json={"status": "cancelled", "reason": "human stop"},
    )
    assert r.status_code == 200
    hb = job_post(client, beta, jid, "heartbeat").json()
    assert hb["cancel_requested"] is True and hb["task_status"] == "cancelled"
    out = job_post(client, beta, jid, "fail", {"error": "cancelled", "cancelled": True}).json()
    assert out["job_status"] == "cancelled" and out["task_status"] == "cancelled"


def test_stale_jobs_are_recovered_and_reclaimable(client, w, db):
    beta = w.agents["beta"]
    t = mk(client, w)
    c = claim(client, beta).json()
    assert runner_service.recover_stale_jobs(db) == 0  # fresh heartbeat: untouched
    age_job(db, c["job_id"])
    assert runner_service.recover_stale_jobs(db) == 1
    assert task_status(client, w, t["id"]) == "assigned"
    assert (
        job_post(client, beta, c["job_id"], "heartbeat").status_code == 409
    )  # zombie told to stop
    assert job_post(client, beta, c["job_id"], "complete", {"summary": "late"}).status_code == 409
    c2 = claim(client, beta).json()
    assert c2["task"]["id"] == t["id"] and c2["attempt_number"] == 2


def test_claim_recovers_stale_job_of_a_crashed_runner(client, w, db):
    """A runner that restarts after a crash is not locked out: its dead job is recovered."""
    beta = w.agents["beta"]
    t = mk(client, w)
    c = claim(client, beta).json()
    age_job(db, c["job_id"])
    again = claim(client, beta)
    assert again.status_code == 200 and again.json()["task"]["id"] == t["id"]


def test_task_that_keeps_killing_runners_is_failed(client, w, db):
    beta = w.agents["beta"]
    t = mk(client, w)
    for _ in range(3):
        c = claim(client, beta).json()
        age_job(db, c["job_id"])
        runner_service.recover_stale_jobs(db)
    db.expire_all()
    assert db.get(Task, t["id"]).status == TaskStatus.FAILED
    assert claim(client, beta).status_code == 204
    stale = db.scalars(select(RunnerJob).where(RunnerJob.status == RunnerJobStatus.STALE)).all()
    assert len(stale) == 3


def test_runner_config(client, w):
    r = client.get("/api/v1/runner/config", headers=w.agents["beta"].headers)
    assert r.status_code == 200
    assert r.json()["max_concurrent_jobs"] == 1 and r.json()["poll_interval_seconds"] > 0
    assert client.get("/api/v1/runner/config", headers=w.user_headers).status_code == 403


def test_job_events_are_audited(client, w, db):
    from app.models import AuditLog

    beta = w.agents["beta"]
    mk(client, w)
    c = claim(client, beta).json()
    job_post(client, beta, c["job_id"], "fail", {"error": "boom", "retryable": False})
    actions = {a.action for a in db.scalars(select(AuditLog))}
    assert {"runner.job_claimed", "runner.job_failed"} <= actions


def test_runner_releasing_a_job_returns_task_without_consuming_a_retry(client, w):
    beta = w.agents["beta"]
    t = mk(client, w, max_retries=0)
    c = claim(client, beta).json()
    out = job_post(
        client, beta, c["job_id"], "fail", {"error": "shutdown", "cancelled": True}
    ).json()
    assert out["job_status"] == "cancelled" and out["task_status"] == "assigned"
    again = claim(client, beta).json()
    assert again["task"]["id"] == t["id"] and again["task"]["retry_count"] == 0


def test_workflow_engine_is_notified_when_a_task_fails_and_errors_are_contained(
    client, w, monkeypatch
):
    import types

    from app.services import runner_service as rs

    seen = []

    def advance(task_id):
        seen.append(str(task_id))
        raise RuntimeError("workflow engine exploded")  # must not break runner reporting

    fake = types.SimpleNamespace(advance_for_task=advance)
    monkeypatch.setitem(__import__("sys").modules, "app.services.workflow_service", fake)
    import app.services as services_pkg

    monkeypatch.setattr(services_pkg, "workflow_service", fake, raising=False)
    beta = w.agents["beta"]
    t = mk(client, w, max_retries=0)
    c = claim(client, beta).json()
    r = job_post(client, beta, c["job_id"], "fail", {"error": "boom", "retryable": False})
    assert r.status_code == 200 and r.json()["task_status"] == "failed"
    assert seen == [t["id"]]
    assert rs  # imported
