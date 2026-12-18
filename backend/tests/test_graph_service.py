"""graph_service: edges between tasks, memory, decisions and agents (service level)."""

import uuid

import pytest
from sqlalchemy import select, update

from app.models import (
    Agent,
    AuditLog,
    Decision,
    GraphEdge,
    Memory,
    ProjectAgent,
    TaskDependency,
    User,
    Workspace,
    WorkspaceMember,
)
from app.models.enums import WorkspaceRole
from app.services import graph_service as g
from app.services.actor import Actor
from app.utils.errors import AppError, ConflictError, NotFoundError, PermissionDenied
from tests.helpers import make_world

API = "/api/v1"


@pytest.fixture
def w(client):
    return make_world(client, agents=("alpha", "beta"))


@pytest.fixture
def other(client):
    """A second, unrelated workspace (the stranger)."""
    return make_world(client, agents=("mallory",))


# ---- helpers ----------------------------------------------------------------------------------


def user_actor(db, world) -> Actor:
    ws = db.get(Workspace, uuid.UUID(world.workspace_id))
    return Actor(user=db.get(User, ws.owner_id))


def agent_actor(db, ctx) -> Actor:
    return Actor(agent=db.get(Agent, uuid.UUID(ctx.id)))


def viewer_actor(db, world) -> Actor:
    user = User(
        email=f"viewer-{uuid.uuid4().hex[:8]}@example.com", password_hash="x", display_name="V"
    )
    db.add(user)
    db.flush()
    db.add(
        WorkspaceMember(
            workspace_id=uuid.UUID(world.workspace_id), user_id=user.id, role=WorkspaceRole.VIEWER
        )
    )
    db.commit()
    return Actor(user=user)


def new_task(client, world, title="Task", project_id=None, **extra) -> uuid.UUID:
    r = client.post(
        f"{API}/tasks",
        headers=world.user_headers,
        json={"project_id": project_id or world.project_id, "title": title, **extra},
    )
    assert r.status_code in (200, 201), r.text
    return uuid.UUID(r.json()["id"])


def new_memory(client, world, title="Note") -> uuid.UUID:
    r = client.post(
        f"{API}/memory",
        headers=world.user_headers,
        json={
            "project_id": world.project_id,
            "category": "architecture",
            "title": title,
            "content": "body that must never appear in the graph",
        },
    )
    assert r.status_code == 201, r.text
    return uuid.UUID(r.json()["id"])


def new_decision(client, world, title="Decision") -> uuid.UUID:
    r = client.post(
        f"{API}/projects/{world.project_id}/decisions",
        headers=world.agents["alpha"].headers,
        json={"title": title, "description": "d", "rationale": "r"},
    )
    assert r.status_code == 201, r.text
    return uuid.UUID(r.json()["id"])


def do_link(db, actor, world, src, dst, rel="relates_to", **kw):
    return g.link(
        db,
        actor,
        project_id=uuid.UUID(world.project_id),
        src_type=src[0],
        src_id=src[1],
        dst_type=dst[0],
        dst_id=dst[1],
        rel=rel,
        **kw,
    )


def walk(db, actor, world, root, **kw):
    return g.neighbors(
        db,
        actor,
        project_id=uuid.UUID(world.project_id),
        root_type=root[0],
        root_id=root[1],
        **kw,
    )


# ---- link -------------------------------------------------------------------------------------


def test_link_creates_an_edge_audits_it_and_is_idempotent(client, db, w):
    t1, t2 = new_task(client, w, "A"), new_task(client, w, "B")
    actor = agent_actor(db, w.agents["alpha"])
    edge, created = do_link(db, actor, w, ("task", t1), ("task", t2), "depends_on", note="needs B")
    assert created and edge.is_current and edge.rel == "depends_on"
    assert edge.created_by_agent_id == actor.agent_id and edge.created_by_user_id is None
    assert edge.meta == {"source": "manual", "actor_kind": "agent", "note": "needs B"}
    assert edge.project_id == uuid.UUID(w.project_id)
    again, created2 = do_link(db, actor, w, ("task", t1), ("task", t2), "depends_on")
    assert not created2 and again.id == edge.id
    rows = db.scalars(select(AuditLog).where(AuditLog.action == "graph.link")).all()
    assert len(rows) == 1
    assert "note" not in rows[0].meta and "needs B" not in str(rows[0].meta)
    assert rows[0].meta["rel"] == "depends_on" and rows[0].resource_id == edge.id


