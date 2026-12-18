"""Project knowledge graph: directed edges between tasks, memory notes, decisions and agents.

Edges live in one Postgres table (`graph_edges`). Source-of-truth rows (task dependencies, decision
supersession, a memory note's `meta.decision_id`) stay authoritative; their services write the matching
edge in the same transaction (a later step). Explicit links come in through `link`.

Every edge sits inside one project: both endpoints must belong to it, so one ACL decision
(`access.project_for_actor`) covers the whole graph read or write. Reads return titles and statuses
only, never bodies, and silently drop anything that no longer resolves.
"""

import json
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime

from sqlalchemy import exists, func, select, text, tuple_, update
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.orm import Session

from app.models import Agent, Decision, GraphEdge, Memory, ProjectAgent, Task, TaskDependency
from app.models.enums import GraphNodeType, GraphRel
from app.services import access, audit_service
from app.services.actor import Actor
from app.utils.errors import AppError, ConflictError, NotFoundError
from app.utils.secrets_scan import find_secret

MAX_DEPTH = 5
NODE_CAP = 200
EDGE_CAP = 500
MAX_EDGES_PER_NODE = 200
MAX_EDGES_PER_PROJECT = 20_000
MAX_NOTE = 500
QUERY_TIMEOUT_MS = 2000

SOURCE_AUTO = "auto"
SOURCE_MANUAL = "manual"
# Relations that have a source-of-truth row today; `reconcile` only checks these.
RECONCILED_RELS = (GraphRel.DEPENDS_ON, GraphRel.SUPERSEDES, GraphRel.IMPLEMENTS)

NodeRef = tuple[str, uuid.UUID]
EdgeKey = tuple[str, uuid.UUID, str, str, uuid.UUID]  # src_type, src_id, rel, dst_type, dst_id


@dataclass
class GraphNode:
    type: str
    id: uuid.UUID
    title: str
    status: str | None = None


@dataclass
class GraphView:
    nodes: list[GraphNode]
    edges: list[GraphEdge]
    truncated: bool = False


@dataclass
class ReconcileReport:
    missing: list[EdgeKey] = field(default_factory=list)  # implied by a source row, no edge
    extra: list[EdgeKey] = field(default_factory=list)  # auto edge whose source row is gone

    @property
    def clean(self) -> bool:
        return not self.missing and not self.extra


# ---- validation -------------------------------------------------------------------------------


def _node_type(value: str) -> str:
    try:
        return GraphNodeType(value).value
    except ValueError:
        raise AppError(
            f"Unknown item type '{value}'", code="invalid_node_type", status_code=422
        ) from None


def _rel(value: str) -> str:
    try:
        return GraphRel(value).value
    except ValueError:
        raise AppError(f"Unknown relation '{value}'", code="invalid_rel", status_code=422) from None


def _note_meta(note: str | None, *, source: str, actor: Actor | None) -> dict:
    """The only client-supplied field is a short note; everything else is server-set."""
    meta: dict = {"source": source}
    if actor is not None:
        meta["actor_kind"] = actor.actor_type.value
    if note is not None:
        note = note.strip()
        if len(note) > MAX_NOTE:
            raise AppError(f"Note too long ({MAX_NOTE} characters max)", code="invalid_note")
        if note:
            meta["note"] = note
    found = find_secret(json.dumps(meta))
    if found:
        raise AppError(
            f"Refusing to store what looks like a credential ({found}). "
            "Keep secrets out of project links.",
            code="secret_detected",
        )
    return meta


def _audit(db: Session, actor: Actor, edge: GraphEdge, action: str) -> None:
    # The note is deliberately not copied into the audit log.
    audit_service.record(
        db,
        action=action,
        actor_type=actor.actor_type,
        actor_id=actor.actor_id,
        workspace_id=edge.workspace_id,
        resource_type="graph_edge",
        resource_id=edge.id,
        meta={
            "rel": edge.rel,
            "src_type": edge.src_type,
            "src_id": str(edge.src_id),
            "dst_type": edge.dst_type,
            "dst_id": str(edge.dst_id),
            "project_id": str(edge.project_id),
        },
    )


