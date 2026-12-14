# ORCA Panel Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A native ORCA plugin that adds a compact ClaudeBridge panel to ORCA's right sidebar, with a Developer view (review, approve, agents) and a read-only Manager view.

**Architecture:** An `orca-plugin.json` plugin (`trusted-worker`) with one sandboxed html panel. The worker owns the network, the session and the WebSocket and answers typed requests from the panel (`orca.plugin.request` / `orca.plugin.on`); the refresh token lives in the OS keyring (`secrets:own`). The panel is a compact build of code in `frontend/` and never sees a token.

**Tech Stack:** ORCA plugin API 1.x (ORCA >= 1.4.291), Node 24 worker (global `fetch` and `WebSocket`), TypeScript bundled with esbuild into `worker.mjs`, vitest; React/Vite/Tailwind in `frontend/`.

**Spec:** `docs/superpowers/specs/2026-12-14-orca-panel-plugin-design.md` (read it and `docs/SECURITY.md` first).

## Global Constraints

- The worker has **no third-party runtime dependencies**, no `child_process`, no `eval`, no dynamic `import()`, and talks to exactly one origin: the configured ClaudeBridge server.
- Server URL: `http://` only for `localhost`/`127.0.0.1`, otherwise `https://`; redirects are never followed off the configured origin; no token in a URL.
- The refresh token is stored only through `secrets.set`; the access token only in worker memory; the panel receives neither. If `secrets.protection` is not `os-keyring`, the session is kept in memory only and the panel says so.
- The worker is not a generic proxy: only the typed handlers in the Interfaces below, each calling one fixed endpoint with validated input (ids are UUIDs, `action` is `approve|reject`, free text capped at 2000 characters).
- The role comes only from the server (`/auth/me` and workspace members). `cb.review` is refused unless the role is member or higher and preview-as-manager is off.
- `frontend/src/services/api.ts` and the existing dashboard are not modified. The panel has its own thin client that calls only `orca.plugin.request`.
- Layout works from 220 px width up (the default sidebar width measured in the smoke test is 219 px).
- Verification commands: `cd orca-plugin && npm test && npm run build && orca plugin check .`; `cd frontend && npm run typecheck && npm test && npm run build && npm run build:panel`; backend and runner suites stay green if touched (`cd backend && ..\.venv\Scripts\python -m pytest -q`).
- `docs/SECURITY.md` gets the trusted-worker section in Task 6, not earlier (it describes behaviour that must exist first).
- Commit steps run only when the user says to commit.

## Review Focus

1. The access token expires mid-session and the refresh token has been revoked: the panel returns to "Sign in" without a blank screen or a retry storm.
2. The ClaudeBridge server is unreachable, or ORCA stops the idle worker and restarts it: the panel shows "reconnecting", polls `cb.ping`, re-authenticates, and refetches after the reconnect.
3. A user in several workspaces, or in none: picker or a clear empty state; the role never widens, and a `VIEWER` can never trigger a write by any handler.
4. A 220 px wide panel with a 120-character task title, 100+ tasks, zero tasks, zero agents, and a task with no verification fields: no horizontal scroll, no crash.
5. A server URL such as `http://example.com`, `https://x@evil.test`, or one that redirects to another host is refused; malformed handler input (non-UUID id, unknown action, 10 000-character reason) is rejected with `invalid_params`.

## File Structure

New: `orca-plugin/` (`orca-plugin.json`, `package.json`, `tsconfig.json`, `worker/{main,config,upstream,realtime,handlers,validate}.ts`, `test/*.test.ts`, `scripts/build.mjs`); `frontend/panel.html`, `frontend/vite.panel.config.ts`, `frontend/src/panel/*`.
Build outputs (git-ignored): `orca-plugin/worker.mjs`, `orca-plugin/panel/`.
Modified: `frontend/package.json` (`build:panel`), `.gitignore`, `docs/SECURITY.md`, new `docs/ORCA_PANEL.md`.

---

### Task 1: ORCA smoke test — DONE (2026-12-14)

- [x] Results recorded in spec §3: the panel and worker load from a Development folder; panel width 219 px; the panel's `fetch` is blocked; the worker reached `/api/v1/health` (200) and opened `/api/v1/ws`; keyring round trip ok; `plugin.request` and `panels.post` work; granted capabilities match the manifest.
- [ ] **Cleanup (user action):** unload the throwaway `claudebridge-smoke` dev plugin in Settings → Plugins → Development folders, then delete `C:\Users\lumaa\orca-dev-plugins\claudebridge-smoke`. Do this when Task 2 starts so the real plugin does not clash in the sidebar.

### Task 2: Worker core

**Files:**
- Create: `orca-plugin/orca-plugin.json`, `orca-plugin/package.json`, `orca-plugin/tsconfig.json`, `orca-plugin/scripts/build.mjs`, `orca-plugin/worker/{main,config,upstream,realtime,handlers,validate}.ts`, `orca-plugin/test/{config,upstream,realtime,handlers,validate}.test.ts`

