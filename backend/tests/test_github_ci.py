"""GitHub pull request link, CI evidence and the approval gate (ClaudeBridge stays the authority)."""

import pytest
from sqlalchemy import select, update

from app.core import ci
from app.models import AuditLog, TaskResult
from tests.helpers import make_world

API = "/api/v1"
SHA = "a" * 40
PR = {"number": 7, "url": "https://github.com/acme/app/pull/7", "head_sha": SHA, "repo": "acme/app"}


def check(name="build", bucket="pass"):
    return {"name": name, "state": bucket.upper(), "bucket": bucket, "link": "https://ci/x"}


@pytest.fixture
def w(client):
    return make_world(client, agents=("alpha", "beta"))


def submitted(client, w, *, pull_request=PR, checks=(), commit=SHA):
    """A task that the runner (beta) completed with a PR; returns the task id."""
    alpha, beta = w.agents["alpha"], w.agents["beta"]
    t = client.post(
        f"{API}/tasks",
        headers=alpha.headers,
        json={"project_id": w.project_id, "title": "Build", "assigned_agent_id": beta.id},
    ).json()
    job = client.post(f"{API}/runner/claim", headers=beta.headers).json()["job_id"]
    body = {"summary": "done", "branch": "agent/beta/x", "commit_hash": commit}
    if pull_request:
        body["pull_request"] = pull_request
        body["ci_checks"] = list(checks)
    r = client.post(f"{API}/runner/jobs/{job}/complete", headers=beta.headers, json=body)
    assert r.status_code == 200, r.text
    return t["id"]


def report(client, w, task_id, checks, pr=None):
    r = client.post(
        f"{API}/tasks/{task_id}/ci",
        headers=w.agents["beta"].headers,
        json={"pull_request": pr or PR, "ci_checks": checks},
    )
    assert r.status_code == 200, r.text
    return r.json()


def approve(client, w, task_id, **extra):
    return client.post(
        f"{API}/tasks/{task_id}/review",
        headers=w.user_headers,
        json={"action": "approve", **extra},
    )


def events(client, w, task_id):
    return client.get(f"{API}/tasks/{task_id}", headers=w.user_headers).json()["events"]


# ---- pure gate logic --------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("pr", "checks", "checked", "commit", "expected"),
    [
        (None, [], None, SHA, None),
        ({"head_sha": SHA, "state": "merged"}, [], None, SHA, ci.MERGED),
        ({"head_sha": "b" * 40, "state": "open"}, [check()], 1, SHA, ci.STALE),
        ({"head_sha": SHA, "state": "closed"}, [check()], 1, SHA, ci.CLOSED),
        ({"head_sha": SHA, "state": "open"}, [], None, SHA, ci.UNKNOWN),
        ({"head_sha": SHA, "state": "open"}, [], 1, SHA, ci.NO_CHECKS),
        ({"head_sha": SHA, "state": "open"}, [check(), check("t", "fail")], 1, SHA, ci.FAILING),
        ({"head_sha": SHA, "state": "open"}, [check("t", "cancel")], 1, SHA, ci.FAILING),
        ({"head_sha": SHA, "state": "open"}, [check(), check("t", "pending")], 1, SHA, ci.PENDING),
        ({"head_sha": SHA, "state": "open"}, [check(), check("l", "skipping")], 1, SHA, ci.PASSING),
        ({"head_sha": SHA[:7], "state": "open"}, [check()], 1, SHA, ci.PASSING),
    ],
)
def test_ci_status(pr, checks, checked, commit, expected):
    assert ci.ci_status(pr, checks, checked, commit) == expected


# ---- submission and evidence ------------------------------------------------------------------


def test_runner_completion_links_the_pull_request(client, w):
    tid = submitted(client, w)
    detail = client.get(f"{API}/tasks/{tid}", headers=w.user_headers).json()
    latest = detail["results"][0]
    assert latest["pull_request"]["number"] == 7
    assert latest["ci_status"] == "unknown"  # no CI reading yet
    assert latest["test_results"] == {}  # the agent's own claim stays separate from CI evidence
    assert detail["pull_request"]["url"] == PR["url"]
    assert detail["ci_status"] == "unknown"