# ---- node resolution --------------------------------------------------------------------------


def _load_nodes(
    db: Session, project_id: uuid.UUID, refs: list[NodeRef]
) -> dict[NodeRef, GraphNode]:
    """Nodes that exist AND belong to this project. Anything else is simply absent."""
    by_type: dict[str, set[uuid.UUID]] = {}
    for t, i in refs:
        by_type.setdefault(t, set()).add(i)
    out: dict[NodeRef, GraphNode] = {}

    def add(t: str, rows) -> None:
        for r in rows:
            status = getattr(r[2], "value", r[2]) if len(r) > 2 else None
            out[(t, r[0])] = GraphNode(t, r[0], r[1], status)

    if ids := by_type.get(GraphNodeType.TASK.value):
        add(
            "task",
            db.execute(
                select(Task.id, Task.title, Task.status).where(
                    Task.project_id == project_id, Task.id.in_(ids)
                )
            ),
        )
    if ids := by_type.get(GraphNodeType.MEMORY.value):
        add(
            "memory",
            db.execute(
                select(Memory.id, Memory.title).where(
                    Memory.project_id == project_id, Memory.is_current, Memory.id.in_(ids)
                )
            ),
        )
    if ids := by_type.get(GraphNodeType.DECISION.value):
        add(
            "decision",
            db.execute(
                select(Decision.id, Decision.title, Decision.status).where(
                    Decision.project_id == project_id, Decision.id.in_(ids)
                )
            ),
        )
    if ids := by_type.get(GraphNodeType.AGENT.value):
        add(
            "agent",
            db.execute(
                select(Agent.id, Agent.name, Agent.status)
                .join(ProjectAgent, ProjectAgent.agent_id == Agent.id)
                .where(ProjectAgent.project_id == project_id, Agent.id.in_(ids))
            ),
        )
    return out


def _node_clause(t: str, i: uuid.UUID):
    return (
        (GraphEdge.src_type == t) & (GraphEdge.src_id == i),
        (GraphEdge.dst_type == t) & (GraphEdge.dst_id == i),
    )


# ---- writes -----------------------------------------------------------------------------------


def _existing(db, src: NodeRef, rel: str, dst: NodeRef) -> GraphEdge | None:
    return db.scalar(
        select(GraphEdge).where(
            GraphEdge.is_current,
            GraphEdge.src_type == src[0],
            GraphEdge.src_id == src[1],
            GraphEdge.rel == rel,
            GraphEdge.dst_type == dst[0],
            GraphEdge.dst_id == dst[1],
        )
    )


def _check_limits(db: Session, project_id: uuid.UUID, src: NodeRef, dst: NodeRef) -> None:
    for t, i in (src, dst):
        a, b = _node_clause(t, i)
        n = db.scalar(
            select(func.count()).select_from(GraphEdge).where(GraphEdge.is_current, a | b)
        )
        if n >= MAX_EDGES_PER_NODE:
            raise ConflictError(
                f"This item already has {MAX_EDGES_PER_NODE} links", code="graph_limit"
            )
    total = db.scalar(
        select(func.count())
        .select_from(GraphEdge)
        .where(GraphEdge.is_current, GraphEdge.project_id == project_id)
    )
    if total >= MAX_EDGES_PER_PROJECT:
        raise ConflictError("This project reached its link limit", code="graph_limit")