def test_a_human_can_link_and_is_recorded_as_the_creator(client, db, w):
    t, m = new_task(client, w), new_memory(client, w)
    actor = user_actor(db, w)
    edge, _ = do_link(db, actor, w, ("memory", m), ("task", t), "derived_from")
    assert edge.created_by_user_id == actor.user.id and edge.created_by_agent_id is None
    assert edge.meta["actor_kind"] == "user"


def test_link_validates_input(client, db, w):
    t1, t2 = new_task(client, w), new_task(client, w)
    a = user_actor(db, w)
    with pytest.raises(AppError) as e:
        do_link(db, a, w, ("task", t1), ("task", t1))
    assert e.value.code == "invalid_edge" and e.value.status_code == 422
    with pytest.raises(AppError) as e:
        do_link(db, a, w, ("file", t1), ("task", t2))
    assert e.value.code == "invalid_node_type"
    with pytest.raises(AppError) as e:
        do_link(db, a, w, ("task", t1), ("task", t2), "blocks")
    assert e.value.code == "invalid_rel"
    with pytest.raises(NotFoundError):
        do_link(db, a, w, ("task", t1), ("task", uuid.uuid4()))
    with pytest.raises(AppError) as e:
        do_link(db, a, w, ("task", t1), ("task", t2), note="x" * (g.MAX_NOTE + 1))
    assert e.value.code == "invalid_note"
    assert db.scalar(select(GraphEdge)) is None


def test_secrets_never_reach_the_edge_or_the_audit_log(client, db, w):
    t1, t2 = new_task(client, w), new_task(client, w)
    secret = "cbat_" + "A" * 40
    with pytest.raises(AppError) as e:
        do_link(db, user_actor(db, w), w, ("task", t1), ("task", t2), note=f"token {secret}")
    assert e.value.code == "secret_detected"
    assert db.scalar(select(GraphEdge)) is None
    assert secret not in str([a.meta for a in db.scalars(select(AuditLog))])


def test_edges_cannot_cross_projects_or_workspaces(client, db, w, other):
    r = client.post(
        f"{API}/projects",
        headers=w.user_headers,
        json={"workspace_id": w.workspace_id, "name": "second"},
    )
    second_project = r.json()["id"]
    here = new_task(client, w)
    elsewhere = new_task(client, w, project_id=second_project)  # same workspace, other project
    stranger_task = new_task(client, other)
    a = user_actor(db, w)
    for foreign in (elsewhere, stranger_task):
        with pytest.raises(NotFoundError):
            do_link(db, a, w, ("task", here), ("task", foreign))
    assert db.scalar(select(GraphEdge)) is None


def test_a_memory_edge_must_point_at_the_current_version(client, db, w):
    m = new_memory(client, w)
    t = new_task(client, w)
    r = client.post(
        f"{API}/memory/{m}/versions",
        headers=w.user_headers,
        json={"content": "newer"},
    )
    assert r.status_code == 201
    with pytest.raises(NotFoundError):  # the old version is no longer a valid endpoint
        do_link(db, user_actor(db, w), w, ("memory", m), ("task", t))
    do_link(db, user_actor(db, w), w, ("memory", uuid.UUID(r.json()["id"])), ("task", t))


def test_agents_can_be_linked_only_when_in_the_project(client, db, w):
    t = new_task(client, w)
    beta = uuid.UUID(w.agents["beta"].id)
    do_link(db, user_actor(db, w), w, ("task", t), ("agent", beta))
    outsider = w.add_agent("gamma", in_project=False)
    with pytest.raises(NotFoundError):
        do_link(db, user_actor(db, w), w, ("task", t), ("agent", uuid.UUID(outsider.id)))


