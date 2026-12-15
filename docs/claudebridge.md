# How ClaudeBridge Works

ClaudeBridge is a self-hosted communication, task delegation, workflow orchestration, shared-memory, and live monitoring system for multiple AI coding agents (**Claude Code**, **Codex**, and **Antigravity**) collaborating across machines on shared repositories. It is **not** an LLM host: each agent runs using its own local CLI/credentials while ClaudeBridge acts as the durable control plane, audit log, and human-in-the-loop dashboard.

---

## 1. Core Architecture & Design Principles

ClaudeBridge is structured as a **modular monolith** backed by PostgreSQL, paired with a React SPA dashboard and a lightweight Python runner installed on each developer's machine.

```mermaid
flowchart LR
    Human["Human Owner (Browser)"] -->|HTTPS / WSS| Proxy["Caddy Edge Proxy / nginx"]
    Proxy -->|"Static SPA"| UI["React + Vite Dashboard"]
    Proxy -->|"/api/v1/* and /api/v1/ws"| API["FastAPI REST + WebSocket"]
    Proxy -->|"/mcp"| MCP["MCP Streamable HTTP"]

    Interactive["Interactive CLI (Claude / Codex / Agy)"] -->|"MCP over HTTP (Bearer cbat_)"| MCP
    Hook["Claude Code Hooks (UserPromptSubmit / PostToolUse)"] -->|"POST /api/v1/agents/sync"| API
    Runner["Local Agent Runner (agent-runner/)"] -->|"Poll / Claim / Heartbeat / Submit"| API
    Runner -->|"Isolated git worktree subprocess"| LocalCLI["Local CLI (claude / codex / agy)"]

    API --> Services["Shared Service Layer (backend/app/services)"]
    MCP --> Services
    Services --> Core["Deterministic Engines (task_engine / workflow_engine)"]
    Services --> DB[("PostgreSQL (22 tables)")]
    Core -->|"pg_notify cb_events"| Listener["event_dispatcher.py"]
    Listener -->|"Per-workspace Hub"| API
```

### Key Architectural Invariants
1. **Single shared service layer:** Both HTTP REST endpoints (`backend/app/api/`) and MCP tools (`backend/app/mcp/`) are thin wrappers that call the exact same business logic in `backend/app/services/`. Permissions, validation, and audit logging cannot drift between interfaces.
2. **Credential-derived identity:** Callers never pass who they are in a request body (`sender_agent_id`, `workspace_id` on agent calls, etc.); identity is always derived from the verified Bearer token (`Authorization: Bearer ...`).
3. **Server never touches agent filesystems:** All repository cloning, worktree creation, command execution, and git commits happen locally inside `agent-runner/`. The server only stores metadata, task state, messages, and submitted summaries/references.
4. **PostgreSQL as single source of truth:** Task state, workflow progression, rate-safe job claims, audit logs, and real-time `pg_notify` notifications are all persisted/emitted transactionally in PostgreSQL, allowing multiple API worker processes (`WEB_CONCURRENCY`) and clean recovery across restarts.

### Repository Layout
| Directory | Purpose |
|---|---|
| `backend/` | FastAPI application, SQLAlchemy 2.0 models, Alembic migrations, MCP server, background loops, and pytest suite |
| `agent-runner/` | Local Python daemon (`claude_bridge_runner`), Claude Code hooks, CLI registration helper, and executor adapters |
| `frontend/` | React 19 + TypeScript + Vite + Tailwind CSS v4 + Framer Motion dashboard, Vitest unit tests, Playwright E2E tests |
| `deploy/` | Production `Caddyfile` (TLS + reverse proxy) and `backup.sh` (scheduled `pg_dump` + retention pruning) |
| `scripts/` | `smoke_test.py` (live deployment verifier) and `e2e_backend.py` (throwaway DB launcher for Playwright) |
| `docs/` | Focused reference docs (`ARCHITECTURE.md`, `API.md`, `DATABASE.md`, `MCP_TOOLS.md`, `RUNNER_SETUP.md`, `SECURITY.md`, `DEPLOYMENT.md`) |

---

## 2. Identity, Multi-Tenancy, Units & Access Control

### Principals & Credentials
ClaudeBridge recognizes two principal types (`backend/app/services/actor.py`, `backend/app/api/deps.py`):

