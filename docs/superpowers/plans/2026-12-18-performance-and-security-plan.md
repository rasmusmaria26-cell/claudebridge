# ClaudeBridge performance, caching and security plan

Status: **draft for approval** (2026-12-18). Planning only: no application code, migration or commit has been made.
Source: `claudebridge_performance_and_security_architecture.md` (the "Gemini doc"). Every claim in it was checked against the code;
section 1 records what held up, what did not, and what we chose instead. Section 2 is the phased plan.

Constraints honoured: zero extra paid infrastructure unless flagged, Render (API + static site) + Supabase Postgres unchanged,
Windows-safe `agent-runner` and `orca-plugin`, existing conventions in `docs/SECURITY.md`.

## 0. Migration numbering

`backend/migrations/versions/` ends at `0014`. The `graph_edges` work (Step 1, built but **uncommitted**) is `0015`.
This plan reserves the next numbers and chains each after the previous one:

| # | Content | Phase | Needed? |
|---|---|---|---|
| 0015 | `graph_edges` | graph Step 1 | must merge first (or this plan renumbers) |
| 0016 | `users.token_version` | S3 | yes |
| 0017 | composite index `task_results (task_id, submitted_at DESC, id DESC)` | P3 | only if `EXPLAIN` shows it helps |
| 0018 | `password_reset_tokens` | S6 | only if the email-delivery choice is made |

Rule: whichever PR merges second takes the next free number and re-points `down_revision`; `test_migrations.py` (upgrade, drift
check, downgrade to base, re-upgrade) is the guard.

## 1. Findings and corrections

### 1.1 Adopt (verified against the code)

| Gemini claim | What we found | Verdict |
|---|---|---|
| `/tasks` is an N+1 | `list_tasks` calls `task_out` per row; each runs `dependency_ids` and `latest_result` (2 queries, more with CI status): up to ~200 queries for a 100-task page. | Real. Fix with batched queries (3.1). |
| `/overview` is 6 sequential queries | `dashboard.overview` runs ~8 (workspace role, agents, task counts, projects, approvals, workflows, messages). | Real. Fix to ~3 (3.2). |
| Use `private, no-cache` + ETag instead of blanket `no-store` | `SecurityMiddleware` adds `no-store` to every `/api/` and `/mcp` response. | Valid, but low value (see 1.3). Allow-listed and last. |
| `web useResource` flashes blank on change | `hooks/useResource.ts` calls `setData(null)` on every deps change. | Real. Fix in-house (5.1). |
| 571 KB single bundle, no code splitting | `App.tsx` statically imports all 9 pages; `vite.config.ts` has no `manualChunks`. | Real (5.2). |
| One `tick` refetches everything in the panel | `PanelApp.bump` increments one `tick` shared by queue, agents, pulse, tasks, projects, messages, approvals, hosts, invites. Only chat events are separate. | Real (5.3). |
| Refresh-token reuse detection | Already implemented: `auth_service.refresh` revokes the whole family on reuse, audited. | Keep; nothing to build. |
| Runner strips tokens and neutralises git hooks | Already implemented: `child_env()` drops `CLAUDEBRIDGE_AGENT_TOKEN`/`HOST_TOKEN`; the runner's own git calls use `core.hooksPath=<empty dir>` and `core.fsmonitor=false`. | Keep; close the remaining gap (S2). |
| Backend CSP, session revocation, password reset | None exist. API sends no CSP; access JWTs cannot be revoked (SECURITY.md limitation 5); no password reset or email delivery at all. | Real gaps (S1, S3, S6). |

### 1.2 Wrong, or already done, in the Gemini doc