def test_agent_submit_paths_cannot_attach_ci_evidence(client, w):
    alpha, beta = w.agents["alpha"], w.agents["beta"]
    t = client.post(
        f"{API}/tasks",
        headers=alpha.headers,
        json={"project_id": w.project_id, "title": "x", "assigned_agent_id": beta.id},
    ).json()
    client.post(f"{API}/tasks/{t['id']}/accept", headers=beta.headers)
    r = client.post(
        f"{API}/tasks/{t['id']}/submit",
        headers=beta.headers,
        json={"summary": "s", "pull_request": PR, "ci_checks": [check()]},
    )
    assert r.status_code == 200
    assert r.json()["pull_request"] is None and r.json()["ci_status"] is None


def test_task_without_a_pull_request_is_not_gated(client, w):
    tid = submitted(client, w, pull_request=None)
    assert approve(client, w, tid).status_code == 200


@pytest.mark.parametrize(
    "bad",
    [
        {"number": 0, "url": "https://github.com/a/b/pull/1", "head_sha": SHA},
        {"number": 1, "url": "javascript:alert(1)", "head_sha": SHA},
        {"number": 1, "url": "https://github.com/a/b/pull/1", "head_sha": "--upload-pack=x"},
        {
            "number": 1,
            "url": "https://github.com/a/b/pull/1",
            "head_sha": SHA,
            "repo": "not a repo",
        },
    ],
)
def test_pull_request_is_validated(client, w, bad):
    tid = submitted(client, w, pull_request=None)
    r = client.post(
        f"{API}/tasks/{tid}/ci",
        headers=w.agents["beta"].headers,
        json={"pull_request": bad, "ci_checks": []},
    )
    assert r.status_code == 422


def test_check_links_must_be_https(client, w):
    tid = submitted(client, w)
    r = client.post(
        f"{API}/tasks/{tid}/ci",
        headers=w.agents["beta"].headers,
        json={"pull_request": PR, "ci_checks": [{**check(), "link": "javascript:alert(1)"}]},
    )
    assert r.status_code == 422


def test_only_the_assignee_may_report_ci(client, w):
    tid = submitted(client, w)
    r = client.post(
        f"{API}/tasks/{tid}/ci",
        headers=w.agents["alpha"].headers,
        json={"pull_request": PR, "ci_checks": []},
    )
    assert r.status_code == 403
    r = client.post(
        f"{API}/tasks/{tid}/ci", headers=w.user_headers, json={"pull_request": PR, "ci_checks": []}
    )
    assert r.status_code == 403  # humans use the review endpoint, never the runner endpoint


# ---- the gate ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("checks", "code"),
    [
        ([check(), check("t", "fail")], "failing"),
        ([check("t", "pending")], "pending"),
        ([], "unknown"),
    ],
)
def test_approval_is_blocked_unless_ci_passes(client, w, db, checks, code):
    tid = submitted(client, w)
    if code != "unknown":
        report(client, w, tid, checks)
    r = approve(client, w, tid)
    assert r.status_code == 409
    assert r.json()["error"]["code"] == "ci_gate_blocked"
    assert client.get(f"{API}/tasks/{tid}", headers=w.user_headers).json()["status"] == "submitted"
    gate = [e for e in events(client, w, tid) if e["event_type"] == "ci_gate"][-1]
    assert gate["event_data"]["decision"] == "blocked"
    assert gate["event_data"]["ci_status"] == code
    assert "task.approve_blocked" in {a.action for a in db.scalars(select(AuditLog))}