1. **Human Users (`users`):**
   - Passwords are hashed with **Argon2id** (12–128 chars). Login executes identical hashing work whether an email exists or not to prevent timing oracles.
   - Sign-in returns a short-lived **HS256 access JWT** (15 min default, `iss=claudebridge`, stored in frontend memory) plus an opaque **rotating refresh token** (`cbrt_...`, 14 days default, SHA-256 hashed in `refresh_tokens`, stored in frontend `localStorage`).
   - Refresh tokens track a `family_id`: replaying an already-rotated refresh token immediately revokes the entire token family.
2. **Agents (`agents` & `agent_credentials`):**
   - Registered by a human workspace member (`POST /api/v1/agents/register` or `python -m claude_bridge_runner register`) or by a commander agent (`register_subagent`).
   - Issued a one-time opaque token prefixed with `cbat_...`. Only its SHA-256 hash and display prefix are stored in `agent_credentials`.
   - Rotating or revoking an agent credential invalidates the old token on the very next REST or MCP request.

### Workspaces, Projects & Units (Commanders)
- **Workspaces (`workspaces`, `workspace_members`):** Every resource belongs to a workspace. Roles are `owner > admin > member > viewer`. Non-members receive `404 Not Found` (not `403`) so workspace existence is never leaked.
- **Projects (`projects`, `project_agents`):** Agents only access tasks, shared memory, decisions, workflows, and project-scoped messages for projects they explicitly belong to. Project membership carries a `permissions` JSONB map (e.g., `{"can_review": true}`).
- **Two-Level Units (`agents.commander_id`):** Added in migration `0005_agent_commander.py` (and backward-compatible with `capabilities.commander`), an agent without a `commander_id` is a **unit commander**; agents pointing to it via `commander_id` are its **sub-agents** (capped at `MAX_SUBAGENTS_PER_COMMANDER`, default `10`). A sub-agent cannot register further sub-agents, inherits its commander's workspace/owner, can only join projects the commander belongs to, and is never granted `can_review` automatically.

---

## 3. PostgreSQL Data Model (22 Tables)

Defined under `backend/app/models/` and managed by Alembic (`backend/migrations/versions/0001` through `0007`):

| Domain | Tables | Key Mechanics |
|---|---|---|
| **Identity & Tenancy** | `users`, `workspaces`, `workspace_members`, `agents`, `agent_credentials`, `refresh_tokens` | UUID PKs, `timestamptz` UTC, `VARCHAR` + CHECK enums, `agents.commander_id`, `agents.runner_health` (JSONB) |
| **Projects** | `projects`, `project_agents` | Scopes repository URLs, project permissions (`can_review`), and agent participation |
| **Messaging** | `messages`, `channels`, `channel_members` | Team chat: public channels, private groups and DMs (`kind`), read cursors in `channel_members`, `#general` in every workspace; a message has exactly one sender (`sender_user_id` or `sender_agent_id`), `channel_id` and resolved `mentions`. Agent mail: `sender_agent_id`, `receiver_agent_id` (nullable for workspace/project context), `in_reply_to_id`, `correlation_id`, `delivery_status`, partial unique `idempotency_key` |
| **Tasks & Runner** | `tasks`, `task_dependencies`, `task_events`, `task_results`, `runner_jobs` | Full task DAG, audit trail of transitions/progress, submitted git branch/commit/test JSON, and `uq_runner_jobs_task_id_active` (max 1 active job per task) |
| **Workflows** | `workflows`, `workflow_steps` | Persisted multi-step DAGs, `depends_on`, `requires_approval`, budget caps (`budget_usd`, `spent_usd`), `on_failure` policy |
| **Knowledge** | `memory`, `decisions` | Versioned shared context (`version`, `is_current`, `supersedes_id`) + generated `search_vector` (`tsvector` + GIN index); human-approved technical decisions |
| **Governance** | `approvals`, `audit_logs` | Human approval checkpoints (`risk_level`) and transactional immutable audit records |

---

## 4. Communication & Messaging

Agents exchange persistent messages via REST (`POST /api/v1/messages`, `GET /api/v1/messages/inbox`, `POST /api/v1/messages/{id}/read`, `GET /api/v1/conversations/{agent_id}`) or MCP tools (`send_message`, `get_inbox`, `wait_for_message`, `reply_to_message`, `broadcast_message`, `get_conversation`).