| Gemini claim | Reality | What we do instead |
|---|---|---|
| "`presence.touch` blocks every request with a DB session + COMMIT" | `presence.touch` already throttles in-process: at most one tiny `UPDATE` per user per 30 s, never raises, and the UPDATE is conditional. Most requests do zero presence I/O. | Low-priority tidy (2.3), not a P0. |
| Async `PresenceBuffer` with `asyncio` | Routes here are synchronous `def` (AnyIO worker threads); a plain dict needs the existing `threading.Lock`, and the flusher must be a lifespan task like `sweeper`/`reminder_tick`. | Thread-safe buffer, flushed from the lifespan; `flush()` callable from tests. |
| Disable `pool_pre_ping` | `docs/SECURITY.md` and `tests/test_security.py::test_service_survives_database_connections_being_killed` guarantee recovery from dropped connections via `pre_ping`. That test kills every session and expects the *very next* request to succeed, so an idle-gated ping or `pool_recycle` alone fails it. | **Keep `pre_ping`.** Remove its cost by fixing region and measuring first (P0, P1). |
| Move the API to Transaction pooler (6543) | Not safe as a blanket change here: `app/utils/migrate.py` takes a **session-level** `pg_advisory_lock`, the event listener needs `LISTEN`, and Alembic runs DDL. Only `pg_advisory_xact_lock` (claim) and `SET LOCAL`-style work is transaction-safe. | Optional split: `DIRECT_DATABASE_URL` for listener, migrations and lock; app pool may use 6543 *only if measured connection exhaustion*. Default stays today's Session pooler. |
| `/health/live` with no DB | Reasonable, but `/api/v1/health` with a DB probe is also what stops a free Supabase project from pausing and what the docs and Render use. | Add `/health/live`; keep `/health`. Render points at `live`; an uptime monitor keeps hitting `/health`. |
| `tasks` has `workspace_id`, `assignee_id`, status `open`/`in_progress`; `task_results.created_at` | None of these exist. Tasks join to a project for the workspace; the column is `assigned_agent_id`; statuses are `pending/assigned/accepted/running/submitted/reviewing/completed/...`; results use `submitted_at`. `agents.status` has `online/busy/idle/error/offline` with a **90 s heartbeat cutoff** (`effective_status`). Gemini's SQL would return wrong numbers or fail. | Re-derive every query from the real models (3.1, 3.2). |
| Composite index `task_results (task_id, created_at DESC)` and `task_dependencies (task_id)` | `task_dependencies` already has a unique `(task_id, depends_on_task_id)` index; `task_results.task_id` is indexed. | Only an optional `(task_id, submitted_at DESC, id DESC)` index, after `EXPLAIN` (0017). |
| `token_version` + `pg_notify` cache + startup warm-up | Over-engineered here: `get_principal` **already loads the `users` row on every request**. A `token_version` column on that row is checked at zero extra cost and revokes instantly (no 16-minute window, no cache, no warm-up, no notify). Roles are never in the JWT; RBAC reads `workspace_members` per call, so demotion is already immediate. | `users.token_version` compared to a `ver` claim (S3). |
| `Clear-Site-Data: "cache", "storage"` on logout | The API is a different origin from the SPA on Render, so this header cannot clear the SPA's storage, and `"cache"` would wipe the origin's static assets. | Client-side logout clears only `claudebridge.refresh` and the in-memory data cache. |
| `SAFE_ENV_KEYS` env whitelist (`PATH, HOME, LANG, ...`) | Breaks Windows CLIs: `codex.cmd`/`agy.exe`/`claude.exe` need `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `SystemRoot`, `COMSPEC`, `PATHEXT`, `TEMP`... and OAuth logins. `core.hooksPath=/dev/null` is also not a Windows path. | Keep the **denylist** model; extend it (S2); use an empty real directory for hooks. |
| CSP for the SPA | Gemini's CSP omits fonts, but `index.html` loads Google Fonts; the repo's `nginx.conf` CSP (`font-src 'self'`) already blocks them in the compose stack. Render's static site sets no CSP at all, and `docs/SECURITY.md` says CSP "is set at the proxy" (only true for nginx, not Render). | S1 fixes both and the doc. |
| Unlogged-table rate limiter SQL | Concept is sound; the SQL needs `make_interval`, has no expiry cleanup, and would add a DB round trip (~one Render-Supabase RTT) to every limited request. | Hybrid (S4): keep in-process; add targeted limits; shared store only when there is more than one replica. |
| Channels need batching | `channel_service.list_channels` is already batched (constant ~7 queries). `agents` list already batches `current_tasks`. | Leave alone. |
| "Dual-mode cookie auth" as P1 | The dashboard (`*.onrender.com` static site) and API (`*.onrender.com` service) are **cross-site** (`onrender.com` is a public suffix). That forces `SameSite=None`, which Safari, Firefox ETP and Chrome's third-party-cookie controls can block, breaking the silent refresh. `SameSite=Lax` only works on one site (custom domain). | **Defer** until both live under one registrable domain (S5). |

### 1.3 Choices made (and why)

1. **Region first, code second.** ~200 ms per query round trip dominates everything; no code change beats co-locating Render and Supabase. This is an ops action only the owner can verify in the Render and Supabase dashboards. Render's free tier also **spins the service down after idle** and a cold start (we have seen a 25 s `/health` timeout) is a bigger felt delay than any query. Both are measured in P0.
2. **Keep `pool_pre_ping=True`.** Correctness is tested and documented; after co-location it costs ~1 ms.
3. **Batched ORM queries, not one mega-SQL.** `task_out` has 18 direct callers (GitNexus: **CRITICAL**, incl. runner claim and MCP tools), so its signature and single-task behaviour stay; we add `task_out_many` for list endpoints only.
4. **In-house SWR in `useResource`, not TanStack Query.** See 5.1.
5. **Zero-RTT revocation via the existing user load**, not a pg_notify cache.
6. **No blanket ETag.** Saves bandwidth only (the server still runs the queries); gzip gets most of that. Allow-listed and last.
7. **Cookies deferred** until a custom domain exists.
8. **Self-service password reset needs an email provider**: a new dependency and decision, so it is parked behind a question (S6).

## 2. Phased plan

Order is by value and risk. Each phase is independently shippable and revertible. After every phase: backend `pytest -q`,
`ruff check .`, `ruff format --check` on touched files, and (frontend/plugin phases) the Vitest suites and builds.

GitNexus rule (CLAUDE.md): run `impact` on each symbol before editing and `detect_changes` before committing; the index is 2 commits
behind, so first run `node .gitnexus/run.cjs analyze --index-only`. Results to date: `task_out` CRITICAL (18 direct callers),
web `useResource` HIGH (18 direct / 26 total), panel `useResource` LOW (1), `get_principal` UNKNOWN (FastAPI `Depends` is not
resolved by the index: treat as critical and confirm with `grep -rn "AnyPrincipal\|CurrentUser\|get_principal"`).

### Phase 0: measure and fix region (no code)

- Record a baseline: warm `GET /api/v1/health`, `/auth/me`, `/dashboard/overview`, `/tasks?limit=50` p50/p95 from the laptop and from a second network, and a cold-start time (after 20 min idle). Add `scripts/latency_probe.py` (stdlib `urllib`, no secrets in args; reads a token from the environment) so the numbers can be repeated after each phase.
- **Owner action:** confirm Render service region = Supabase project region (Render dashboard > Settings; Supabase > Project Settings > Infrastructure). If they differ, recreate/move the one that is cheaper to move (usually the Render service). Expected: RTT from ~200 ms to <15 ms.
- Decide on cold starts: accept, or keep warm with an external ping (free) or a paid instance. Document the choice in `docs/DEPLOYMENT.md`.
- Files: new `scripts/latency_probe.py`, `docs/DEPLOYMENT.md` (region and keep-warm notes).
- Verify: probe output pasted in the PR; nothing else changes.

### Phase 1: database connection settings and health (small, behind settings)

Files: `backend/app/config.py`, `backend/app/database/session.py`, `backend/app/core/event_dispatcher.py` (`_dsn`), `backend/app/utils/migrate.py`, `backend/migrations/env.py`, `backend/app/api/health.py`, `backend/.env` examples, `docs/DEPLOYMENT.md`, `docs/SECURITY.md`.

- New optional settings, all defaulting to today's behaviour:
  - `DIRECT_DATABASE_URL` (default `None`): **one URL set is the supported default.** A property `settings.direct_database_url` returns it, else `database_url`. `event_dispatcher._dsn`, `utils/migrate.migrate` (session advisory lock) and Alembic `env.py` use it; the API pool uses `database_url`. Local dev and the test suite set only `DATABASE_URL`, so nothing changes there.
  - `DB_TRANSACTION_POOLER` (default `false`): when true, `connect_args["prepare_threshold"] = None` (psycopg 3 auto-prepare is incompatible with a transaction pooler). Documented as "only with a Supavisor port-6543 `DATABASE_URL` and a `DIRECT_DATABASE_URL` on 5432".
  - `DB_POOL_SIZE`, `DB_MAX_OVERFLOW`, `DB_POOL_RECYCLE` (defaults keep SQLAlchemy's 5/10 and add `recycle=1800`), plus libpq keepalives (`keepalives=1`, `keepalives_idle=30`, `keepalives_interval=10`, `keepalives_count=5`) in `connect_args` (accepted by libpq on Windows and Linux).
- `pool_pre_ping` stays `True` (decision 1.3-2).
- Transaction-pooler safety audit (done once, recorded in the doc): the only session-level features are `migrate`'s `pg_advisory_lock` and the `LISTEN` thread (both on the direct URL). `pg_advisory_xact_lock` in `runner_service` and `set_config(..., true)` in the graph service are transaction-scoped and safe.
- `/api/v1/health/live`: returns `{"status": "ok"}` with no DB; `/health` unchanged (and exempt from rate limits as now). Render's health-check path moves to `/health/live` only after the uptime monitor on `/health` exists.
- Tests: new `tests/test_config_db.py` (URL fallback with one URL set; direct URL used by `event_dispatcher._dsn` and `migrate`; `prepare_threshold` set only when the flag is on); `test_security.py` connection-kill and health tests must stay green unchanged.
- Rollback: unset the new env vars. No data or schema changes.

### Phase 2: request-path trimming (backend)

Files: `backend/app/services/presence.py`, `backend/app/api/deps.py`, `backend/app/main.py` (lifespan), `backend/app/api/ws.py` (touch call), tests.

- 2.1 **Presence buffer (small win).** `touch()` only records `{user_id: now}` in a lock-protected dict (no DB, never raises); a lifespan task (`anyio`, like `sweeper`) calls `flush()` every 20 s, running one batched `UPDATE users SET last_seen_at = v.ts FROM unnest(...)` inside `anyio.to_thread`; `flush()` also runs on shutdown so a Render deploy loses at most the in-flight batch. Keep the conditional "only move forward" guard. Errors are logged and the batch re-queued once. `is_online` and the 90 s window are unchanged. Tests call `presence.flush()` directly; add a flush-on-shutdown test.
- 2.2 **No other change to `get_principal`.** It already costs one query (the user load) which also becomes the revocation check in S3, so there is nothing to slim safely. `resolve_workspace_id` (one membership query) stays: it is the RBAC freshness guarantee.
- Verify: `tests/test_security.py`, `test_dashboard.py`, `test_collab.py` (presence), `test_auth.py`; confirm via the DB log that an authenticated burst issues no `UPDATE users` until the flush.
- Rollback: revert the commit (no schema change).

### Phase 3: query waterfalls (backend, no schema change)

Files: `backend/app/services/presenters.py`, `backend/app/services/task_service.py`, `backend/app/api/tasks.py`, `backend/app/mcp/task_tools.py` (list tool), `backend/app/api/dashboard.py`, tests. Optional `0017`.

- 3.1 **`task_out_many(db, tasks)`**: three queries total instead of `2N+1`: (1) the page of tasks (unchanged `list_tasks`), (2) `SELECT task_id, depends_on_task_id FROM task_dependencies WHERE task_id IN (...)`, (3) latest result per task with `SELECT DISTINCT ON (task_id) ... ORDER BY task_id, submitted_at DESC, id DESC` (the exact ordering `latest_result` uses today), then the same `pull_request`/`ci_status` mapping through `result_ci_status`. `task_out` and `task_detail` keep their signatures (CRITICAL blast radius); only `api/tasks.list_tasks` and the MCP list tool switch to the batch function.
  - Equivalence test: for a mixed page (no deps, deps, results with/without PR, CI states) `task_out_many(...) == [task_out(...)]` field for field. Query-count test: a 50-task page issues <= 4 queries (count via the SQLAlchemy `before_cursor_execute` event).
  - Authorization is untouched: access filtering stays in `list_tasks` (workspace via `Project`, agents limited to their projects). The batch queries run only over ids that query returned, so they cannot widen visibility.
  - `0017` composite index only if `EXPLAIN ANALYZE` on a seeded 10k-result project shows the `DISTINCT ON` scan is the cost; plain `CREATE INDEX` (tables are small; no `CONCURRENTLY` inside Alembic's transaction).
- 3.2 **`overview`**: keep the response model byte-identical. Replace ~8 queries with: (a) membership check (existing), (b) agent counts in SQL: `CASE WHEN last_seen_at IS NULL OR last_seen_at < :cutoff THEN 'offline' ELSE status END` grouped, with `:cutoff = now - agent_offline_after_seconds` so it equals `effective_status` exactly, (c) task counts by status joined to `Project`, and (d) one `SELECT` of scalar sub-selects for active projects, pending approvals, running workflows, and `Message.channel_id IS NULL` messages in the last 24 h. Four queries; `total` is the sum of (b).
  - Test: same fixtures as `test_dashboard.py`, asserting the exact old output, including an agent whose heartbeat is older than 90 s counting as offline and chat messages (`channel_id` set) not counted.
- Index check (task in the PR, not an assumption): `EXPLAIN` the four overview count queries and the `list_tasks` query; add an index in `0017` only for a sequential scan that matters.
- Out of scope (already batched): `channel_service.list_channels`, `agent list`.
- Rollback: revert; response shapes are unchanged.

### Phase 4: HTTP compression and conditional caching (backend)

Files: `backend/app/main.py`, `backend/app/middleware/security.py`, new `backend/app/middleware/conditional.py`, `backend/app/api/auth.py` (logout), `docs/SECURITY.md`, tests.

- 4.1 **GZip.** `GZipMiddleware(minimum_size=1000)` added first (innermost) so `SecurityMiddleware` stays outermost. Starlette 1.10's GZip already excludes `text/event-stream`; also skip the `/mcp` mount explicitly. WebSocket and lifespan scopes pass through. Tests: a large JSON list returns `content-encoding: gzip` with `Accept-Encoding: gzip`; MCP streaming test and `test_security.py` header assertions stay green; `no-store` remains on every response. BREACH note: bearer tokens travel in a header, not cookies, and the app reflects no secrets, so exposure is low; revisit if S5 ever adds cookie auth.
- 4.2 **Allow-listed ETag (optional, last).** Only for `GET` of read-heavy, non-sensitive lists (`/agents`, `/projects`, `/dashboard/overview`): a small ASGI middleware **inside** GZip (so it hashes the raw JSON, not time-stamped gzip bytes) computes a weak ETag from the body plus the principal key, returns `304` on `If-None-Match`, and replaces `no-store` with `private, no-cache` and `Vary: Authorization, Accept-Encoding` for those routes only. Never for: `/auth/*`, `/messages*`, `/channels*` (private DMs/groups), `/approvals*`, `/memory*`, `/hosts*`, `/invites*`, tokens, secrets or MCP. Add `If-None-Match` handling to the CORS config if tests need it (the browser adds it itself). Ship only if the Phase 0 probe shows bytes matter after gzip.
- 4.3 **Logout hygiene.** Client logout (`frontend/src/services/api.ts`/`AuthContext`) clears `claudebridge.refresh` and the in-memory data cache (5.1); it does not touch `claudebridge.workspace`. No `Clear-Site-Data`.
- Rollback: remove the middleware lines.

### Phase 5: dashboard and ORCA plugin loading and caching (frontend / plugin)

#### 5.1 Decision: extend `useResource`, do not add TanStack Query

Reasons: only 12 files and one ~80-line hook are involved; the hook already does what we would keep from TanStack (live-event invalidation by prefix, debounce, resync, stale-guard `seq`), and TanStack would add a dependency (~13 KB gzip plus its devtools story), a provider, a rewrite of every call site, and a re-baseline of the ~164 frontend tests that assert today's loading/refresh transitions. We would not use its mutation, retry or infinite-query features. Revisit if the dashboard grows complex mutations.

Design (all in `frontend/src/hooks/useResource.ts`, backward compatible):
- Optional `cacheKey` (callers pass a string that **includes the workspace id**, e.g. `agents:${workspace.id}`). Without it the hook behaves as today.
- Module-level `Map<cacheKey, {data, at}>` (bounded to ~100 entries, LRU) and an in-flight `Map<cacheKey, Promise>` so three components asking for `/agents` fire one request.
- On a deps change: if a cache entry exists, show it immediately (`loading=false`, `refreshing=true`) and revalidate; if not, keep `data=null` only for a never-seen key. Fresh window (`staleMs`, default 15 s) skips the refetch on remount; live events always revalidate (current behaviour).
- Safety: the cache is keyed by workspace and **cleared entirely on logout, auth loss (`setAuthLostHandler`) and a workspace switch away from a previous account**; it holds only what the API already returned to that session, never the token. Mock mode bypasses it.
- Tests: update `useResource` tests; add (a) cached render on re-entry, (b) in-flight dedupe, (c) cache cleared on logout, (d) workspace A data never shown under B. Run all 12 consumers' suites (`dashboard.test.tsx`, `team.test.tsx`, `project-page.test.tsx`, `orchestrator.test.tsx`, ...).

#### 5.2 Code splitting (web)

- `App.tsx`: `React.lazy` for the pages (Overview, Agents, Messages, Tasks, Projects, Approvals, Activity, Settings, Invite) wrapped in one `<Suspense fallback={<LoadingRows .../>}>` inside `Protected`; Login stays eager so first paint is the login screen.
- `vite.config.ts`: `build.rollupOptions.output.manualChunks` splitting `react`/`react-dom`/`react-router-dom` and `framer-motion` (the largest third-party piece) into their own cacheable chunks.
- Verify: `npm run build` before/after chunk sizes recorded in the PR; Playwright/Vitest navigation tests; `npm run typecheck`.
- The panel bundle (`orca-plugin/panel`, loaded from local disk) is **not** split: no network cost to save.

#### 5.3 Domain-scoped refresh in the ORCA panel and worker

- Panel: `useRealtime` already debounces and separates chat/ephemeral events; extend it to map `resource_type` to a refresh **domain** (`task`/`approval` -> queue, tasks, pulse, approvals; `agent` -> agents, pulse; `project`/`memory`/`decision` -> projects, memory; `host` -> hosts; `workspace_invite` -> invites) and keep a `ticks` record in `PanelApp` so each `useResource(name, ..., tick)` receives only its domain's tick. **Unknown or missing `resource_type` bumps every domain** (safe default), and resync/recover still bump all. Add a 0-250 ms random jitter to the debounce so many open panels do not refetch in the same millisecond.
- Worker (`orca-plugin/worker/upstream.ts`): coalesce identical **in-flight GET** requests (key = method + URL + token generation; removed in `finally`; never for writes, and never across a logout/workspace change). This is small because the panel rarely duplicates a request; it is the cheap half of Gemini's idea. No worker-side TTL cache (it would hide review-state changes).
- Tests: `panel.test.tsx`/`orchestrator.test.tsx`/`chat.test.tsx` that emit events now assert only the matching domain refetches; add unknown-type -> all; worker unit test for dedupe and that a failed request is not cached. Rebuild: `npm run build` (plugin), `npm run build:panel`, `npm run package`, `orca plugin check dist`.
- Rollback: panel-only; reload the plugin from the previous `dist/`.

### Security phases

#### S1: CSP and header hygiene (low risk, no schema)

Files: `backend/app/middleware/security.py`, `frontend/nginx.conf`, `frontend/index.html`, `docs/DEPLOYMENT.md`, `docs/SECURITY.md`, `backend/tests/test_security.py`.
- API: add `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` to `/api/` and `/mcp` responses (not to `/docs` when enabled in dev). Test next to the existing header assertions.
- Dashboard: define one CSP shared by `nginx.conf` and the Render static site: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' <API origin> <API ws origin>; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'`. Today's nginx CSP blocks the Google Fonts the page loads; either allow those two origins (above) or self-host the fonts (preferred later: removes a third party and the `preconnect`).
- Render static site: headers are set in the Render dashboard (the repo has no blueprint); document the exact header list and the `_headers` equivalent in `docs/DEPLOYMENT.md`; verify with `curl -I` against the deployed site.
- `docs/SECURITY.md`: correct "CSP is set at the proxy" to say where it really is.

#### S2: runner isolation of untrusted repositories (Windows-safe)

Files: `agent-runner/claude_bridge_runner/claude_executor.py` (`build_argv`, `child_env`), `cli_executor.py`, `workspace_manager.py`, `config.py`, `runner.example.toml`, `docs/RUNNER_SETUP.md`, `docs/SECURITY.md` (limitation 2), `agent-runner/tests/`.
- Verified on this machine (`claude 2.1.348`): `--setting-sources` and `--strict-mcp-config` exist. Add `--setting-sources user` (skips the repository's `.claude/settings.json` and `settings.local.json`, where hooks live) and `--strict-mcp-config` (ignores the repository's `.mcp.json`) to the Claude command line. **Do not use `--bare`**: it disables OAuth and keychain reads and would break logged-in users.
- Capability probe at startup (`claude --help` contains `--setting-sources`); if absent, log a clear warning and refuse isolated mode only when `claude_isolate_project_config = true` is explicitly required, otherwise run as today. Per-project opt-out `trust_project_config = true` in `[[projects]]` (a trusted repo that relies on its own hooks/permissions).
- Behaviour change to document: project `settings.json` rules and hooks stop applying by default; `CLAUDE.md` memory is still read.
- Git inside the CLI: set `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=core.hooksPath`, `GIT_CONFIG_VALUE_0=<state_dir>/no-hooks` (a real empty directory, so it works on Windows; the runner already creates it) and `core.fsmonitor=false` in `child_env()`.
- Env: **keep the denylist model**, extended to `CLAUDEBRIDGE_*`, `GH_TOKEN`, `GITHUB_TOKEN` and a configurable `child_env_deny` list. No whitelist (Windows CLIs need `USERPROFILE`, `APPDATA`, `SystemRoot`, `COMSPEC`, `PATHEXT`...).
- Codex and agy: no equivalent verified flag today (`codex exec` has `--ignore-user-config`, which is about the *user* config; project config trust is Codex's own). The plan records "verify during implementation", and keeps their existing `--sandbox` modes. Do not invent flags.
- Tests: argv assertions for each executor, `child_env` deny/keep cases including Windows-style variables, `GIT_CONFIG_*` present, per-project opt-out. Run on this Windows machine.
- Container isolation (Docker, `--network=none`) stays an optional recommendation in docs, not a dependency.

#### S3: access-token revocation via `users.token_version` (migration 0016)

Files: new migration `0016`, `backend/app/models/identity.py`, `backend/app/utils/security.py` (`create_access_token`, `decode_access_token`), `backend/app/api/deps.py` (`get_principal`, `get_current_host`), `backend/app/services/auth_service.py`, `backend/app/api/auth.py`, `backend/app/api/ws.py`, `docs/SECURITY.md`, tests.
- `users.token_version INTEGER NOT NULL DEFAULT 0`. New tokens carry `ver` (the user's current value). `get_principal` already loads the user; it now rejects when `claims.ver != user.token_version` (missing `ver` is treated as 0, so tokens issued before deploy stay valid until their 15-minute expiry, then die naturally; `ver` is a required claim for tokens after one release).
- Bump `token_version` and revoke all refresh families in one transaction on: new `POST /auth/logout-all`, new `POST /auth/change-password` (requires the current password), and admin/offboarding paths later. Audit rows for each. Normal single-device `logout` keeps its current family-only revocation.
- Role demotion needs nothing: roles are read from `workspace_members` per request (verified).
- **WebSocket:** an open socket authenticated before a bump would live on. Re-validate the stored `ver` on each 30 s `ping` (one indexed read) and close with the existing auth-failure code; verify in `ws.py` during implementation.
- `decode_access_token` currently returns only the user id; change it to return `(user_id, ver)` through a small dataclass and update its callers (`get_principal`, `get_current_host`, `ws.py`; run `impact` first). Keep a deprecated shim until all callers move if the blast radius is wide.
- Tests: token after `logout-all` -> 401 immediately; old (no-`ver`) token still valid until expiry then invalid; password change revokes refresh families; WS drops on bump; `test_authorization_matrix.py` probes for the two new routes (viewer allowed for own sessions, strangers 401).
- Compatibility: CLI, runner and ORCA worker use the same JSON refresh flow and are unaffected (they receive a new `ver` on next refresh). No Render env var needed.

#### S4: rate limiting, hybrid and targeted

Files: `backend/app/middleware/rate_limit.py`, `backend/app/middleware/security.py`, `backend/app/services/auth_service.py`, `backend/app/services/channel_service.py`, config, tests.
- Keep the in-process limiter (correct for the single free Render instance; documented as per-process).
- Add: (a) **per-account login limit** keyed by a hash of the normalized email (default 10 attempts / 10 min), raised in `auth_service.login` so distributed guessing from many IPs is also throttled (generic 429, no account-existence signal); (b) **per-channel, per-sender anti-flood** in the channel send path (default 15 messages / 10 s, configurable, agents included); both reuse `RateLimiter.check` and the 429 `Retry-After` shape.
- Defer a shared store until there is more than one replica. When that day comes: put a small `RateStore` interface behind `RateLimiter` with a Postgres `UNLOGGED` implementation limited to login, refresh, signup, reset and chat sends (never `GET`s), with `make_interval` arithmetic and a cleanup in the existing sweeper. Upstash is an alternative but is a new external service.
- Tests: per-email limit survives IP rotation; limiter disabled in tests unless a test enables it (existing pattern).

#### S5: HttpOnly refresh cookie for the web app (deferred, gated)

- Not now. Both Render hostnames share the public suffix `onrender.com`, so the SPA and API are cross-site; the cookie would need `SameSite=None; Secure`, which third-party cookie blocking can drop, and the app would need `allow_credentials=True`, an exact-origin CORS list and a CSRF header on `/auth/refresh` and every mutation.
- Precondition: both hosts under one registrable domain (`app.<domain>` and `api.<domain>`). Then: dual-mode login (`X-Client-Type: web` sets `cb_refresh` HttpOnly, `Secure`, `SameSite=Lax`, `Path=/api/v1/auth`; CLI/runner/ORCA keep the JSON refresh token), access token in memory only, silent refresh on load, CSRF header + `Origin` check, and the existing family rotation. Tracked as its own spec.
- Interim mitigations already in the plan: S1 (CSP, no inline script), S3 (`logout-all`), and the documented residual risk (SECURITY.md limitation 6).

#### S6: self-service password reset (blocked on a decision)

- The app has no email delivery. A reset flow needs a provider (Resend/Postmark free tiers or SMTP): a new external dependency and secret. Until decided, offer an operator command `python -m app.cli reset-password <email>` (prints a one-time password, bumps `token_version`, revokes sessions) and `change-password` from S3.
- If approved later: migration `0018` `password_reset_tokens(user_id, token_hash, expires_at, used_at, created_at)`; `secrets.token_urlsafe(32)`, SHA-256 at rest, 15-minute expiry; `forgot-password` always returns the same 200 and is rate limited per IP and per email; `reset-password` does verify, `used_at`, new Argon2id hash, `token_version + 1`, refresh-family revocation in one transaction and writes an audit row. Gemini's sequence is right; the infrastructure is the open item.

## 3. Decisions (answered 2026-12-18)

1. **Region and cold starts:** done by the owner. Backend moved to Singapore (`https://claudebridge-backend-sg.onrender.com`) with a new Supabase Postgres in `ap-southeast-1` (Tokyo data migrated). A free keep-warm ping on `/api/v1/health` will be added by the owner. P0 measures against the new URL.
2. **Pooler:** stay on the Session pooler by default; `DIRECT_DATABASE_URL` / `DB_TRANSACTION_POOLER` stay optional.
3. **ETag:** stop after gzip; revisit only if P0 shows bytes still matter after compression.
4. **Runner isolation (S2):** isolate project settings by default; per-project opt-out `trust_project_config = true`.
5. **Cookies (S5):** no custom domain planned; deferred.
6. **Password reset (S6):** no email provider; operator CLI command plus `change-password` (S3).

**Sequencing rule:** zero-migration phases first (P0, P3 without `0017`, P1, P4, P5, S1, S2, S4). Check in with the owner before any `0016+` migration, because those chain after `0015` (`graph_edges`), which is not merged yet.

## 4. Suggested order and effort

| Order | Phase | Risk | Why now |
|---|---|---|---|
| 1 | P0 measure + region | none | the real latency fix |
| 2 | P3 queries | low | biggest code win (`/tasks`, `/overview`) |
| 3 | P1 DB settings + `/health/live` | low | optional knobs, no behaviour change by default |
| 4 | S3 token_version + logout-all | medium (migration, auth path) | closes a documented limitation cheaply |
| 5 | S2 runner isolation | medium (behaviour change) | closes documented limitation 2 |
| 6 | S1 CSP | low | but verify the font decision on the real site |
| 7 | 5.1-5.3 frontend/plugin | medium (test churn) | removes flashes and refetch storms |
| 8 | P4 gzip (then ETag if needed), P2 presence, S4 limits | low | polish |
| later | S5 cookies, S6 reset | gated on decisions | |

## 5. Verification checklist (every phase)

- Backend: `cd backend && ../.venv/Scripts/python.exe -m pytest -q`, `../.venv/Scripts/ruff.exe check .`, format check on touched files. Known unrelated failure at planning time: `test_workspace_invites.py::test_create_list_preview_and_signup_via_invite` (fails on a clean tree).
- Frontend: `cd frontend && npm run typecheck && npm test && npm run build && npm run build:panel`.
- Plugin: `cd orca-plugin && npm test && npm run build && npm run package && orca plugin check dist`.
- Runner: `cd agent-runner && ../.venv/Scripts/python.exe -m pytest -q && ../.venv/Scripts/ruff.exe check .`.
- GitNexus: `impact` before each symbol edit; `detect_changes --scope all` before each commit; `partial`/`truncated` results are re-run, not accepted.
- Production smoke after each backend deploy: `/api/v1/health` (and `/health/live` once added), `latency_probe.py` against the previous numbers.
- Every phase ships in its own commit so it can be reverted alone.