def test_approval_succeeds_when_ci_passes_and_is_recorded(client, w, db):
    tid = submitted(client, w)
    report(client, w, tid, [check(), check("lint", "skipping")])
    r = approve(client, w, tid)
    assert r.status_code == 200 and r.json()["status"] == "completed"
    assert [e for e in events(client, w, tid) if e["event_type"] == "ci_gate"][-1]["event_data"][
        "decision"
    ] == "allowed"
    row = db.scalars(select(AuditLog).where(AuditLog.action == "task.approved")).all()[-1]
    assert row.meta["ci"]["ci_status"] == "passing"


def test_a_new_head_commit_makes_earlier_checks_stale(client, w):
    tid = submitted(client, w)
    report(client, w, tid, [check()], pr={**PR, "head_sha": "b" * 40})
    r = approve(client, w, tid)
    assert r.status_code == 409 and "submitted" in r.json()["error"]["message"]


def test_human_can_override_with_a_reason_and_it_is_audited(client, w, db):
    tid = submitted(client, w)
    report(client, w, tid, [check("t", "fail")])
    assert approve(client, w, tid, override=True).status_code == 400  # reason required
    r = approve(client, w, tid, override=True, reason="flaky job, verified by hand")
    assert r.status_code == 200 and r.json()["status"] == "completed"
    gate = [e for e in events(client, w, tid) if e["event_type"] == "ci_gate"][-1]["event_data"]
    assert gate["decision"] == "overridden" and gate["reason"].startswith("flaky")
    assert "task.ci_gate_overridden" in {a.action for a in db.scalars(select(AuditLog))}


def test_an_agent_reviewer_can_never_override_the_gate(client, w):
    tid = submitted(client, w)
    report(client, w, tid, [check("t", "fail")])
    r = client.post(
        f"{API}/tasks/{tid}/review",
        headers=w.agents["alpha"].headers,
        json={"action": "approve", "reason": "ok", "override": True},
    )
    assert r.status_code == 403


def test_assignee_still_cannot_approve_its_own_work(client, w):
    tid = submitted(client, w)
    report(client, w, tid, [check()])
    r = client.post(
        f"{API}/tasks/{tid}/review", headers=w.agents["beta"].headers, json={"action": "approve"}
    )
    assert r.status_code == 403


def test_ci_reports_are_audited_and_only_changes_create_events(client, w, db):
    tid = submitted(client, w)
    report(client, w, tid, [check("t", "pending")])
    report(client, w, tid, [check("t", "pending")])  # unchanged: no new event
    report(client, w, tid, [check("t", "pass")])
    updates = [e for e in events(client, w, tid) if e["event_type"] == "ci_updated"]
    assert [u["event_data"]["ci_status"] for u in updates] == ["pending", "passing"]
    assert "task.ci_reported" in {a.action for a in db.scalars(select(AuditLog))}


def test_external_merge_is_recorded_without_moving_the_task(client, w):
    tid = submitted(client, w)
    report(client, w, tid, [check()], pr={**PR, "state": "merged"})
    types = [e["event_type"] for e in events(client, w, tid)]
    assert "pr_merged" in types
    assert client.get(f"{API}/tasks/{tid}", headers=w.user_headers).json()["status"] == "submitted"
    assert approve(client, w, tid).status_code == 200  # a merged PR no longer blocks a human


# ---- refresh and the runner's watch list --------------------------------------------------------


def watch(client, w):
    r = client.get(f"{API}/runner/ci-watch", headers=w.agents["beta"].headers)
    assert r.status_code == 200
    return {i["task_id"]: i["reason"] for i in r.json()["items"]}


def test_watch_list_follows_the_ci_state(client, w, db):
    tid = submitted(client, w)
    assert watch(client, w) == {tid: "pending"}  # nothing reported yet
    report(client, w, tid, [check("t", "pending")])
    assert watch(client, w) == {tid: "pending"}
    report(client, w, tid, [check()])
    assert watch(client, w) == {}  # passing and freshly read: nothing to do
    r = client.post(f"{API}/tasks/{tid}/ci/refresh", headers=w.user_headers)
    assert r.status_code == 200 and r.json()["ci_refresh_requested_at"]
    assert watch(client, w) == {tid: "refresh"}
    report(client, w, tid, [check()])
    assert watch(client, w) == {}  # reporting clears the request