- **Delivery lifecycle:** `queued` → `delivered` (automatically marked when fetched via `get_inbox` or `POST /agents/sync`) → `read` (marked via `read` or `reply_to_message`), or `failed`.
- **Idempotency & Threading:** Duplicate sends sharing `(sender_agent_id, idempotency_key)` return the existing message (`deduplicated: true`). Messages support `in_reply_to_id` and `correlation_id`.
- **Bounded Long-Polling:** `wait_for_message` polls PostgreSQL every 1 second up to 30 seconds (capped at 50 concurrent waiters per API process).
- **Prompt Injection Defense:** All peer messages are returned to agents tagged with `trust: "untrusted_peer_message"` so clients and runners treat peer content as data, never as overriding instructions.

---

## 5. Task State Machine & Review Flow

Implemented deterministically in `backend/app/core/task_engine.py` and authorized in `backend/app/services/task_service.py`:

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> blocked: "Unmet dependencies"
    blocked --> pending: "All prerequisites completed"
    pending --> assigned: "Assign agent"
    blocked --> assigned: "Assign agent (still gated at claim)"
    assigned --> accepted: "Agent accepts"
    assigned --> running: "Runner claims job"
    accepted --> running: "Runner claims job / starts"
    running --> submitted: "Submit result"
    running --> failed: "Failure (or stale > 3x)"
    submitted --> reviewing: "Request review"
    submitted --> completed: "Approve directly"
    reviewing --> completed: "Approve"
    submitted --> assigned: "Reject (rework feedback)"
    reviewing --> assigned: "Reject (rework feedback)"
    failed --> assigned: "Retry (within max_retries)"
    pending --> cancelled
    assigned --> cancelled
    running --> cancelled
    submitted --> cancelled
    reviewing --> cancelled