def test_per_node_and_per_project_limits(client, db, w, monkeypatch):
    hub = new_task(client, w, "hub")
    leaves = [new_task(client, w, f"leaf{i}") for i in range(3)]
    a = user_actor(db, w)
    monkeypatch.setattr(g, "MAX_EDGES_PER_NODE", 2)
    do_link(db, a, w, ("task", hub), ("task", leaves[0]))
    do_link(db, a, w, ("task", hub), ("task", leaves[1]))
    with pytest.raises(ConflictError) as e:
        do_link(db, a, w, ("task", hub), ("task", leaves[2]))
    assert e.value.code == "graph_limit"
    monkeypatch.setattr(g, "MAX_EDGES_PER_NODE", 200)
    monkeypatch.setattr(g, "MAX_EDGES_PER_PROJECT", 2)
    with pytest.raises(ConflictError):
        do_link(db, a, w, ("task", leaves[0]), ("task", leaves[2]))


# ---- authorization ----------------------------------------------------------------------------


def test_viewers_read_but_cannot_write_and_strangers_learn_nothing(client, db, w, other):
    t1, t2 = new_task(client, w), new_task(client, w)
    edge, _ = do_link(db, user_actor(db, w), w, ("task", t1), ("task", t2))
    viewer = viewer_actor(db, w)
    assert len(walk(db, viewer, w, ("task", t1)).edges) == 1
    with pytest.raises(PermissionDenied):
        do_link(db, viewer, w, ("task", t1), ("task", t2), "depends_on")
    with pytest.raises(PermissionDenied):
        g.unlink(db, viewer, project_id=uuid.UUID(w.project_id), edge_id=edge.id)

    stranger_user, stranger_agent = user_actor(db, other), agent_actor(db, other.agents["mallory"])
    for stranger in (stranger_user, stranger_agent):
        with pytest.raises((NotFoundError, PermissionDenied)):
            walk(db, stranger, w, ("task", t1))
        with pytest.raises((NotFoundError, PermissionDenied)):
            do_link(db, stranger, w, ("task", t1), ("task", t2), "depends_on")
        with pytest.raises((NotFoundError, PermissionDenied)):
            g.unlink(db, stranger, project_id=uuid.UUID(w.project_id), edge_id=edge.id)


def test_an_agent_outside_the_project_is_refused(client, db, w):
    t1, t2 = new_task(client, w), new_task(client, w)
    outsider = w.add_agent("gamma", in_project=False)
    with pytest.raises(PermissionDenied):
        do_link(db, agent_actor(db, outsider), w, ("task", t1), ("task", t2))
    with pytest.raises(PermissionDenied):
        walk(db, agent_actor(db, outsider), w, ("task", t1))


# ---- unlink -----------------------------------------------------------------------------------


def test_unlink_ends_the_edge_keeps_history_and_allows_relinking(client, db, w):
    t1, t2 = new_task(client, w), new_task(client, w)
    a = user_actor(db, w)
    edge, _ = do_link(db, a, w, ("task", t1), ("task", t2))
    ended = g.unlink(db, a, project_id=uuid.UUID(w.project_id), edge_id=edge.id)
    assert not ended.is_current and ended.ended_at is not None
    assert db.get(GraphEdge, edge.id) is not None  # history is kept
    assert walk(db, a, w, ("task", t1)).edges == []
    with pytest.raises(NotFoundError):  # already ended
        g.unlink(db, a, project_id=uuid.UUID(w.project_id), edge_id=edge.id)
    new, created = do_link(db, a, w, ("task", t1), ("task", t2))
    assert created and new.id != edge.id
    assert [
        x.action for x in db.scalars(select(AuditLog).where(AuditLog.action.like("graph.%")))
    ] == [
        "graph.link",
        "graph.unlink",
        "graph.link",
    ]


def test_auto_edges_cannot_be_removed_by_hand_and_foreign_edges_are_invisible(client, db, w, other):
    t1, t2 = new_task(client, w), new_task(client, w)
    a = user_actor(db, w)
    auto, _ = g._insert_edge(
        db,
        workspace_id=uuid.UUID(w.workspace_id),
        project_id=uuid.UUID(w.project_id),
        src=("task", t1),
        dst=("task", t2),
        rel="depends_on",
        meta={"source": "auto"},
        agent_id=None,
        user_id=a.user.id,
    )
    db.commit()
    with pytest.raises(ConflictError) as e:
        g.unlink(db, a, project_id=uuid.UUID(w.project_id), edge_id=auto.id)
    assert e.value.code == "auto_edge"
    # A caller of another workspace cannot name this edge through their own project either.
    with pytest.raises(NotFoundError):
        g.unlink(db, user_actor(db, other), project_id=uuid.UUID(other.project_id), edge_id=auto.id)


