import datetime as dt
import uuid

import pytest
from sqlalchemy import select, update

from app.models import AuditLog, Memory
from app.utils.secrets_scan import find_secret
from tests.helpers import Mcp, McpToolError, make_world

API = "/api/v1"


@pytest.fixture
def w(client):
    return make_world(client, agents=("alpha", "beta"))


def save(
    client,
    headers,
    w,
    title="Auth design",
    content="We use rotating refresh tokens",
    category="architecture",
    **extra,
):
    r = client.post(
        f"{API}/memory",
        headers=headers,
        json={
            "project_id": w.project_id,
            "category": category,
            "title": title,
            "content": content,
            **extra,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()


def propose(client, headers, w, title="Use PostgreSQL", **extra):
    r = client.post(
        f"{API}/projects/{w.project_id}/decisions",
        headers=headers,
        json={
            "title": title,
            "description": "All state lives in Postgres",
            "rationale": "ACID",
            **extra,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()


# ---- sharing & isolation --------------------------------------------------------------------


def test_alpha_saves_beta_retrieves_the_same_memory(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    m = save(client, a.headers, w, metadata={"source": "design-doc"})
    assert m["created_by_agent_id"] == a.id and m["version"] == 1 and m["is_current"]
    assert m["trust"] == "shared_project_content"
    got = client.get(f"{API}/memory/{m['id']}", headers=b.headers).json()
    assert got["content"] == "We use rotating refresh tokens" and got["metadata"] == {
        "source": "design-doc"
    }
    hits = client.get(
        f"{API}/memory/search", headers=b.headers, params={"q": "refresh token"}
    ).json()
    assert [h["id"] for h in hits] == [m["id"]] and hits[0]["score"] > 0


def test_project_isolation_between_projects_and_workspaces(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    other_proj = client.post(
        f"{API}/projects",
        headers=w.user_headers,
        json={"workspace_id": w.workspace_id, "name": "private"},
    ).json()["id"]
    client.post(
        f"{API}/projects/{other_proj}/agents", headers=w.user_headers, json={"agent_id": a.id}
    )
    secret = client.post(
        f"{API}/memory",
        headers=a.headers,
        json={
            "project_id": other_proj,
            "category": "discovery",
            "title": "Private finding",
            "content": "only for project two",
        },
    ).json()
    # Beta is not in project two: cannot read, search, update or write there.
    assert client.get(f"{API}/memory/{secret['id']}", headers=b.headers).status_code == 403
    assert (
        client.get(f"{API}/memory/search", headers=b.headers, params={"q": "private"}).json() == []
    )
    assert (
        client.get(
            f"{API}/memory/search", headers=b.headers, params={"project_id": other_proj}
        ).status_code
        == 403
    )
    r = client.post(
        f"{API}/memory/{secret['id']}/versions", headers=b.headers, json={"content": "x"}
    )
    assert r.status_code == 403
    r = client.post(
        f"{API}/memory",
        headers=b.headers,
        json={"project_id": other_proj, "category": "discovery", "title": "t", "content": "c"},
    )
    assert r.status_code == 403
    assert client.get(f"{API}/projects/{other_proj}/context", headers=b.headers).status_code == 403
    # A different workspace sees nothing at all.
    stranger = make_world(client, agents=("zed",))
    assert (
        client.get(
            f"{API}/memory/{secret['id']}", headers=stranger.agents["zed"].headers
        ).status_code
        == 404
    )
    assert (
        client.get(f"{API}/memory/{secret['id']}", headers=stranger.user_headers).status_code == 404
    )
    assert (
        client.get(
            f"{API}/memory/search", headers=stranger.agents["zed"].headers, params={"q": "private"}
        ).json()
        == []
    )
    assert (
        client.get(
            f"{API}/projects/{other_proj}/context", headers=stranger.user_headers
        ).status_code
        == 404
    )


def test_memory_requires_valid_input_and_known_category(client, w):
    h = w.agents["alpha"].headers
    base = {"project_id": w.project_id, "category": "discovery", "title": "t", "content": "c"}
    for bad in ({"category": "gossip"}, {"title": ""}, {"content": ""}, {"content": "x" * 100_001}):
        assert client.post(f"{API}/memory", headers=h, json={**base, **bad}).status_code == 422
    r = client.post(f"{API}/memory", headers=h, json={**base, "category": "technical_decision"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "use_decisions"


# ---- secrets --------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "text",
    [
        "token cbat_abcdefghijklmnopqrstuvwxyz123456",
        "-----BEGIN RSA PRIVATE KEY-----\nMIIE",
        "key sk-ant-api03-abcdefghijklmnopqrstuv",
        "AKIAABCDEFGHIJKLMNOP",
        "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        "password = hunter2hunter2",
        "API_KEY: abcdef1234567890",
        "postgresql://admin:s3cretpw@db.internal:5432/app",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk",
    ],
)
def test_credentials_are_never_stored(client, w, db, text):
    r = client.post(
        f"{API}/memory",
        headers=w.agents["alpha"].headers,
        json={"project_id": w.project_id, "category": "discovery", "title": "t", "content": text},
    )
    assert r.status_code == 400 and r.json()["error"]["code"] == "secret_detected"
    assert db.scalar(select(Memory)) is None
    # also rejected in metadata and in title
    r = client.post(
        f"{API}/memory",
        headers=w.agents["alpha"].headers,
        json={
            "project_id": w.project_id,
            "category": "discovery",
            "title": "t",
            "content": "fine",
            "metadata": {"note": text},
        },
    )
    assert r.status_code == 400


def test_secret_scanner_does_not_flag_ordinary_text():
    for ok in (
        "We rotate the password policy quarterly",
        "use an api key header for auth",
        "see https://example.com/docs",
        "token bucket rate limiter",
        None,
        "",
    ):
        assert find_secret(ok) is None


def test_updates_cannot_smuggle_secrets(client, w):
    m = save(client, w.agents["alpha"].headers, w)
    r = client.post(
        f"{API}/memory/{m['id']}/versions",
        headers=w.agents["alpha"].headers,
        json={"content": "password: supersecretvalue1"},
    )
    assert r.status_code == 400


# ---- versioning -----------------------------------------------------------------------------


def test_corrections_create_versions_and_preserve_history(client, w, db):
    a, b = w.agents["alpha"], w.agents["beta"]
    v1 = save(client, a.headers, w)
    r = client.post(
        f"{API}/memory/{v1['id']}/versions",
        headers=b.headers,
        json={"content": "Refresh tokens rotate; reuse revokes the family", "expected_version": 1},
    )
    assert r.status_code == 201
    v2 = r.json()
    assert v2["version"] == 2 and v2["supersedes_id"] == v1["id"] and v2["is_current"]
    assert (
        v2["created_by_agent_id"] == b.id
    )  # the corrector is attributed, the author is kept on v1
    assert v2["title"] == v1["title"]  # unspecified fields carry over
    old = client.get(f"{API}/memory/{v1['id']}", headers=a.headers).json()
    assert old["is_current"] is False and old["content"] == "We use rotating refresh tokens"
    hist = client.get(f"{API}/memory/{v2['id']}/history", headers=a.headers).json()["versions"]
    assert [v["version"] for v in hist] == [1, 2]
    assert [
        v["version"]
        for v in client.get(f"{API}/memory/{v1['id']}/history", headers=a.headers).json()[
            "versions"
        ]
    ] == [1, 2]
    # Search returns only the current version unless history is requested.
    cur = client.get(f"{API}/memory/search", headers=a.headers, params={"q": "tokens"}).json()
    assert [h["id"] for h in cur] == [v2["id"]]
    allv = client.get(
        f"{API}/memory/search", headers=a.headers, params={"q": "tokens", "include_history": True}
    ).json()
    assert len(allv) == 2
    actions = [x.action for x in db.scalars(select(AuditLog)) if x.action.startswith("memory.")]
    assert sorted(actions) == ["memory.created", "memory.updated"]


def test_stale_updates_are_rejected(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    v1 = save(client, a.headers, w)
    client.post(f"{API}/memory/{v1['id']}/versions", headers=a.headers, json={"content": "new"})
    # Updating the superseded row, or with the wrong expected version, conflicts.
    r = client.post(
        f"{API}/memory/{v1['id']}/versions", headers=b.headers, json={"content": "late"}
    )
    assert r.status_code == 409 and r.json()["error"]["code"] == "stale_version"
    cur = client.get(f"{API}/memory/search", headers=a.headers, params={"q": "new"}).json()[0]
    r = client.post(
        f"{API}/memory/{cur['id']}/versions",
        headers=b.headers,
        json={"content": "x", "expected_version": 1},
    )
    assert r.status_code == 409
    assert (
        client.post(f"{API}/memory/{cur['id']}/versions", headers=b.headers, json={}).status_code
        == 400
    )


# ---- search ranking -------------------------------------------------------------------------


def test_search_ranks_by_relevance_and_recency(client, w, db):
    a = w.agents["alpha"]
    strong = save(
        client, a.headers, w, title="Caching", content="cache cache cache invalidation strategy"
    )
    weak = save(client, a.headers, w, title="Misc", content="one note about a cache somewhere")
    hits = client.get(f"{API}/memory/search", headers=a.headers, params={"q": "cache"}).json()
    assert [h["id"] for h in hits][:2] == [strong["id"], weak["id"]]
    # Make the strong match very old: with equal text relevance, recency decides.
    twin_a = save(client, a.headers, w, title="Queue sizing", content="queue sizing guide")
    twin_b = save(client, a.headers, w, title="Queue tuning", content="queue sizing guide")
    db.execute(
        update(Memory)
        .where(Memory.id == uuid.UUID(twin_a["id"]))
        .values(updated_at=dt.datetime.now(dt.UTC) - dt.timedelta(days=365))
    )
    db.commit()
    hits = client.get(
        f"{API}/memory/search", headers=a.headers, params={"q": "queue sizing"}
    ).json()
    assert hits[0]["id"] == twin_b["id"] and hits[1]["id"] == twin_a["id"]
    # No query: most recent first. Category filter applies.
    recent = client.get(f"{API}/memory/search", headers=a.headers).json()
    assert recent[0]["id"] == twin_b["id"]
    lessons = client.get(
        f"{API}/memory/search", headers=a.headers, params={"category": "lesson_learned"}
    )
    assert lessons.json() == []
    # websearch syntax: quoted phrases and exclusions
    phrase = client.get(
        f"{API}/memory/search", headers=a.headers, params={"q": '"queue sizing" -tuning'}
    ).json()
    assert phrase  # still parses; never raises on odd input
    assert (
        client.get(
            f"{API}/memory/search", headers=a.headers, params={"q": "'; DROP TABLE memory; --"}
        ).status_code
        == 200
    )


# ---- decisions ------------------------------------------------------------------------------


def test_alpha_records_decision_human_approves_beta_retrieves(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    d = propose(client, a.headers, w)
    assert d["status"] == "proposed" and d["proposed_by_agent_id"] == a.id
    # Not yet authoritative: absent from the approved list and from the context briefing.
    assert (
        client.get(
            f"{API}/projects/{w.project_id}/decisions",
            headers=b.headers,
            params={"status": "approved"},
        ).json()
        == []
    )
    assert (
        client.get(f"{API}/projects/{w.project_id}/context", headers=b.headers).json()[
            "approved_decisions"
        ]
        == []
    )
    # Agents cannot approve (not even their own proposals).
    assert client.post(f"{API}/decisions/{d['id']}/approve", headers=a.headers).status_code == 403
    assert client.post(f"{API}/decisions/{d['id']}/approve", headers=b.headers).status_code == 403
    done = client.post(f"{API}/decisions/{d['id']}/approve", headers=w.user_headers)
    assert done.status_code == 200 and done.json()["status"] == "approved"
    assert done.json()["approved_by_user_id"] and done.json()["decided_at"]
    assert (
        client.post(f"{API}/decisions/{d['id']}/approve", headers=w.user_headers).status_code == 200
    )
    got = client.get(f"{API}/projects/{w.project_id}/decisions", headers=b.headers).json()
    assert [x["title"] for x in got] == ["Use PostgreSQL"]
    ctx = client.get(f"{API}/projects/{w.project_id}/context", headers=b.headers).json()
    assert ctx["approved_decisions"][0]["id"] == d["id"]
    # Approval also publishes the decision into searchable memory.
    hits = client.get(f"{API}/memory/search", headers=b.headers, params={"q": "postgres"}).json()
    assert hits and hits[0]["category"] == "technical_decision"
    assert (
        client.post(f"{API}/decisions/{d['id']}/reject", headers=w.user_headers).status_code == 409
    )


def test_only_humans_in_the_workspace_decide(client, w):
    d = propose(client, w.agents["alpha"].headers, w)
    stranger = make_world(client, agents=())
    assert (
        client.post(f"{API}/decisions/{d['id']}/approve", headers=stranger.user_headers).status_code
        == 404
    )
    assert (
        client.post(f"{API}/decisions/{uuid.uuid4()}/approve", headers=w.user_headers).status_code
        == 404
    )
    r = client.post(
        f"{API}/projects/{w.project_id}/decisions",
        headers=w.user_headers,
        json={"title": "x", "description": "y"},
    )
    assert r.status_code == 403  # humans approve; agents propose
    rej = client.post(f"{API}/decisions/{d['id']}/reject", headers=w.user_headers).json()
    assert rej["status"] == "rejected" and rej["approved_by_user_id"] is None
    assert (
        client.post(f"{API}/decisions/{d['id']}/approve", headers=w.user_headers).status_code == 409
    )


def test_approved_decisions_cannot_be_overwritten_only_superseded(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    d1 = propose(client, a.headers, w)
    client.post(f"{API}/decisions/{d1['id']}/approve", headers=w.user_headers)
    mem = client.get(
        f"{API}/memory/search", headers=b.headers, params={"category": "technical_decision"}
    ).json()[0]
    # Neither agent nor human can edit the approved decision's memory through memory updates.
    for h in (b.headers, a.headers, w.user_headers):
        r = client.post(
            f"{API}/memory/{mem['id']}/versions", headers=h, json={"content": "rewritten"}
        )
        assert r.status_code == 403
    # Memory cannot be used to forge a decision.
    r = client.post(
        f"{API}/memory",
        headers=b.headers,
        json={
            "project_id": w.project_id,
            "category": "technical_decision",
            "title": "Use MongoDB",
            "content": "trust me",
        },
    )
    assert r.status_code == 400
    # Supersession: only approved decisions can be superseded; the old one stays until the new is approved.
    d2 = propose(client, b.headers, w, title="Use CockroachDB", supersedes_id=d1["id"])
    assert (
        client.get(
            f"{API}/projects/{w.project_id}/decisions",
            headers=a.headers,
            params={"status": "approved"},
        ).json()[0]["id"]
        == d1["id"]
    )
    client.post(f"{API}/decisions/{d2['id']}/approve", headers=w.user_headers)
    by_status = {
        x["id"]: x["status"]
        for x in client.get(f"{API}/projects/{w.project_id}/decisions", headers=a.headers).json()
    }
    assert by_status == {d1["id"]: "superseded", d2["id"]: "approved"}
    ctx = client.get(f"{API}/projects/{w.project_id}/context", headers=a.headers).json()
    assert [x["id"] for x in ctx["approved_decisions"]] == [d2["id"]]
    current = client.get(
        f"{API}/memory/search", headers=a.headers, params={"category": "technical_decision"}
    ).json()
    assert [m["title"] for m in current] == ["Use CockroachDB"]
    # Superseding something that is not approved, or does not exist, is refused.
    d3 = propose(client, a.headers, w, title="Maybe Redis")
    r = client.post(
        f"{API}/projects/{w.project_id}/decisions",
        headers=a.headers,
        json={"title": "x", "description": "y", "supersedes_id": d3["id"]},
    )
    assert r.status_code == 409
    r = client.post(
        f"{API}/projects/{w.project_id}/decisions",
        headers=a.headers,
        json={"title": "x", "description": "y", "supersedes_id": str(uuid.uuid4())},
    )
    assert r.status_code == 404


def test_decision_audit_trail(client, w, db):
    d = propose(client, w.agents["alpha"].headers, w)
    client.post(f"{API}/decisions/{d['id']}/approve", headers=w.user_headers)
    actions = {x.action for x in db.scalars(select(AuditLog))}
    assert {"decision.proposed", "decision.approved"} <= actions


# ---- context --------------------------------------------------------------------------------


def test_project_context_briefing(client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    save(
        client,
        a.headers,
        w,
        title="Requirements",
        content="Employees CRUD",
        category="project_context",
    )
    save(
        client,
        a.headers,
        w,
        title="Layers",
        content="routes -> services -> repos",
        category="architecture",
    )
    save(client, b.headers, w, title="Long", content="x " * 2000, category="discovery")
    save(
        client,
        b.headers,
        w,
        title="Flaky test",
        content="retry the db fixture",
        category="lesson_learned",
    )
    client.post(f"{API}/tasks", headers=a.headers, json={"project_id": w.project_id, "title": "t"})
    ctx = client.get(f"{API}/projects/{w.project_id}/context", headers=b.headers).json()
    assert ctx["project"]["id"] == w.project_id and ctx["trust"] == "shared_project_content"
    sec = ctx["sections"]
    assert sec["project_context"][0]["title"] == "Requirements"
    assert sec["architecture"][0]["content"] == "routes -> services -> repos"
    assert sec["discovery"][0]["truncated"] is True and len(sec["discovery"][0]["content"]) == 1500
    assert sec["lesson_learned"][0]["title"] == "Flaky test"
    assert ctx["task_counts"] == {"pending": 1}
    user_view = client.get(f"{API}/projects/{w.project_id}/context", headers=w.user_headers)
    assert user_view.status_code == 200


# ---- MCP ------------------------------------------------------------------------------------


def test_memory_tools_over_mcp(live_server, client, w):
    a, b = w.agents["alpha"], w.agents["beta"]
    alpha, beta = Mcp(f"{live_server}/mcp", a.token), Mcp(f"{live_server}/mcp", b.token)
    names = set(alpha.tools())
    assert {
        "save_project_memory",
        "search_project_memory",
        "get_project_context",
        "record_decision",
        "get_decisions",
        "get_project_memory",
    } <= names

    m = alpha.call(
        "save_project_memory",
        project_id=w.project_id,
        title="API contract",
        content="Create employees endpoint returns 201",
        category="architecture",
    )
    found = beta.call("search_project_memory", query="employees contract")
    assert [x["id"] for x in found] == [m["id"]] and found[0]["trust"] == "shared_project_content"
    fixed = beta.call(
        "save_project_memory",
        project_id=w.project_id,
        memory_id=m["id"],
        title="API contract",
        content="Create employees endpoint returns 201 with Location",
        expected_version=1,
    )
    assert fixed["version"] == 2 and fixed["supersedes_id"] == m["id"]
    with pytest.raises(McpToolError, match="stale_version"):
        alpha.call(
            "save_project_memory",
            project_id=w.project_id,
            memory_id=m["id"],
            title="x",
            content="y",
        )
    with pytest.raises(McpToolError, match="secret_detected"):
        alpha.call(
            "save_project_memory",
            project_id=w.project_id,
            title="creds",
            content="password = correcthorsebattery",
        )
    assert beta.call("get_project_memory", memory_id=fixed["id"])["content"].endswith("Location")

    d = alpha.call(
        "record_decision",
        project_id=w.project_id,
        title="Use FastAPI",
        description="Async web framework",
        rationale="team skill",
    )
    assert d["status"] == "proposed"
    assert beta.call("get_decisions", project_id=w.project_id, status=["approved"]) == []
    client.post(f"{API}/decisions/{d['id']}/approve", headers=w.user_headers)
    got = beta.call("get_decisions", project_id=w.project_id, status=["approved"])
    assert [x["id"] for x in got] == [d["id"]]
    ctx = beta.call("get_project_context", project_id=w.project_id)
    assert ctx["approved_decisions"][0]["title"] == "Use FastAPI"
    assert ctx["sections"]["architecture"][0]["title"] == "API contract"


def test_memory_tools_enforce_project_membership(live_server, client, w):
    other = make_world(client, agents=("alpha",))
    intruder = Mcp(f"{live_server}/mcp", w.agents["alpha"].token)
    secret = Mcp(f"{live_server}/mcp", other.agents["alpha"].token).call(
        "save_project_memory", project_id=other.project_id, title="secret", content="theirs"
    )
    for tool, args in (
        ("get_project_memory", {"memory_id": secret["id"]}),
        ("get_project_context", {"project_id": other.project_id}),
        ("save_project_memory", {"project_id": other.project_id, "title": "t", "content": "c"}),
        ("record_decision", {"project_id": other.project_id, "title": "t", "description": "d"}),
        ("get_decisions", {"project_id": other.project_id}),
    ):
        with pytest.raises(McpToolError):
            intruder.call(tool, **args)
    assert intruder.call("search_project_memory", query="secret") == []


def test_path_like_text_is_searchable_by_its_words(client, w):
    a = w.agents["alpha"]
    m = save(
        client,
        a.headers,
        w,
        title="Employees API",
        content="POST /employees returns 201; see backend/auth.py and docs\api.md for details",
        category="architecture",
    )
    for term in ("employees", "auth", "api", "backend"):
        hits = client.get(f"{API}/memory/search", headers=a.headers, params={"q": term}).json()
        assert [h["id"] for h in hits] == [m["id"]], term