def link(
    db: Session,
    actor: Actor,
    *,
    project_id: uuid.UUID,
    src_type: str,
    src_id: uuid.UUID,
    dst_type: str,
    dst_id: uuid.UUID,
    rel: str,
    note: str | None = None,
) -> tuple[GraphEdge, bool]:
    """Creates an explicit edge. Idempotent: linking twice returns the existing edge.

    Returns (edge, created). Both endpoints must exist in this project; a missing or foreign
    endpoint is a plain 404, so the call cannot be used to probe other projects."""
    project = access.project_for_actor(db, actor, project_id, write=True)
    src = (_node_type(src_type), src_id)
    dst = (_node_type(dst_type), dst_id)
    rel = _rel(rel)
    if src == dst:
        raise AppError("An item cannot link to itself", code="invalid_edge", status_code=422)
    meta = _note_meta(note, source=SOURCE_MANUAL, actor=actor)
    nodes = _load_nodes(db, project.id, [src, dst])
    if src not in nodes or dst not in nodes:
        raise NotFoundError("Item not found")
    edge, created = _insert_edge(
        db,
        workspace_id=project.workspace_id,
        project_id=project.id,
        src=src,
        dst=dst,
        rel=rel,
        meta=meta,
        agent_id=actor.agent_id,
        user_id=actor.user.id if actor.user else None,
    )
    if created:
        _audit(db, actor, edge, "graph.link")
    db.commit()
    return edge, created


def _insert_edge(
    db: Session,
    *,
    workspace_id: uuid.UUID,
    project_id: uuid.UUID,
    src: NodeRef,
    dst: NodeRef,
    rel: str,
    meta: dict,
    agent_id: uuid.UUID | None,
    user_id: uuid.UUID | None,
) -> tuple[GraphEdge, bool]:
    """Shared by explicit links and (later) the auto-edge hooks. No auth, no commit."""
    if (edge := _existing(db, src, rel, dst)) is not None:
        return edge, False
    _check_limits(db, project_id, src, dst)
    edge = GraphEdge(
        workspace_id=workspace_id,
        project_id=project_id,
        src_type=src[0],
        src_id=src[1],
        dst_type=dst[0],
        dst_id=dst[1],
        rel=rel,
        created_by_agent_id=agent_id,
        created_by_user_id=user_id,
        meta=meta,
    )
    try:
        with db.begin_nested():
            db.add(edge)
            db.flush()
    except IntegrityError:
        # A concurrent link won the race on the partial unique index.
        winner = _existing(db, src, rel, dst)
        if winner is None:
            raise
        return winner, False
    return edge, True


def unlink(db: Session, actor: Actor, *, project_id: uuid.UUID, edge_id: uuid.UUID) -> GraphEdge:
    """Ends an explicit edge (history is kept). Edges that mirror a source row cannot be removed here."""
    project = access.project_for_actor(db, actor, project_id, write=True)
    edge = db.get(GraphEdge, edge_id)
    if edge is None or edge.project_id != project.id or not edge.is_current:
        raise NotFoundError("Link not found")
    if (edge.meta or {}).get("source") == SOURCE_AUTO:
        raise ConflictError(
            "This link follows its source item and cannot be removed by hand", code="auto_edge"
        )
    edge.is_current = False
    edge.ended_at = datetime.now(UTC)
    db.flush()
    _audit(db, actor, edge, "graph.unlink")
    db.commit()
    return edge


def end_edges_for(db: Session, node_type: str, node_id: uuid.UUID) -> int:
    """Ends every current edge touching a node (call this before hard-deleting the node).

    Part of the caller's transaction: no auth, no commit. Returns how many edges were ended."""
    a, b = _node_clause(_node_type(node_type), node_id)
    result = db.execute(
        update(GraphEdge)
        .where(GraphEdge.is_current, a | b)
        .values(is_current=False, ended_at=datetime.now(UTC))
    )
    return result.rowcount or 0


# ---- reads ------------------------------------------------------------------------------------