def test_watch_list_resyncs_old_readings_and_offers_a_merge_after_approval(client, w, db):
    tid = submitted(client, w)
    report(client, w, tid, [check()])
    db.execute(update(TaskResult).values(ci_checked_at=None))
    db.commit()
    assert watch(client, w) == {tid: "pending"}
    report(client, w, tid, [check()])
    approve(client, w, tid)
    assert watch(client, w) == {tid: "merge"}
    report(client, w, tid, [check()], pr={**PR, "state": "merged"})
    assert watch(client, w) == {}


def test_refresh_needs_a_pull_request_and_review_rights(client, w):
    plain = submitted(client, w, pull_request=None)
    assert client.post(f"{API}/tasks/{plain}/ci/refresh", headers=w.user_headers).status_code == 409
    tid = submitted(client, w)
    r = client.post(f"{API}/tasks/{tid}/ci/refresh", headers=w.agents["beta"].headers)
    assert r.status_code == 403  # the assignee cannot trigger its own evidence refresh


def test_refresh_request_is_audited(client, w, db):
    tid = submitted(client, w)
    client.post(f"{API}/tasks/{tid}/ci/refresh", headers=w.user_headers)
    assert "task.ci_refresh_requested" in {a.action for a in db.scalars(select(AuditLog))}


# ---- refresh requests can never get stuck -------------------------------------------------------


def test_refresh_is_only_accepted_while_in_review(client, w):
    tid = submitted(client, w)
    report(client, w, tid, [check()])
    assert approve(client, w, tid).status_code == 200  # now completed
    r = client.post(f"{API}/tasks/{tid}/ci/refresh", headers=w.user_headers)
    assert r.status_code == 409 and r.json()["error"]["code"] == "invalid_transition"


def test_a_refresh_request_is_honoured_even_for_a_merged_pr_in_review(client, w):
    tid = submitted(client, w)
    report(client, w, tid, [check()], pr={**PR, "state": "merged"})
    assert watch(client, w) == {}  # merged and read: nothing to do
    assert client.post(f"{API}/tasks/{tid}/ci/refresh", headers=w.user_headers).status_code == 200
    assert watch(client, w) == {tid: "refresh"}
    report(client, w, tid, [check()], pr={**PR, "state": "merged"})
    assert watch(client, w) == {}  # answered, so the request is cleared


# ---- reviews made on GitHub are recorded, never acted on ----------------------------------------


def test_github_review_is_recorded_without_moving_the_task(client, w, db):
    tid = submitted(client, w)
    report(client, w, tid, [check()], pr={**PR, "review_decision": "changes_requested"})
    report(
        client, w, tid, [check()], pr={**PR, "review_decision": "changes_requested"}
    )  # unchanged
    report(client, w, tid, [check()], pr={**PR, "review_decision": "approved"})
    evs = [
        e["event_data"] for e in events(client, w, tid) if e["event_type"] == "pr_review_changed"
    ]
    assert [e["review_decision"] for e in evs] == ["changes_requested", "approved"]
    detail = client.get(f"{API}/tasks/{tid}", headers=w.user_headers).json()
    assert detail["status"] == "submitted"  # a GitHub review is not a ClaudeBridge decision
    assert detail["results"][0]["pull_request"]["review_decision"] == "approved"
    assert "task.github_review_changed" in {a.action for a in db.scalars(select(AuditLog))}


def test_an_unknown_review_decision_is_rejected(client, w):
    tid = submitted(client, w)
    r = client.post(
        f"{API}/tasks/{tid}/ci",
        headers=w.agents["beta"].headers,
        json={"pull_request": {**PR, "review_decision": "whatever"}, "ci_checks": []},
    )
    assert r.status_code == 422
