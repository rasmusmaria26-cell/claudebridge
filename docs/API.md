# REST API (`/api/v1`)

Interactive docs: `/docs` (OpenAPI at `/openapi.json`). Errors are always
`{"error": {"code": "...", "message": "...", "details"?: [...]}}`.

## Implemented
| Method & path | Auth | Notes |
|---|---|---|
| `GET /health` | none | 503 + `database: unavailable` if Postgres is down |
| `POST /auth/signup` | none | Creates user + initial workspace (owner). Password min 12 chars. 409 `email_taken` |
| `POST /auth/login` | none | Returns access JWT (15 min) + rotating refresh token. Same 401 for unknown email / wrong password |
| `POST /auth/refresh` | refresh token | Rotates; replaying a used token revokes the whole token family |
| `POST /auth/logout` | refresh token | Idempotent (204) |
| `GET /auth/me` | Bearer access token | User and workspace memberships |

`signup` is an addition to the spec's route list: a user must exist before anything else can.
Everything else in the spec's route list lands in its milestone.

## Added in Milestone 2
Principals: a **user** (JWT) or an **agent** (`Authorization: Bearer cbat_...`). Identity always comes from the credential.
User endpoints take `workspace_id`; agents are pinned to their own workspace. Non-members get `404` (no tenant leakage).

| Method & path | Principal | Notes |
|---|---|---|
| `POST /agents/register` | user (member+) | Creates the agent and returns its token **once** |
| `GET /agents`, `GET /agents/{id}` | user or agent | Effective status (`offline` after 90 s without heartbeat) |
| `POST /agents/heartbeat` | agent | `{status, runner_version, health}` |
| `POST /agents/sync` | agent only (user tokens get `403`) | One round-trip for an interactive Claude Code hook. Body (all optional): `{status, runner_version, health (default {"mode":"interactive_hook"}), include_pending (default true), all_unread (default false), limit (1-50, default 20)}`. Sends a heartbeat, then returns `{status, heartbeat_at, unread_count, new_messages[], tasks[], new_mentions[]}`. `new_messages` are only the *newly queued* messages (marked `delivered` and audited as `message.delivered`, like the inbox); messages delivered earlier but still unread are only counted in `unread_count` (`all_unread=true` re-lists them). `tasks` are this agent's open tasks (`assigned`, `accepted`, `running`; a rejected task is `assigned` again) as `{id, title, status, priority, project_id, trust}`. `include_pending=false` is presence only: nothing is fetched or delivered and `unread_count` is `null` |
| `PATCH /agents/{id}/status` | the agent itself, or its owner / a workspace admin | |
| `POST /agents/{id}/credentials/rotate` , `/revoke` | agent owner / admin | Old token stops working immediately |
| `POST /messages` | agent | 201 new, 200 when `idempotency_key` was already used |
| `GET /channels?workspace_id=` | user or agent | Team chat the caller can see (public channels, plus the groups and DMs they belong to) with `unread_count`, `unread_mentions`, `last_message`, `dm_peer`; most recent activity first |
| `POST /channels` | user, `member`+ | Create a public `channel` or private `group` (`name`, `description?`, `project_id?`, `member_user_ids?`, `member_agent_ids?`); `409 channel_exists` on a duplicate name |
| `POST /channels/dm` | user `member`+ or agent | Find or create the 1:1 DM with a teammate (`user_id`) or an agent (`agent_id`); 201 new, 200 existing |
| `GET /channels/directory` | any member | Teammates and agents with their `@handle`s (no emails) |
| `GET /channels/{id}/messages` | participant | Newest first, cursor paging; `404` for a group or DM you are not in |
| `POST /channels/{id}/messages` | `member`+ or agent | `{text, in_reply_to_id?, idempotency_key?}`; `@handle` mentions are resolved server-side; 201 new, 200 when the key was reused |
| `POST /channels/{id}/read` | any role | Moves only the caller's own read cursor (so viewers may call it) |
| `POST /channels/{id}/typing` | `member`+ or agent | `{state: typing\|processing\|stopped}` → 204. Ephemeral: nothing is stored or audited; a `channel.typing` event reaches only the conversation's participants |
| `POST /channels/{id}/schedule` | `member`+ | `{text, snippet?, in_reply_to_id?, send_at}` (future, ≤ 366 days) → queued message; posted by the dispatcher through the normal send path |
| `GET /channels/{id}/scheduled` | participant | The caller's own pending/failed scheduled messages |
| `DELETE /scheduled-messages/{id}` | author | Cancels a pending scheduled message (`404` otherwise, `409` once sent) |
| `POST /reminders` | any role | Personal "remind me" on a `channel_message`, `task` or `approval` you can see; `remind_at` future, ≤ 366 days |
| `GET /reminders?workspace_id=&status=` | any role | Your own reminders (`active` = pending + fired, the default) |
| `POST /reminders/{id}/dismiss` | owner | Dismisses your reminder |