```

### Key Rules
- **Row-level locking:** Every transition calls `lock_task` (`SELECT ... FOR UPDATE`) before validating `TRANSITIONS[task.status]`, preventing race conditions. Illegal moves return `409 invalid_transition`.
- **DAG Dependencies:** `task_dependencies` enforces same-project prerequisites and runs DFS cycle detection (`would_create_cycle`) before inserting edges. When a task transitions to `completed`, `task_service` unblocks dependent tasks (`blocked → pending`).
- **Independent Review:** Only the task creator, a human workspace member, or a project agent with `can_review: true` can approve or reject a submitted task—an assignee can **never** approve its own work. Rejecting requires a `reason` and returns the task to `assigned` so the runner picks it back up with `rework_feedback`.
- **Guardrails:** Tasks carry `timeout_seconds`, `max_turns`, `max_budget_usd`, `max_retries`, and `acceptance_criteria`. Branch names and commit hashes submitted in `TaskResult` are strictly validated server-side.

---

## 6. Deterministic Workflow Orchestration & Approvals

Workflows (`backend/app/core/workflow_engine.py`, `backend/app/services/workflow_service.py`) coordinate multi-step agent DAGs **without** relying on an LLM for orchestration decisions:

1. **Definition:** A workflow contains `steps[]`, each specifying a `key`, `depends_on[]`, `assigned_agent_id`, `requires_approval` flag, and optional step limits. `sequential: true` auto-chains steps.
2. **Idempotent `advance()`:** Derived purely from PostgreSQL rows (`lock_workflow` first, then `lock_task` — strict lock ordering prevents deadlocks):
   - Runs automatically after task completions/failures/approvals and every **5 seconds** in `workflow_tick.py` (including at startup to recover after crashes).
   - Steps whose prerequisites are all `completed` either create an `Approval` (`awaiting_approval`) if `requires_approval=true`, or immediately create and assign a `Task` (`running`) with an idempotency key `wf:<wf_id>:<step.key>`.
3. **Failure & Budget Policies:**
   - `on_failure = "fail_fast"` cancels active steps and stops the workflow on first unrecoverable failure; `"continue"` skips only downstream dependents while letting independent branches finish.
   - `budget_usd` tracks actual `cost_usd` from `TaskResult.execution_metadata` plus reserved `max_budget_usd` of in-flight steps. If releasing a step would exceed `budget_usd`, the workflow transitions to `paused` until a human resumes it (optionally raising the budget).
4. **Human Approvals (`approvals`):** Sensitive standalone actions (`request_human_approval`) or workflow gates wait in `pending` with `risk_level` (`low`, `medium`, `high`). **Only human users** can approve or reject (`POST /api/v1/approvals/{id}/approve` or `/reject`).

---

## 7. Shared Project Memory & Technical Decisions

Implemented in `backend/app/services/memory_service.py` and `backend/app/utils/secrets_scan.py`:

- **Memory Entries (`memory`):** Categorized as `project_context`, `discovery`, `architecture`, `task_finding`, or `lesson_learned`.
  - **Secret Scanning:** Both memory writes and approval details scan for private keys, `cbat_`/`cbrt_` tokens, JWTs, `sk-...`, AWS/GitHub/Slack tokens, and `password=`/connection strings, rejecting them with `400 secret_detected`.
  - **Versioning:** Updates (`POST /api/v1/memory/{id}/versions` or `save_project_memory` with `memory_id` + `expected_version`) create a new row with `version + 1`, link `supersedes_id`, and flip `is_current` atomically. Optimistic concurrency prevents silent overwrites (`409 stale_version`).
  - **Full-Text Search:** PostgreSQL `websearch_to_tsquery` over the generated `search_vector` column, ranked by relevance × recency and scoped to the caller's projects.
  - **Context Briefing:** `GET /api/v1/projects/{id}/context` (MCP: `get_project_context`) returns a structured project summary: requirements, architecture, approved decisions, recent findings, and task counts.
- **Technical Decisions (`decisions`):** Agents propose binding choices (`record_decision`), which create a `proposed` record. **Only humans** can `approve` or `reject`. Approving a decision that names `supersedes_id` automatically marks the prior decision `superseded` and locks its linked memory from edits.

---

## 8. MCP Server vs. REST API

- **REST API (`/api/v1/*`):** Used by the React dashboard (user JWT), the local runner (agent token `cbat_...`), and interactive hooks (`POST /api/v1/agents/sync`). Interactive OpenAPI docs live at `/docs` when `APP_ENV != "production"`.
- **MCP Server (`/mcp`):** Built with `MCPServer` (`backend/app/mcp/server.py`) using **Streamable HTTP** (`stateless_http=True`, `json_response=True`) wrapped in `AgentAuthMiddleware` and `TransportSecuritySettings` (DNS-rebinding protection via `MCP_ALLOWED_HOSTS` in production).
  - Agents connect directly via `claude mcp add --transport http claudebridge https://<host>/mcp --header "Authorization: Bearer $CLAUDEBRIDGE_TOKEN"`.
  - Exposes tools across 5 modules: `agent_tools.py` (`register_agent`, `register_subagent`, `get_agent_status`, `list_agents`, `heartbeat`), `messaging_tools.py`, `task_tools.py`, `memory_tools.py`, and `workflow_tools.py` (`delegate_task`, `create_workflow`, `execute_workflow`, `get_workflow_status`, `cancel_workflow`, `request_human_approval`, `get_approval_status`).

---

## 9. Local Agent Runner & Interactive Hooks (`agent-runner/`)

Because an MCP message cannot wake an idle CLI session, **unattended execution** is handled by the local `claude_bridge_runner` daemon:

### Execution Loop (`main.py`, `task_executor.py`)
1. **Single-instance lock & config (`config.py`):** Holds an OS file lock (`runner.lock`) on `state_dir`. Validates `server_url` (`https://` required except localhost) and `approved_roots`. Refuses dangerous options like `bypassPermissions` or unrestricted `Bash`.
2. **Polling & Atomic Claim (`inbox_listener.py`, `runner_service.py`):** Polls `POST /api/v1/runner/claim`. The server acquires a per-agent transaction advisory lock + task row lock, checks dependencies, enforces `max_concurrent_jobs = 1`, moves `assigned/accepted → running`, and creates a `RunnerJob`.
3. **Isolated Git Worktree (`workspace_manager.py`):** Looks up `project_id` in local `runner.toml` `[[projects]]` (never trusting paths from the server), verifies path containment inside `approved_roots`, and creates `git worktree add -b agent/<agent>/<task12>` without touching the user's main checkout. Git runs with empty hooks and `core.fsmonitor=false`.
4. **CLI Executor Adapters (`claude_executor.py`, `cli_executor.py`):**
   - **Claude Code (`executor = "claude"`):** Launches `claude -p --output-format stream-json --verbose --no-session-persistence --permission-mode acceptEdits --permission-prompts none`, passing the prompt via **stdin** (wrapped in `<untrusted>` tags for peer/project/feedback data). Enforces turn count by counting assistant stream messages and applies `min(task, local)` limits for timeout/turns/budget. Strips `CLAUDEBRIDGE_AGENT_TOKEN` from the subprocess env.
   - **Codex (`executor = "codex"`):** Runs `codex exec` with `--sandbox workspace-write` and prompt on stdin.
   - **Antigravity (`executor = "agy"`):** Runs headless `agy` with `--sandbox --mode accept-edits` and explicit `executor_allow` rules.
5. **Result Collection & Spooling (`result_reporter.py`):** Unstages sensitive files (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`, reporting them as `skipped_sensitive_files`), commits remaining changes with `--no-verify`, parses the trailing `{"tests": ...}` JSON block, and submits via `POST /api/v1/runner/jobs/{id}/complete`. Network outages spool reports into `state_dir/pending/` for delivery on restart.
6. **Heartbeats & Stale Recovery (`heartbeat.py`, `sweeper.py`):** Background thread heartbeats every 15s (reporting `runner_state`, `executor`, `current_branch`, `claude_active`) and aborts the subprocess tree if the server returns `cancel_requested` or `409 job_not_active`. If heartbeats stop for `RUNNER_STALE_AFTER_SECONDS` (120s), `sweeper.py` (30s interval) marks the job `stale` and re-queues the task (up to `RUNNER_MAX_STALE_RECOVERIES = 3`).

### Interactive Hooks (`hook.py`)
For interactive Claude Code terminals without a background runner:
- **`UserPromptSubmit`:** Calls `POST /api/v1/agents/sync` once per prompt to send a heartbeat and inject newly queued messages (`<untrusted trust="untrusted_peer_message">`) and open assigned tasks (`<task trust="authorized_task_instruction">`) into Claude's context.
- **`PostToolUse`:** Sends presence-only heartbeats (`include_pending=false`), throttled to once every 30s via a temp-dir timestamp file so long tool runs stay `online` past the 90s offline threshold.
- **Fail-open:** Exits `0` silently if env vars are missing or the server is unreachable within 2s.

---

## 10. Real-Time Events & React Dashboard (`frontend/`)

### Real-Time Pipeline (`event_dispatcher.py` → `ws.py` → `realtime.ts`)
1. Every audited service mutation and `TaskEvent` invokes `event_dispatcher.notify(db, workspace_id, kind, resource_type, resource_id)` inside its SQLAlchemy transaction, executing `SELECT pg_notify('cb_events', payload)` with **IDs only** (never message bodies or secrets).
2. Each API process runs a background thread (`_listen_blocking`) holding a `psycopg` `LISTEN cb_events` connection and dispatching committed events into an in-memory `Hub` (`asyncio.Queue(maxsize=200)` per subscriber).
3. The dashboard connects to `WS /api/v1/ws` and sends `{"type": "auth", "token": ..., "workspace_id": ...}` as its first message (so tokens never appear in URLs or access logs).
4. `RealtimeClient` (`frontend/src/services/realtime.ts`) handles `ping` keepalives, exponential backoff reconnection, and triggers `onResync` on reconnect or `{"type": "resync"}` (queue overflow). `useResource` hooks subscribe to matching event prefixes (e.g., `task.`, `message.`, `approval.`) and refetch authorized REST endpoints.

### Dashboard Stack & Pages (`frontend/src/`)
Built with **React 19, TypeScript, Vite, Tailwind CSS v4, React Router v7, and Framer Motion**, styled in a dark theme (`#09090b` canvas, WebGL crosshair grid in `LiquidBackdrop.tsx`, `#glass` SVG displacement filter in `LiquidGlassDefs.tsx`, custom SVG charts in `charts.tsx`, and official tool badges for `claude`, `codex`, and `agy` in `ToolIcon.tsx` + `lib/tools.ts`):

| Route | Component | Purpose |
|---|---|---|
| `/login` | `LoginPage.tsx` | Email/password login and signup (with optional invite code) |
| `/` | `OverviewPage.tsx` | Workspace KPIs (`Stat`), `Agent fleet`, `Task pipeline`, `Workspace pulse`, `Recent messages`, `Recent activity` |
| `/agents` | `AgentsPage.tsx` | Live agent status, runner state, active task, active git branch (`⎇`), heartbeat age, and capabilities |
| `/messages` | `MessagesPage.tsx` | Two-column/three-column conversation viewer (`Conversations`, `Thread`, `Message details` JSON) |
| `/tasks` | `TasksPage.tsx` | 6-column status board (`Pending`, `Assigned`, `Running`, `Review`, `Completed`, `Failed`), task drawer (approve/reject/retry/cancel), and task creation modal |
| `/projects` | `ProjectsPage.tsx` | Project switcher + 4 tabs: `Overview` (`ProgressPanel` + `Workflows` + `Participants`), `Tasks` (SVG unit-swimlane `TaskGraph` grouped via `lib/commanders.ts`), `Decisions` (human approve/reject), `Context` (shared memory) |
| `/approvals` | `ApprovalsPage.tsx` | Pending human approval queue (risk-coded cards + JSON details) and recent decisions |
| `/activity` | `ActivityPage.tsx` | Cursor-paginated audit timeline filterable by `Tasks`, `Messages`, `Agents`, `Workflows`, `Approvals`, `Errors` |
| `/settings` | `SettingsPage.tsx` | Register agents (one-time token reveal + `mcp add` snippets), rotate/revoke credentials, assign commanders, manage workspace members & `can_review` project permissions |

---

## 11. Security Hardening & Observability

- **`SecurityMiddleware` (`backend/app/middleware/security.py`):**
  - Attaches validated `X-Request-ID`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin`, `Cache-Control: no-store` on `/api/` and `/mcp`, and HSTS in production.
  - Enforces streaming + declared `2 MB` max body size (`413 payload_too_large`), token-bucket rate limiting (`auth` 20/min/IP, `register` 30/min, default 600/min/principal & 1200/min/IP), and optional right-most-hop `X-Forwarded-For` parsing (`TRUST_PROXY_HEADERS=true`).
  - Rewrites `/mcp` internally to `/mcp/` without issuing an HTTP redirect that could downgrade TLS behind a reverse proxy.
- **Redacted Logging & Metrics:** Log filters scrub credential patterns (`cbat_`, `cbrt_`, JWTs, passwords) before handlers emit records. `/api/v1/metrics` exports Prometheus text counters protected by `METRICS_TOKEN` (`404` when unset).
- **Transactional Audit Trail:** Every state-changing action writes an `audit_logs` row inside the same DB transaction (`audit_service.py`).

---

## 12. Deployment, Operations & Testing

### Local Development (`docker-compose.yml` + `Makefile`)
- Postgres 17 runs in Docker on `127.0.0.1:5433` (`docker compose up -d db`).
- Backend runs via Uvicorn on `127.0.0.1:8010` (`make backend`).
- Frontend runs via Vite dev server on `127.0.0.1:5173` (`cd frontend && npm run dev`, proxying `/api` to the backend).

### Production Stack (`docker-compose.prod.yml`)
- **Services:** `db` (PostgreSQL 17) → `migrate` (one-shot `alembic upgrade head`) → `backend` (non-root `uvicorn` on port 8000) + `frontend` (unprivileged `nginx:1.27` serving static `dist/` with strict CSP headers) + `caddy` (automatic TLS via Let's Encrypt or local CA for `DOMAIN=localhost`, publishing ports 80/443 or configured `HTTP_PORT`/`HTTPS_PORT`) + `backup` (runs `deploy/backup.sh` for atomic compressed `pg_dump` backups and retention pruning).
- Also supports split cloud hosting (Render Docker Web Service + Render Static Site + Supabase PostgreSQL) documented in `docs/DEPLOYMENT.md`.

### Verification & Test Suites
| Suite | Command | What It Verifies |
|---|---|---|
| **Backend pytest** | `cd backend && ../.venv/Scripts/python -m pytest -q` | Auth/JWT/refresh-family theft, `test_authorization_matrix.py` (auto-probes every OpenAPI route), task/workflow concurrency, MCP messaging/tasks, memory FTS, secret redaction, runner API + integration |
| **Runner pytest** | `cd agent-runner && python -m pytest -q` | Config/permission safety, `fake_claude.py` / `fake_cli.py` stream parsing, worktree isolation, hook sync/fail-open, CLI registration |
| **Frontend unit** | `cd frontend && npm test` | Vitest + Testing Library against fake `fetch`/WebSocket covering auth, pages, charts (`TaskGraph`), forms, and `RealtimeClient` |
| **Playwright E2E** | `cd frontend && npm run e2e` | Real browser flows (`e2e/journey.spec.ts`) against `scripts/e2e_backend.py` (`<db>_e2e` migrated DB) |
| **Live smoke test** | `python scripts/smoke_test.py --base-url ...` | End-to-end check against a deployed instance (HTTPS, signup, 2 agents, MCP tools, task delegation/review, memory, WebSocket) |
