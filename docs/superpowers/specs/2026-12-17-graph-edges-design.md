# Project knowledge graph on Postgres (`graph_edges`) — design

Status: **approved** (2026-12-17; open choices 1-5 decided, choice 6 left open for implementation).
Design only; no code, migration or tests written.

## 1. Goal and non-goals

**Goal.** Let people and agents ask "what is related to this?" across tasks, memory notes, decisions and agents:
why a decision exists, which tasks it blocks, what a task produced, what a note superseded. One generic,
permission-checked edge table inside Postgres, with no second database.

**Non-goals (v1).**
- No Neo4j. If we ever add it, it is a read-only projection rebuilt from this table (see §12).
- No chat messages as nodes (see §9).
- No file or code nodes and no `touches_file` relation. File/code-level call graphs come from GitNexus, a local
  developer index (`.gitnexus/`, git-ignored). The backend must never depend on it at runtime.
- No free-text edge inference. Every edge is created by a service that knows the link or by an explicit `link` call.

## 2. Ground truth in the repo today

| Fact | Where | Consequence |
|---|---|---|
| Migration head is **0014** | `backend/migrations/versions/0014_workspace_invites.py` | This migration is **0015**, `down_revision = "0014"`. (0008 is the orchestrator column; the brief's "0009" is taken.) |
| `Memory` has `workspace_id` + `project_id`, versioned rows (`supersedes_id`, `is_current`) | `models/knowledge.py` | Edges that point at a memory must survive new versions (§4.3). |
| `Decision` has `project_id` but **no** `workspace_id`; `supersedes_id`; `status` | `models/knowledge.py` | Workspace is derived from the project. |
| `TaskDependency(task_id, depends_on_task_id)` exists | `models/tasks.py` | Already an edge table; stays the source of truth, mirrored into edges (§5). |
| `memory.meta.decision_id` is already read by `_decision_locked` | `services/memory_service.py` | A natural source of `implements` edges. |
| Secret scan: `find_secret(title, content, json(meta))`, 16 000-byte meta cap | `memory_service._validate_payload` | Reused for edge `meta` (§7). |
| Authorization funnels through `access.project_for_actor(db, actor, project_id, write=…)`: agents must be project members; users need workspace VIEWER (read) / MEMBER (write) | `services/access.py` | Every graph route uses it. Non-members get 404. |
| Hard deletes of node-like rows exist **only** for agents (`agent_service.py:342`); tasks, memory and decisions are never hard-deleted; workspace/project removal relies on FK cascade | services grep | The "delete hook" surface is small (§8). |
| Every route needs a `PROBES` entry or `test_every_route_has_an_authorization_probe` fails | `tests/test_authorization_matrix.py` | §7.4. |

## 3. Schema (migration 0015)

Table `graph_edges`:

| column | type | notes |
|---|---|---|
| `id` | uuid pk | `uuid_pk` helper |
| `workspace_id` | uuid, FK `workspaces` ON DELETE CASCADE, indexed | always set |
| `project_id` | uuid, FK `projects` ON DELETE CASCADE, nullable | v1: always set (see rule 2 below); nullable is reserved for future workspace-level nodes |
| `src_type`, `src_id` | text, uuid | `src_type` in the node set |
| `dst_type`, `dst_id` | text, uuid | |
| `rel` | text | enum-checked |
| `created_by_agent_id` | uuid FK `agents` SET NULL, nullable | |
| `created_by_user_id` | uuid FK `users` SET NULL, nullable | |
| `meta` | jsonb, default `{}` | note/reason/source; secret-scanned; max 4 000 bytes |
| `is_current` | bool, default true | superseded or removed edges stay as history |
| `created_at` | timestamptz | |
| `ended_at` | timestamptz, nullable | set when `is_current` becomes false |

Constraints and indexes:
- `CHECK (created_by_agent_id IS NOT NULL OR created_by_user_id IS NOT NULL)` — same as `memory.has_creator`.
  System-generated auto-edges attribute to the actor that triggered the write.
- `CHECK (src_type IN ('task','memory','decision','agent'))`, same for `dst_type`.
- `CHECK (rel IN ('depends_on','supersedes','derived_from','implements','relates_to'))`. Strings, not a Postgres
  enum type, so adding a relation later is a constraint swap, not an enum migration. Python holds the
  canonical `GraphRel` / `GraphNodeType` `StrEnum`s next to `MemoryCategory`.
- `CHECK (NOT (src_type = dst_type AND src_id = dst_id))` — no self edges.
- Partial unique index: `UNIQUE (src_type, src_id, rel, dst_type, dst_id) WHERE is_current`. Linking twice is
  idempotent and returns the existing edge.
- Lookup indexes for both directions: `(workspace_id, src_type, src_id) WHERE is_current` and
  `(workspace_id, dst_type, dst_id) WHERE is_current`; plus `(project_id)`.

Rules enforced in the service (they cannot be expressed as FKs because endpoints point at four tables):
1. **Endpoint existence.** Both endpoints are loaded and must exist.
2. **Same project.** Both endpoints must belong to `project_id` (agent nodes: must be a `ProjectAgent` of it).
   Cross-project and cross-workspace edges are rejected in v1. This is the single rule that keeps edges inside
   one ACL boundary.
3. `workspace_id` is taken from the project, never from the request body.

Relations (directed; "src REL dst"):

| rel | meaning | typical endpoints | v1 source |
|---|---|---|---|
| `depends_on` | src cannot start/finish before dst | task → task | mirror of `task_dependencies` |
| `supersedes` | src replaces dst | decision → decision, memory → memory | mirror of `Decision.supersedes_id` |
| `derived_from` | src was produced because of dst | memory → task, decision → task | auto + `link` |
| `implements` | src carries out dst | task → decision, memory → decision | auto (from `memory.meta.decision_id`) + `link` |
| `relates_to` | untyped association | any → any | `link` only |

Agents as nodes are for `link` and display (e.g. `relates_to`); `assigned_to` is not a relation because
`Task.assignee` is already authoritative.

## 4. Edge lifecycle

### 4.1 Source of truth
`task_dependencies`, `Decision.supersedes_id` and `memory.meta.decision_id` remain the source of truth.
(`Memory.supersedes_id` is version history, handled by re-pointing in 4.3, not by `supersedes` edges.) Their services write the matching edge **in the same transaction**. The edge table is a
queryable projection plus the home for explicit links. `graph_service.reconcile(project_id)` recomputes the
auto-edges from the sources and reports differences; it runs in tests and as an admin command, never
silently in a request.

### 4.2 Backfill
Migration 0015 creates the table and backfills `depends_on` and `supersedes` from existing rows (insert-select,
`is_current = true`, creator = the row's creator when known, otherwise the project's workspace owner user).
Memory `implements` edges are backfilled from `meta.decision_id` where the decision exists in the same project.

### 4.3 Versioned memory
A memory update creates a new row. Edges are re-pointed: in `update_memory`, in the same transaction, current
edges touching the old version id are ended (`is_current = false`, `ended_at`) and re-created on the new id.
Reads therefore always show the current version; history stays queryable. (Alternative in §13.)

### 4.4 Auto-edge sources (v1)
- **Task dependencies:** on dependency create → `depends_on` (task → depends_on task); on removal → end the edge.
- **Decisions:** `record_decision(supersedes_id=…)` → `supersedes`. A decision proposed with `task_id` in its
  payload (new optional field) → `derived_from`. Approve/reject do not change edges; status is on the node.
- **Memory:** `save_memory` with `meta.decision_id` → `implements`; with `meta.task_id` → `derived_from`. A new
  version carries edges forward (§4.3).
- **Task results:** a result that saves a memory note links it via the memory's `meta.task_id`; the result row
  itself is not a node. *Verify at implementation time which service call the runner's completion path uses; the
  link must be made there, not inferred afterwards.*

## 5. Link tool and REST API

All routes live in a new `app/api/graph.py`, reuse `AnyPrincipal`/`DbSession`, and call `graph_service`, which
calls `access.project_for_actor` first.

| route | auth | behavior |
|---|---|---|
| `POST /projects/{project_id}/graph/edges` | `write=True` (user MEMBER+; agent must be a project member) | body `{src_type, src_id, dst_type, dst_id, rel, meta?}`. Idempotent. Returns the edge. 201 new / 200 existing. |
| `DELETE /projects/{project_id}/graph/edges/{edge_id}` | `write=True` | Ends the edge (`is_current = false`); 404 if the edge is not in this project. Only explicit edges (`meta.source != "auto"`) can be removed by hand; auto-edges follow their source. |
| `GET /projects/{project_id}/graph` | `write=False` | Query: `root=task:<uuid>` (type:id), `depth` 1–5 (default 2), `direction=out|in|both` (default both), `rels=` (repeatable). Returns `{nodes, edges, truncated}`. |

MCP tools (same service layer, same checks, matching existing naming in `app/mcp/agent_tools.py`):
`link_items(project_id, src, dst, rel, note?)`, `unlink_items(project_id, edge_id)`,
`get_related(project_id, root, depth?)`. An agent that is not a project member gets the same `PermissionDenied` as
`save_project_memory`.

### 5.1 Traversal query
A single recursive CTE, parameterised, never string-built. Rows are `(node_type, node_id, depth)` combined with
`UNION` (not `UNION ALL`), so revisiting a node at the same depth adds nothing: cycles terminate, and the work
is bounded by nodes x depth instead of by the number of distinct paths (a path-array guard is exponential on a
dense graph). The root is always depth 0; the result is `MIN(depth)` per node, ordered nearest-first.

```sql
WITH RECURSIVE walk(node_type, node_id, depth) AS (
  SELECT :root_type, :root_id, 0
  UNION
  SELECT n.next_type, n.next_id, w.depth + 1
  FROM walk w
  CROSS JOIN LATERAL (
    SELECT e.dst_type AS next_type, e.dst_id AS next_id FROM graph_edges e
     WHERE :dir_out AND e.workspace_id = :ws AND e.project_id = :pid AND e.is_current
       AND e.rel = ANY(:rels) AND e.src_type = w.node_type AND e.src_id = w.node_id
    UNION ALL
    SELECT e.src_type, e.src_id FROM graph_edges e
     WHERE :dir_in AND e.workspace_id = :ws AND e.project_id = :pid AND e.is_current
       AND e.rel = ANY(:rels) AND e.dst_type = w.node_type AND e.dst_id = w.node_id
  ) n
  WHERE w.depth < :depth
)
SELECT node_type, node_id, MIN(depth) AS d FROM walk
 GROUP BY node_type, node_id ORDER BY d, node_type, node_id LIMIT :node_cap_plus_one;
```

Hard limits: `1 <= depth <= 5` (422 otherwise), `node_cap = 200`, `edge_cap = 500`, and a 2 s statement
timeout for this query only (restored afterwards; a timeout returns 422 `graph_too_large`). If a cap is hit,
`truncated: true`; nothing else about what was cut is revealed. Edges returned are the current edges among the
returned nodes only.

## 6. Reads without leaking existence

The walk is already restricted to one project by the SQL, and the caller was authorized for that project, so
the common case needs no per-node check. Defence in depth, in `graph_service.hydrate`:
1. Load node titles in one query per node type, filtered by `project_id = :pid` (and `is_current` for memory).
2. **Drop** any node that fails to load (deleted, wrong project via bad data, not current). Drop edges that touch a
   dropped node. Never return a placeholder, a count of dropped items, or an error naming one.
3. An unknown or inaccessible `root` returns the same 404 as a root that does not exist.
4. Titles are returned only for nodes that passed step 1. Task status and decision status are included; task
   result contents and memory `content` are **not** (the graph shows titles, not bodies). A caller who wants a
   body uses the existing `GET /memory/{id}`, which does its own check.

## 7. Security

### 7.1 Secrets in `meta`
`graph_service._validate_edge` runs `find_secret(json.dumps(meta))` (same function and error code as memory:
`secret_detected`, "Keep secrets out of …") and rejects `meta` over 4 000 bytes. The only free-text field is
`meta.note` (max 500 chars); everything else in `meta` is server-set (`source: "auto" | "manual"`,
`actor_kind`, and the source row id for auto-edges). Unknown `meta` keys from clients are dropped, not stored.

### 7.2 Abuse limits
At most 200 current edges per node (either direction) and 20 000 per project; writes beyond that return
`conflict` with code `graph_limit`. This stops an agent from turning the table into a write amplifier. Agent
writes are additionally covered by the existing per-token rate limit.

### 7.3 Audit
`graph_service` calls `audit_service.record` for `graph.link` and `graph.unlink`, with `resource_type =
"graph_edge"`, the edge id, and `meta = {rel, src_type, src_id, dst_type, dst_id, project_id}`. `meta.note`
is **not** copied into the audit log. Auto-edges are audited once per source action as part of that
action's own audit entry, not as separate `graph.link` rows. Reads are not audited.

### 7.4 Authorization matrix (`tests/test_authorization_matrix.py`)
New probes, each replayed as no-credentials, stranger user, stranger agent and viewer:

```python
P("POST", "/projects/{project_id}/graph/edges",
  {"src_type": "task", "src_id": "{task_id}", "dst_type": "task", "dst_id": "{task_id2}", "rel": "relates_to"},
  write=True),
P("DELETE", "/projects/{project_id}/graph/edges/{edge_id}", write=True),
P("GET", "/projects/{project_id}/graph", query={"root": "task:{task_id}"}),
```
(`{edge_id}`/`{task_id2}` need fixtures added to `make_world`.) Expected: strangers get 403/404 and none of A's ids
appear in the body; a viewer gets 200 on GET and 403 on POST/DELETE. The route-coverage test then passes.

### 7.5 Further tests
- Cross-project and cross-workspace `link` is rejected (404, no oracle on which half was wrong).
- Cycle: `depends_on` loop A→B→A walks without repeating nodes; depth 6 → 422; node cap sets `truncated`.
- Secret in `meta`/`note` is rejected and not stored; secret never appears in the audit row.
- Idempotent re-link; unlink of an auto-edge is refused; memory update re-points edges (old version history kept).
- Reconcile: delete a `task_dependencies` row directly → `reconcile` reports the drift.
- Postgres is required (recursive CTE, partial indexes), as for the existing integration suite.

## 8. Deletes and orphans

- **Tasks, memory, decisions are not hard-deleted today.** Their edges need no hook now, but a test lists the
  `db.delete(` call sites in `app/services` and fails when a node-type delete appears without a
  `graph_service.end_edges_for(node)` call, so a future delete cannot silently orphan edges.
- **Agents** are hard-deleted (`agent_service.py:342`): that function calls `end_edges_for("agent", id)` first.
- **Project / workspace removal** is covered by the FK cascades on `project_id` / `workspace_id`.
- **Orphan check:** `graph_service.find_orphans(workspace_id)` (and an admin command) reports current edges whose
  endpoint no longer exists. CI runs it against the test database after the suite.

## 9. Chat messages are out of v1
Messages are the most sensitive and highest-churn data (edits, deletes, DM and channel privacy that differs per
participant). A graph that links to them would need per-message ACLs and delete hooks. A "this decision came
from that thread" link can be stored as plain text in the decision's `rationale` for now.

## 10. What GitNexus covers instead
File-level and call-level questions ("what calls this function", "what breaks if I change it") are answered by
the GitNexus index of the repo (`npx gitnexus analyze`, index in `.gitnexus/`, git-ignored). That is a
developer tool, not part of the product, and the two graphs are not joined. `touches_file` is not added because
file paths are not rows, and text nodes would duplicate and go stale against the code graph.

## 11. Phase 2: surfacing "Related" (not in v1)
- **Web dashboard:** a "Related" section on task and memory detail pages from `GET …/graph?depth=1`.
- **ORCA panel:** the tabs are **Pulse, Tasks, Chat, More** (Projects and Memory are routes reached from them).
  "Related" would appear on the task detail route and the Memory view, via a new typed worker handler
  `cb.related` (strict input validation, one fixed server origin, no generic proxy), keeping the panel's no-network
  rule. The 220 px layout shows a flat list of titles with a rel chip, no graph drawing.
- Both are read-only. Creating links from the UI is a later decision.

## 12. Neo4j later (optional)
If deep multi-hop analytics become necessary, a one-way job exports `graph_edges` plus node titles into Neo4j.
Postgres stays the source of truth; Neo4j holds no data that is not derivable, and its credentials are never given
to the runner or the panel. Not planned.

## 13. Decisions and open choices
Decided (approved 2026-12-17, all as recommended):
1. **Memory versions:** edges are re-pointed to the new version row on each update; old edges are ended and kept as history. (Rejected: a stable "memory family" id.)
2. **Cross-project edges:** forbidden in v1, so every edge stays inside one ACL boundary.
3. **Agents as nodes:** kept, used by `relates_to` and display; there is no UI for them yet.
4. **Creator of backfilled/auto edges:** the triggering actor, not a dedicated system identity.
5. **Delete semantics:** unlink ends the edge (`is_current = false`, `ended_at` set); rows are not hard-deleted.

Still open (resolve during implementation):
6. **Where task-result links are made:** confirm the exact service call the runner's completion path uses to save memory (see 4.4); the link must be created there, not inferred afterwards.

## 14. Build order (once approved)
1. Migration 0015 + model + `graph_service` (`link`, `unlink`, `neighbors`, `end_edges_for`, `reconcile`,
   `find_orphans`) with unit tests, including cross-workspace isolation and caps.
2. Auto-edges from dependencies, decisions and memory, with the backfill.
3. REST routes + MCP tools, `PROBES` entries, audit assertions.
4. Phase 2 UI only after 1-3 are green.