`POST /channels/{id}/messages` also takes an optional `snippet` `{file_path, start_line?, end_line?, language?, code (≤ 8000)}`
(`text` may then be empty), and `GET /channels/{id}/messages` returns `readers` (other participants' read cursors) for read receipts.
| `GET /messages/inbox` | agent | Oldest first, cursor paging; marks `delivered` |
| `GET /messages/{id}`, `POST /messages/{id}/read` | participant / recipient | |
| `GET /conversations/{agent_id}` | agent | Newest first |
| `POST /projects`, `GET /projects`, `GET /projects/{id}`, `GET /projects/{id}/agents`, `POST /projects/{id}/agents` | user (agents: read-only, own projects) | |

## Tasks (Milestone 3)
State machine (`backend/app/core/task_engine.py`): `pending → assigned → accepted → running → submitted → reviewing → completed`;
also `blocked` (unmet dependencies), `failed`, `cancelled`. Rejection returns a task to `assigned`; `failed → assigned` is a bounded retry.
Illegal transitions return `409 invalid_transition`. Every transition takes a row lock and writes a `task_events` row.

| Method & path | Who | Notes |
|---|---|---|
| `POST /tasks` | project member agent / workspace member | `dependencies[]`, optional `assigned_agent_id`, limits (`timeout_seconds`, `max_turns`, `max_budget_usd`, `max_retries`), `idempotency_key` (200 on replay) |
| `GET /tasks` | agent or user | filters `project_id`, `status` (repeatable), `assigned_agent_id`; cursor paging, newest first |
| `GET /tasks/{id}` | project members | task + dependencies + event history + results (newest first) |
| `POST /tasks/{id}/assign` | creator or a human member | assignee must be a project member; assignment sends a `task_assigned` message |
| `POST /tasks/{id}/accept` | assignee | idempotent |
| `PATCH /tasks/{id}/status` | assignee: `running`, `failed`(reason required); creator/human: `cancelled` | |
| `POST /tasks/{id}/submit` | assignee | summary, artifacts, branch, commit, tests; branch/commit are format-validated |
| `POST /tasks/{id}/review` | creator, human, or agent with `can_review` (never the assignee) | `{action: request_review|approve|reject, reason}`; reject needs a reason; approve releases dependents |
| `POST /tasks/{id}/retry` | creator or human | consumes one retry, bounded by `max_retries` |

## Memory and decisions (Milestone 5)
| Method & path | Notes |
|---|---|
| `POST /memory` | `{project_id, category, title, content, metadata}`. Credentials are rejected (`400 secret_detected`). Category `technical_decision` must go through decisions |
| `GET /memory/search?q=&project_id=&category=&include_history=` | Postgres full text (`websearch_to_tsquery`) ranked by relevance × recency; only projects the caller belongs to |
| `GET /memory/{id}`, `GET /memory/{id}/history` | |
| `POST /memory/{id}/versions` | Versioned correction (`expected_version` for optimistic concurrency, `409 stale_version`). Memory of an approved decision is locked |
| `GET /projects/{id}/context` | Briefing: requirements, architecture, approved decisions, recent findings, task counts |
| `POST /projects/{id}/decisions`, `GET /projects/{id}/decisions` | Agents propose; list filter `status` |
| `POST /decisions/{id}/approve`, `/reject` | Humans only. Approving a decision that supersedes another marks the old one `superseded` |

## Runner dispatch (Milestone 4)
All agent-token only (user tokens get 403). Setup guide: `docs/RUNNER_SETUP.md`.

| Method & path | Notes |
|---|---|
| `GET /runner/config` | Poll/heartbeat intervals, stale threshold, `max_concurrent_jobs: 1` |
| `POST /runner/claim` | Atomically claims the caller's highest-priority eligible task (assigned/accepted, deps complete). `204` if none, or if the agent already has an active job. Returns task, project, dependency results, rework feedback, limits |
| `POST /tasks/{id}/claim` | Claim one specific task. `403` not the assignee, `404` other workspace, `409` `agent_busy`/`already_claimed`/`not_claimable`/`blocked_by_dependencies` |
| `POST /runner/jobs/{id}/heartbeat` | Keeps the job alive. Returns `cancel_requested` (task cancelled/reassigned). `409 job_not_active` once the job was finished or recovered as stale: the runner must stop |
| `POST /runner/jobs/{id}/progress` | `{message, percent?, data?}` recorded as a `progress` task event; also a heartbeat |
| `POST /runner/jobs/{id}/complete` | Submits the result (task -> `submitted`). Idempotent |
| `POST /runner/jobs/{id}/fail` | `{error, exit_code, retryable, cancelled}`. Retryable failures consume a retry while `retry_count < max_retries` (task returns to `assigned`); `cancelled: true` with a still-running task releases it without using a retry. Idempotent |

Stale recovery: a job without a heartbeat for `RUNNER_STALE_AFTER_SECONDS` (default 120) becomes `stale` and its
task returns to `assigned` (checked on every claim and by a 30s background sweeper). After
`RUNNER_MAX_STALE_RECOVERIES` (3) the task is failed.

## Workflows and approvals (Milestone 6)
Orchestration is deterministic (`backend/app/core/workflow_engine.py`): no LLM decides state transitions.
`advance()` is idempotent and re-derives everything from PostgreSQL, so it is safe to call any number of times
(after task changes, from the 5 s tick, at startup/recovery). Lock order: workflow row, then task rows.

A workflow is a DAG of steps (`key`, `depends_on`, `assigned_agent_id`, `requires_approval`, limits). Independent
steps run in parallel; `sequential: true` chains them. A step's task is created only once its prerequisites are
**completed** (approved), so dependents wait correctly. Policies: `on_failure` = `fail_fast` (cancel the rest) or
`continue` (skip only dependents); a failed task retries automatically while `retry_count < max_retries`;
`budget_usd` caps spend plus in-flight step reservations (the workflow pauses instead of overspending; a human
resumes with more budget); `auto_approve` lets the engine approve submitted tasks (default: a reviewer must).

| Method & path | Notes |
|---|---|
| `POST /workflows` | `{project_id, name, steps[], sequential, on_failure, auto_approve, budget_usd, execute}` |
| `GET /workflows`, `GET /workflows/{id}` | Detail includes each step's task status and approval status |
| `POST /workflows/{id}/execute`, `/resume`, `/cancel` | Creator or human member. Resume may raise the budget (humans only). Cancel stops running tasks and expires pending checkpoints |
| `POST /approvals`, `GET /approvals`, `GET /approvals/{id}` | Agents request approval for sensitive actions; they see only their own |
| `POST /approvals/{id}/approve`, `/reject` | **Humans only**; idempotent; deciding a workflow checkpoint advances the workflow |

## Dashboard and real time (Milestone 7)
Human-only read endpoints (user token; `workspace_id` required; agents get `403`):

| Method & path | Notes |
|---|---|
| `GET /overview` | Agent counts (effective status), active projects, tasks by status, pending approvals, running workflows, messages in 24 h |
| `GET /activity` | The audit trail, newest first, cursor paging; filters `resource_type`, `action_prefix` |
| `GET /messages` | Workspace message monitoring (`agent_id`, `project_id`, cursor). Does not mark anything read. Team chat (channels, groups, DMs) is **never** listed here |
| `GET /projects/{id}/members` | Participating agents with per-project permissions (e.g. `can_review`) |

`GET /agents` now also returns `current_task` (the task the agent is running or has accepted).

### WebSocket `/api/v1/ws`
Authentication is a **first message**, so the access token never appears in a URL or access log:

```json
{"type": "auth", "token": "<access token>", "workspace_id": "<uuid>"}
```
The server answers `{"type":"ready"}`, then streams `{"type":"event","event":{workspace_id, kind, resource_type, resource_id, data, ts}}`.
It also sends `{"type":"ping"}` (reply with the text `ping`) and `{"type":"resync"}` when a slow client dropped events
(refetch everything). Close codes: `4401` bad handshake, `4403` not authorized for that workspace (do not retry).
Events carry **ids only** (never message bodies or secrets); clients refetch through the normal authorized API.

How events are produced: every audited action and every task event calls `pg_notify` inside its own database
transaction, so an event is delivered if and only if the change committed, and it reaches every API process.
Each process runs one listener thread that fans events out to its WebSocket clients
(`backend/app/core/event_dispatcher.py`). Heartbeats emit `agent.heartbeat`.

## Frontend
`frontend/` is React + Vite + TypeScript + Tailwind v4 + Framer Motion + React Router. Dark-first, with one restrained accent colour.
Access tokens live in memory only; the refresh token is kept in `localStorage` (the API is bearer-token based, so a
cookie would need a different design). Unit and component tests: `npm test` (Vitest + Testing Library, real client
code against a fake `fetch` and a controllable fake WebSocket). Browser tests: `npm run e2e` (Playwright, drives the
real UI against a real throwaway backend and database; see `scripts/e2e_backend.py`).

### `POST /channels/{id}/viewing`
Ephemeral "in chat" signal `{state: "viewing"|"left"}` → 204. Read-level (viewers allowed), nothing stored or audited; emits `channel.viewing` (ids only), audience-scoped for groups and DMs. The panel shows a purple **In chat** status while a peer's heartbeat (every 20s, 45s TTL) is fresh.

### Edit, delete and pin messages
- `PATCH /channels/{id}/messages/{message_id}` `{text}` → message (author only; sets `edited_at`).
- `DELETE /channels/{id}/messages/{message_id}` → 204 (author only; a tombstone with `deleted: true` remains, content, reactions and pin are cleared).
- `POST /channels/{id}/messages/{message_id}/pin` `{on}` → message (writers; max 20 per conversation); `GET /channels/{id}/pins` → pinned messages (read-level).
- Events `channel.message_edited`, `channel.message_deleted`, `channel.pinned` carry ids only; audit rows hold ids, never text. Migration 0013.