_WALK_SQL = text(
    """
WITH RECURSIVE walk(node_type, node_id, depth) AS (
  SELECT CAST(:root_type AS text), CAST(:root_id AS uuid), 0
  UNION
  SELECT n.next_type, n.next_id, w.depth + 1
  FROM walk w
  CROSS JOIN LATERAL (
    SELECT CAST(e.dst_type AS text) AS next_type, e.dst_id AS next_id
      FROM graph_edges e
     WHERE CAST(:dir_out AS boolean)
       AND e.workspace_id = CAST(:ws AS uuid) AND e.project_id = CAST(:pid AS uuid)
       AND e.is_current AND e.rel = ANY(CAST(:rels AS text[]))
       AND e.src_type = w.node_type AND e.src_id = w.node_id
    UNION ALL
    SELECT CAST(e.src_type AS text), e.src_id
      FROM graph_edges e
     WHERE CAST(:dir_in AS boolean)
       AND e.workspace_id = CAST(:ws AS uuid) AND e.project_id = CAST(:pid AS uuid)
       AND e.is_current AND e.rel = ANY(CAST(:rels AS text[]))
       AND e.dst_type = w.node_type AND e.dst_id = w.node_id
  ) n
  WHERE w.depth < :depth
)
SELECT node_type, node_id, MIN(depth) AS d
  FROM walk GROUP BY node_type, node_id
 ORDER BY d, node_type, node_id
 LIMIT :lim
"""
)


def neighbors(
    db: Session,
    actor: Actor,
    *,
    project_id: uuid.UUID,
    root_type: str,
    root_id: uuid.UUID,
    depth: int = 2,
    direction: str = "both",
    rels: list[str] | None = None,
) -> GraphView:
    """Everything within `depth` hops of a root, as titles and statuses only.

    Cycles are harmless (the set of (node, depth) pairs is deduplicated and depth is capped). A node
    that does not resolve in this project is dropped, together with its edges, without a trace."""
    project = access.project_for_actor(db, actor, project_id, write=False)
    root: NodeRef = (_node_type(root_type), root_id)
    if not 1 <= depth <= MAX_DEPTH:
        raise AppError(
            f"depth must be between 1 and {MAX_DEPTH}", code="invalid_depth", status_code=422
        )
    if direction not in ("out", "in", "both"):
        raise AppError(
            "direction must be out, in or both", code="invalid_direction", status_code=422
        )
    rel_list = [_rel(r) for r in rels] if rels else [r.value for r in GraphRel]
    if root not in _load_nodes(db, project.id, [root]):
        raise NotFoundError("Item not found")

    previous = db.execute(text("SHOW statement_timeout")).scalar()
    db.execute(
        text("SELECT set_config('statement_timeout', :v, true)"), {"v": str(QUERY_TIMEOUT_MS)}
    )
    try:
        rows = db.execute(
            _WALK_SQL,
            {
                "root_type": root[0],
                "root_id": str(root[1]),
                "dir_out": direction in ("out", "both"),
                "dir_in": direction in ("in", "both"),
                "ws": str(project.workspace_id),
                "pid": str(project.id),
                "rels": rel_list,
                "depth": depth,
                "lim": NODE_CAP + 1,
            },
        ).all()
    except DBAPIError:
        db.rollback()  # also resets the local statement_timeout
        raise AppError(
            "That graph is too large to expand; use a smaller depth or filter by relation",
            code="graph_too_large",
            status_code=422,
        ) from None
    db.execute(text("SELECT set_config('statement_timeout', :v, true)"), {"v": previous})

    truncated = len(rows) > NODE_CAP
    refs: list[NodeRef] = [(r[0], r[1]) for r in rows[:NODE_CAP]]
    loaded = _load_nodes(db, project.id, refs)
    nodes = [loaded[ref] for ref in refs if ref in loaded]  # walk order: nearest first
    if not nodes:
        return GraphView([], [], truncated)

    keys = [(n.type, n.id) for n in nodes]
    edge_rows = list(
        db.scalars(
            select(GraphEdge)
            .where(
                GraphEdge.workspace_id == project.workspace_id,
                GraphEdge.project_id == project.id,
                GraphEdge.is_current,
                GraphEdge.rel.in_(rel_list),
                tuple_(GraphEdge.src_type, GraphEdge.src_id).in_(keys),
                tuple_(GraphEdge.dst_type, GraphEdge.dst_id).in_(keys),
            )
            .order_by(GraphEdge.created_at, GraphEdge.id)
            .limit(EDGE_CAP + 1)
        )
    )
    if len(edge_rows) > EDGE_CAP:
        truncated = True
        edge_rows = edge_rows[:EDGE_CAP]
    return GraphView(nodes, edge_rows, truncated)