**Interfaces:**
- Produces: `validateServerUrl(input: string): URL` (throws `Error("invalid_server_url")`); `class Upstream { constructor(deps: { orca: WorkerHost; fetchImpl?: typeof fetch; now?: () => number }); setServer(url: URL): void; login(email: string, password: string): Promise<void>; logout(): Promise<void>; accessToken(): Promise<string>; me(): Promise<Me>; get<T>(path: AllowedGet): Promise<T>; post<T>(path: AllowedPost, body: unknown): Promise<T> }` where `AllowedGet`/`AllowedPost` are string-literal unions of the fixed endpoints; single-flight refresh before expiry and once on 401; `class Realtime { constructor(deps); start(workspaceId: string): void; stop(): void }` posting `cb.event` and `cb.resync` through `orca.panels.post`; handler names `cb.ping`, `cb.session` -> `{ signedIn: boolean; role: "owner"|"admin"|"member"|"viewer"|null; workspaces: {id: string; name: string; role: string}[]; workspaceId: string|null; previewManager: boolean; keyring: "os-keyring"|"memory-only" }`, `cb.login({email,password,serverUrl})`, `cb.logout()`, `cb.setWorkspace({workspaceId})`, `cb.queue()`, `cb.agents()`, `cb.pulse()`, `cb.decisions()`, `cb.review({taskId,action,reason?,override?})`, `cb.setPreview({on})` (turning preview off is refused for viewers).
- Manifest: `manifestVersion 2`, `id "claudebridge"`, `execution "trusted-worker"`, `engines.orca ">=1.4.291"`, `pluginApi 1`, `main "worker.mjs"`, one panel `{ id: "panel", title: "ClaudeBridge", icon: "agent", entry: "panel/index.html" }`, capabilities `secrets:own`, `storage:own`, `settings:own`, and a `server` setting (string) for the URL.

- [ ] **Step 1: Write failing tests (vitest, mocked `orca` and `fetch`):** `validateServerUrl` rejects `http://example.com`, `ftp://x`, `https://user:pw@x.test`, `javascript:alert(1)`, empty and accepts `http://127.0.0.1:8010`, `http://localhost:8010`, `https://x.onrender.com`; `Upstream.accessToken` refreshes once under concurrent calls, retries once on 401, clears the stored refresh token and reports signed-out when refresh returns 401; a response redirecting to another origin is refused; `login` stores only the refresh token through `secrets.set` and never the access token; when `secrets.protection` is not `os-keyring` nothing is persisted and `cb.session.keyring` is `"memory-only"`; `Realtime` sends the first-message auth `{type:"auth",token,workspace_id}`, reconnects with backoff between 1 s and 30 s (fake timers), re-authenticates with a fresh token each time, posts `cb.resync` on a `resync` frame and after every reconnect; handlers reject non-UUID ids, unknown actions and over-long reasons with `invalid_params`; `cb.review` is refused for a viewer, and refused while preview-as-manager is on; `cb.setPreview({on:false})` is refused for a viewer; every handler calls exactly one fixed path.
- [ ] **Step 2: Run `cd orca-plugin && npm test`; expected FAIL.**
- [ ] **Step 3: Implement the modules.** `main.ts` exports `activate(orca)` registering each handler with `orca.panels.handle`. Server URL comes from `orca.host.call("settings.get", ...)` or `storage` as the host API provides; sign-in input overrides and persists it after validation. Bundle with esbuild (`format: esm`, `platform: node`, no externals) into `orca-plugin/worker.mjs`.
- [ ] **Step 4: Run `npm test && npm run build && orca plugin check .`; expected: tests pass and the manifest is ok.**
- [ ] **Step 5: Manual check:** `orca plugin dev load orca-plugin` (approve when prompted), then `orca plugin dev request . cb.session --data '{}'` against the local backend; expected `signedIn: false`; then `cb.login` with a real local account and `cb.queue`.
- [ ] **Step 6: Commit** `feat: ORCA plugin worker for ClaudeBridge`.

### Task 3: Panel UI (read-only core)

**Files:**
- Create: `frontend/panel.html`, `frontend/vite.panel.config.ts`, `frontend/src/panel/{main.tsx,PanelApp.tsx,client.ts,useSession.ts,useRealtime.ts,SignIn.tsx,WorkspacePicker.tsx,LiveAgents.tsx,TeamPulse.tsx,NeedsReview.tsx,panel.css}`, `frontend/src/panel/panel.test.tsx`
- Modify: `frontend/package.json` (add `"build:panel": "vite build -c vite.panel.config.ts"` writing to `../orca-plugin/panel`), `.gitignore`

**Interfaces:**
- Consumes: Task 2 handler names. Produces: `panelClient` with `request<T>(name: string, input?: unknown): Promise<T>` wrapping `window.orca.plugin.request` (timeout 15 s, errors mapped to `{ code, message }`) and `onEvent(handler)` wrapping `window.orca.plugin.on("cb.event" | "cb.resync")`; hooks `useSession()` and `useRealtime()` (shows "reconnecting", polls `cb.ping` about every 20 s while visible, refetches after `cb.resync`).