# ---- neighbors --------------------------------------------------------------------------------


def chain(client, db, w, n):
    ids = [new_task(client, w, f"T{i}") for i in range(n)]
    a = user_actor(db, w)
    for x, y in zip(ids, ids[1:], strict=False):
        do_link(db, a, w, ("task", x), ("task", y), "depends_on")
    return ids, a


def test_neighbors_respects_depth_direction_and_relations(client, db, w):
    ids, a = chain(client, db, w, 5)
    mid = ("task", ids[2])
    assert {n.id for n in walk(db, a, w, mid, depth=1).nodes} == {ids[1], ids[2], ids[3]}
    assert {n.id for n in walk(db, a, w, mid, depth=2).nodes} == set(ids)
    assert {n.id for n in walk(db, a, w, mid, depth=2, direction="out").nodes} == {
        ids[2],
        ids[3],
        ids[4],
    }
    assert {n.id for n in walk(db, a, w, mid, depth=2, direction="in").nodes} == {
        ids[0],
        ids[1],
        ids[2],
    }
    assert {n.id for n in walk(db, a, w, mid, depth=5, rels=["supersedes"]).nodes} == {ids[2]}
    view = walk(db, a, w, mid, depth=1)
    assert view.nodes[0].id == ids[2]  # root first, then nearest
    assert len(view.edges) == 2 and not view.truncated


def test_neighbors_returns_titles_and_statuses_never_bodies(client, db, w):
    m, t = new_memory(client, w, "Auth design"), new_task(client, w, "Build it")
    a = user_actor(db, w)
    do_link(db, a, w, ("memory", m), ("task", t), "derived_from")
    view = walk(db, a, w, ("memory", m))
    by_type = {n.type: n for n in view.nodes}
    assert by_type["memory"].title == "Auth design" and by_type["task"].title == "Build it"
    assert by_type["task"].status == "pending"
    assert "must never appear" not in repr(view.nodes) + repr([e.meta for e in view.edges])


def test_cycles_terminate_without_duplicates(client, db, w):
    ids, a = chain(client, db, w, 3)
    do_link(db, a, w, ("task", ids[2]), ("task", ids[0]), "depends_on")  # closes the loop
    view = walk(db, a, w, ("task", ids[0]), depth=5)
    assert sorted(n.id for n in view.nodes) == sorted(ids)
    assert len(view.edges) == 3


def test_depth_and_direction_are_validated(client, db, w):
    ids, a = chain(client, db, w, 2)
    for bad in (0, 6, -1):
        with pytest.raises(AppError) as e:
            walk(db, a, w, ("task", ids[0]), depth=bad)
        assert e.value.code == "invalid_depth" and e.value.status_code == 422
    with pytest.raises(AppError) as e:
        walk(db, a, w, ("task", ids[0]), direction="sideways")
    assert e.value.code == "invalid_direction"


def test_unknown_or_foreign_roots_are_the_same_404(client, db, w, other):
    a = user_actor(db, w)
    foreign = new_task(client, other)
    for root in (uuid.uuid4(), foreign):
        with pytest.raises(NotFoundError) as e:
            walk(db, a, w, ("task", root))
        assert e.value.message == "Item not found"


def test_node_cap_truncates_without_revealing_what_was_cut(client, db, w, monkeypatch):
    hub = new_task(client, w, "hub")
    a = user_actor(db, w)
    for i in range(4):
        do_link(db, a, w, ("task", hub), ("task", new_task(client, w, f"l{i}")))
    monkeypatch.setattr(g, "NODE_CAP", 3)
    view = walk(db, a, w, ("task", hub), depth=1)
    assert view.truncated and len(view.nodes) == 3 and view.nodes[0].id == hub


