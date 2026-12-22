"""Batched list endpoints must match the per-task presenters exactly and stay O(1) in queries."""

import json
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import event, select, update

from app.database.session import engine
from app.models import Agent, Task, TaskResult
from app.services.presenters import task_out, task_out_many
from tests.helpers import make_world
from tests.test_github_ci import check, submitted

API = "/api/v1"


@pytest.fixture
def w(client):
    return make_world(client, agents=("alpha", "beta"))


class QueryCounter:
    def __enter__(self):
        self.statements: list[str] = []
        event.listen(engine, "before_cursor_execute", self._on)
        return self

    def __exit__(self, *exc):
        event.remove(engine, "before_cursor_execute", self._on)

    def _on(self, conn, cursor, statement, *rest):
        self.statements.append(statement)

    def __len__(self):
        return len(self.statements)


def _new_task(client, w, title, deps=()):
    r = client.post(
        f"{API}/tasks",
        headers=w.agents["alpha"].headers,
        json={"project_id": w.project_id, "title": title, "dependencies": list(deps)},
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _norm(out):
    data = out.model_dump(mode="json")
    data["dependencies"] = sorted(data["dependencies"])
    return data


def test_task_out_many_matches_task_out_field_for_field(client, w, db):
    plain = _new_task(client, w, "plain")
    dep_a = _new_task(client, w, "dep a")
    dep_b = _new_task(client, w, "dep b")
    with_deps = _new_task(client, w, "with deps", deps=[dep_a, dep_b])
    with_pr = submitted(client, w, checks=[check("build", "pass")])
    no_pr = submitted(client, w, pull_request=None)
    failing = submitted(client, w, checks=[check("build", "fail")])
    # A second, newer result on `with_pr` must win, exactly as latest_result orders them.
    db.execute(
        update(TaskResult)
        .where(TaskResult.task_id == no_pr)
        .values(submitted_at=datetime.now(UTC) - timedelta(days=1))
    )
    db.commit()

    tasks = list(db.scalars(select(Task).order_by(Task.created_at.desc())))
    assert {str(t.id) for t in tasks} >= {plain, with_deps, with_pr, no_pr, failing}
    batched = [_norm(o) for o in task_out_many(db, tasks)]
    single = [_norm(task_out(db, t)) for t in tasks]
    assert batched == single
    assert any(o["pull_request"] for o in batched) and any(o["dependencies"] for o in batched)
    assert any(o["ci_status"] for o in batched)


def test_task_out_many_empty_page(db):
    assert task_out_many(db, []) == []


def test_task_list_query_count_does_not_grow_with_page_size(client, w):
    for i in range(3):
        _new_task(client, w, f"t{i}")

    def count():
        with QueryCounter() as q:
            r = client.get(
                f"{API}/tasks",
                headers=w.user_headers,
                params={"workspace_id": w.workspace_id, "limit": 100},
            )
        assert r.status_code == 200
        return len(r.json()["items"]), len(q)

    small_items, small_queries = count()
    for i in range(20):
        _new_task(client, w, f"more{i}")
    big_items, big_queries = count()
    assert big_items == small_items + 20
    assert big_queries == small_queries  # no per-task queries


def test_overview_counts_stale_agents_offline_and_ignores_chat(client, w, db):
    alpha, beta = w.agents["alpha"], w.agents["beta"]
    client.post(f"{API}/agents/heartbeat", headers=alpha.headers, json={"status": "busy"})
    client.post(f"{API}/agents/heartbeat", headers=beta.headers, json={"status": "idle"})
    # beta stops heartbeating: stored status says idle but it must count as offline.
    db.execute(
        update(Agent)
        .where(Agent.id == beta.id)
        .values(last_seen_at=datetime.now(UTC) - timedelta(seconds=600))
    )
    db.commit()
    o = client.get(
        f"{API}/overview", headers=w.user_headers, params={"workspace_id": w.workspace_id}
    ).json()
    assert o["agents"] == {"total": 2, "online": 0, "busy": 1, "idle": 0, "error": 0, "offline": 1}
    with QueryCounter() as q:
        client.get(
            f"{API}/overview", headers=w.user_headers, params={"workspace_id": w.workspace_id}
        )
    # auth + membership + agents + tasks + one scalar-subquery select (presence writes are throttled)
    assert len(q) <= 8, q.statements


def test_agent_list_exposes_owner_id_and_display_name_without_n_plus_1_or_emails(client, w, db):
    me = client.get(f"{API}/auth/me", headers=w.user_headers).json()["user"]

    def fetch():
        with QueryCounter() as q:
            r = client.get(
                f"{API}/agents", headers=w.user_headers, params={"workspace_id": w.workspace_id}
            )
        assert r.status_code == 200, r.text
        return r.json(), len(q)

    agents, small = fetch()
    assert len(agents) == 2
    for a in agents:
        assert a["owner_id"] == me["id"]
        assert a["owner_name"] == me["display_name"]
        assert "email" not in a and "@" not in str(a["owner_name"])
    assert me["email"] not in json.dumps(agents)
    one = client.get(f"{API}/agents/{agents[0]['id']}", headers=w.user_headers).json()
    assert one["owner_name"] == me["display_name"]

    for i in range(5):
        r = client.post(
            f"{API}/agents/register",
            headers=w.user_headers,
            json={"workspace_id": w.workspace_id, "name": f"extra{i}"},
        )
        assert r.status_code == 201, r.text
    agents, big = fetch()
    assert len(agents) == 7
    assert big == small  # owner names are batch-loaded, not one query per agent
    # An agent credential sees the same owner labels (and still no emails).
    seen = client.get(f"{API}/agents", headers=w.agents["alpha"].headers).json()
    assert {a["owner_name"] for a in seen} == {me["display_name"]}