# ---- integrity checks (admin/test use; no access check, never exposed by a route) ----------------


def find_orphans(db: Session, workspace_id: uuid.UUID) -> list[GraphEdge]:
    """Current edges with an endpoint that no longer resolves (deleted, stale memory version, or an
    agent that left the project)."""
    found: dict[uuid.UUID, GraphEdge] = {}
    for end in ("src", "dst"):
        type_col, id_col = getattr(GraphEdge, f"{end}_type"), getattr(GraphEdge, f"{end}_id")
        checks = {
            "task": ~exists().where(Task.id == id_col, Task.project_id == GraphEdge.project_id),
            "memory": ~exists().where(
                Memory.id == id_col, Memory.is_current, Memory.project_id == GraphEdge.project_id
            ),
            "decision": ~exists().where(
                Decision.id == id_col, Decision.project_id == GraphEdge.project_id
            ),
            "agent": ~exists().where(
                ProjectAgent.agent_id == id_col, ProjectAgent.project_id == GraphEdge.project_id
            ),
        }
        for node_type, missing in checks.items():
            for edge in db.scalars(
                select(GraphEdge).where(
                    GraphEdge.workspace_id == workspace_id,
                    GraphEdge.is_current,
                    type_col == node_type,
                    missing,
                )
            ):
                found[edge.id] = edge
    return list(found.values())


def _expected_auto_edges(db: Session, project_id: uuid.UUID) -> set[EdgeKey]:
    expected: set[EdgeKey] = set()
    task_ids = set(db.scalars(select(Task.id).where(Task.project_id == project_id)))
    for dep in db.scalars(select(TaskDependency).where(TaskDependency.task_id.in_(task_ids))):
        if dep.depends_on_task_id in task_ids:
            expected.add(
                ("task", dep.task_id, GraphRel.DEPENDS_ON.value, "task", dep.depends_on_task_id)
            )
    decision_ids = set(db.scalars(select(Decision.id).where(Decision.project_id == project_id)))
    for d in db.scalars(select(Decision).where(Decision.project_id == project_id)):
        if d.supersedes_id in decision_ids:
            expected.add(("decision", d.id, GraphRel.SUPERSEDES.value, "decision", d.supersedes_id))
    for m in db.scalars(select(Memory).where(Memory.project_id == project_id, Memory.is_current)):
        raw = (m.meta or {}).get("decision_id")
        try:
            did = uuid.UUID(str(raw)) if raw else None
        except ValueError:
            did = None
        if did in decision_ids:
            expected.add(("memory", m.id, GraphRel.IMPLEMENTS.value, "decision", did))
    return expected


def reconcile(db: Session, project_id: uuid.UUID) -> ReconcileReport:
    """Compares the edges implied by source rows with the auto edges that exist. Reports only."""
    expected = _expected_auto_edges(db, project_id)
    actual: set[EdgeKey] = set()
    for e in db.scalars(
        select(GraphEdge).where(
            GraphEdge.project_id == project_id,
            GraphEdge.is_current,
            GraphEdge.rel.in_([r.value for r in RECONCILED_RELS]),
        )
    ):
        if (e.meta or {}).get("source") == SOURCE_AUTO:
            actual.add((e.src_type, e.src_id, e.rel, e.dst_type, e.dst_id))
    return ReconcileReport(
        missing=sorted(expected - actual, key=str), extra=sorted(actual - expected, key=str)
    )