def test_unresolvable_nodes_are_dropped_silently(client, db, w):
    t = new_task(client, w)
    a = user_actor(db, w)
    ghost = uuid.uuid4()
    db.add(
        GraphEdge(
            workspace_id=uuid.UUID(w.workspace_id),
            project_id=uuid.UUID(w.project_id),
            src_type="task",
            src_id=t,
            dst_type="task",
            dst_id=ghost,
            rel="relates_to",
            created_by_user_id=a.user.id,
            meta={},
        )
    )
    db.commit()
    view = walk(db, a, w, ("task", t))
    assert [n.id for n in view.nodes] == [t] and view.edges == []
    assert str(ghost) not in repr(view.nodes)


def test_edges_in_another_project_never_appear(client, db, w):
    """Even a row that names this project's node but lives in another project is not followed."""
    r = client.post(
        f"{API}/projects",
        headers=w.user_headers,
        json={"workspace_id": w.workspace_id, "name": "second"},
    )
    p2 = uuid.UUID(r.json()["id"])
    t1, t2 = new_task(client, w), new_task(client, w)
    a = user_actor(db, w)
    db.add(
        GraphEdge(
            workspace_id=uuid.UUID(w.workspace_id),
            project_id=p2,
            src_type="task",
            src_id=t1,
            dst_type="task",
            dst_id=t2,
            rel="relates_to",
            created_by_user_id=a.user.id,
            meta={},
        )
    )
    db.commit()
    view = walk(db, a, w, ("task", t1))
    assert [n.id for n in view.nodes] == [t1] and view.edges == []


# ---- end_edges_for / orphans / reconcile ------------------------------------------------------


def test_end_edges_for_ends_every_edge_touching_a_node(client, db, w):
    ids, a = chain(client, db, w, 3)
    assert g.end_edges_for(db, "task", ids[1]) == 2
    db.commit()
    assert walk(db, a, w, ("task", ids[0]), depth=5).edges == []
    assert g.end_edges_for(db, "task", ids[1]) == 0


def test_find_orphans_reports_edges_whose_endpoint_is_gone(client, db, w):
    t = new_task(client, w)
    beta = uuid.UUID(w.agents["beta"].id)
    a = user_actor(db, w)
    do_link(db, a, w, ("task", t), ("agent", beta))
    assert g.find_orphans(db, uuid.UUID(w.workspace_id)) == []
    db.execute(ProjectAgent.__table__.delete().where(ProjectAgent.agent_id == beta))
    db.commit()
    orphans = g.find_orphans(db, uuid.UUID(w.workspace_id))
    assert [(o.dst_type, o.dst_id) for o in orphans] == [("agent", beta)]


def test_reconcile_reports_drift_between_source_rows_and_auto_edges(client, db, w):
    t1, t2 = new_task(client, w), new_task(client, w)
    project = uuid.UUID(w.project_id)
    assert g.reconcile(db, project).clean
    dep = TaskDependency(task_id=t1, depends_on_task_id=t2)
    db.add(dep)
    db.commit()
    report = g.reconcile(db, project)
    assert report.missing == [("task", t1, "depends_on", "task", t2)] and report.extra == []

    g._insert_edge(
        db,
        workspace_id=uuid.UUID(w.workspace_id),
        project_id=project,
        src=("task", t1),
        dst=("task", t2),
        rel="depends_on",
        meta={"source": "auto"},
        agent_id=None,
        user_id=user_actor(db, w).user.id,
    )
    db.commit()
    assert g.reconcile(db, project).clean
    db.delete(dep)
    db.commit()
    assert g.reconcile(db, project).extra == [("task", t1, "depends_on", "task", t2)]


def test_reconcile_sees_decision_supersession_and_memory_implementing_a_decision(client, db, w):
    old, new = new_decision(client, w, "Old"), new_decision(client, w, "New")
    db.execute(update(Decision).where(Decision.id == new).values(supersedes_id=old))
    m = new_memory(client, w)
    db.execute(update(Memory).where(Memory.id == m).values(meta={"decision_id": str(new)}))
    db.commit()
    keys = set(g.reconcile(db, uuid.UUID(w.project_id)).missing)
    assert keys == {
        ("decision", new, "supersedes", "decision", old),
        ("memory", m, "implements", "decision", new),
    }