- [ ] **Step 1: Write failing tests (existing vitest style, `panelClient` mocked):** `shows Sign in when signed out`; `shows memory-only warning when keyring is unavailable`; `shows workspace picker for several workspaces`; `renders Live Agents with status and tool icon`; `renders Team Pulse counts (running, waiting approval, blocked)`; `220px layout: 120-character title truncates and nothing overflows horizontally` (assert `scrollWidth <= clientWidth` on the container in jsdom with the width style applied); `empty states for zero tasks and zero agents`; `shows reconnecting and refetches after resync`; `Needs Review row hides verification and ship fields when absent`.
- [ ] **Step 2: Run `cd frontend && npm test`; expected FAIL.**
- [ ] **Step 3: Implement** with the existing types, `ToolIcon` and `ui.tsx` primitives; single column; theme from `--orca-*` variables; mock mode (`VITE_MOCK=1`) that serves canned handler responses so the panel can be developed in a browser with no ORCA.
- [ ] **Step 4: Run `npm run typecheck && npm test && npm run build && npm run build:panel`; then `orca plugin check orca-plugin` and `orca plugin shot orca-plugin` and look at the screenshot at the sidebar width. Expected: all pass and the layout fits.**
- [ ] **Step 5: Commit** `feat: ClaudeBridge ORCA panel UI`.

### Task 4: Developer actions

**Files:**
- Modify: `frontend/src/panel/NeedsReview.tsx`, `client.ts`, `panel.test.tsx`, `orca-plugin/test/handlers.test.ts`

- [ ] **Step 1: Write failing tests:** `approve sends one cb.review and removes the row`; `reject requires a reason`; `approve anyway appears only when the gate blocks and requires a reason`; `a 403 or 409 shows the server message and keeps the row`; `action buttons are absent when the session is read-only`; worker side: `cb.review forwards to POST /api/v1/tasks/{id}/review with {action, reason, override}`.
- [ ] **Step 2: Implement; run the frontend and plugin suites; expected pass.**
- [ ] **Step 3: Commit** `feat: approve and reject from the ORCA panel`.

### Task 5: Manager view and Preview as Manager

**Files:**
- Modify: `useSession.ts`, `PanelApp.tsx`, `TeamPulse.tsx`; create `RecentDecisions.tsx`; tests in both packages

- [ ] **Step 1: Write failing tests:** `viewer renders the Manager view with no action buttons`; `member renders the Developer view`; `Preview as Manager hides actions and the worker then refuses cb.review`; `preview cannot be turned off by a viewer`; `recent shared-memory decisions render read-only`.
- [ ] **Step 2: Implement; run both suites and a manual check with a `VIEWER` account added through the members API; expected pass.**
- [ ] **Step 3: Commit** `feat: manager read-only view in the ORCA panel`.

### Task 6: Packaging, docs and manual test

**Files:**
- Create: `docs/ORCA_PANEL.md`
- Modify: `docs/SECURITY.md`, `README.md` (one line)

- [ ] **Step 1: Write `docs/ORCA_PANEL.md`:** build commands (`npm run build` in `orca-plugin` and `npm run build:panel` in `frontend`), install via Settings → Plugins → Turn on plugins → Development folders → `orca-plugin/`, approving the worker and capabilities, sign-in, inviting a manager as `VIEWER`, remote HTTPS setup, troubleshooting (`orca plugin logs local.claudebridge`).
- [ ] **Step 2: Add the `SECURITY.md` section "ORCA panel plugin (trusted worker)":** the plugin runs with the user's full privileges once approved; worker constraints (no dependencies, no `child_process`, `eval` or dynamic import, one fixed origin, typed handlers only); token handling (refresh token in the OS keyring, access token in memory, panel never sees either, panel frame has no network); read-only enforcement in the worker plus server `VIEWER` rules; residual risks (Alpha plugin API, modified copies, viewer-visible data).
- [ ] **Step 3: Manual test in ORCA against the local backend:** sign in as a member, approve a task, sign in as a `VIEWER` and confirm there are no actions, stop the backend and watch "reconnecting", restart it and confirm recovery. Record the results in `docs/ORCA_PANEL.md`.
- [ ] **Step 4: Run all suites; expected pass. Commit** `feat: package and document the ORCA panel plugin`.

---

## Self-Review

- **Spec coverage:** worker responsibilities and typed handlers (Task 2), panel and views (Tasks 3–5), auth and workspace picker (Tasks 2, 3), security notes and `SECURITY.md` section (Global Constraints, Task 6), build order (Tasks 1–6), Phase 2 items intentionally absent (Submit branch, Messages, `workspace:read`, notifications, read-only key, ship states, catalog install).
- **Type consistency:** handler names and `cb.session` fields are used identically in Tasks 2–5; `previewManager` and `keyring` appear in both the worker and panel tests.
- **Proportion:** signatures, test names and spec values only; bodies are left to the implementer.
