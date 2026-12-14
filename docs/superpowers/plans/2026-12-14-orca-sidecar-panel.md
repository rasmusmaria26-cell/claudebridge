# ORCA Sidecar Panel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Dock a compact, real-time ClaudeBridge panel in ORCA's right-hand pane, with a Developer view (review, approve, agents) and a read-only Manager view.

**Architecture:** An ORCA plugin whose sidecar is a local Node server (`127.0.0.1`) serving a compact build of `frontend/` and proxying `/api/v1` and `/ws` to the configured ClaudeBridge server. The proxy holds the credentials, injects bearer tokens, enforces read-only mode, and reconnects the WebSocket; the page never sees a token.

**Tech Stack:** Node 20+, TypeScript, esbuild (single `server.cjs`), vitest; React/Vite/Tailwind in `frontend/`; ORCA plugin files (`plugin.json`, `sidecar.json`).

**Spec:** `docs/superpowers/specs/2026-12-14-orca-sidecar-panel-design.md` (read it, §10 included, and `docs/SECURITY.md` first).

## Global Constraints

- **Task 1 is a go/no-go gate. Do not start Tasks 2–6 until Task 1 is signed off by the user.** Tasks 2–6 are provisional and must be re-read against the smoke-test findings before starting.
- The proxy binds `127.0.0.1` only; upstream origin is fixed from `~/.claudebridge/panel.json`, never from a request; it forwards only `/api/v1/*` and `/ws`; no redirects off the configured origin.
- `http://` upstream only for `localhost`/`127.0.0.1`; otherwise `https://`.
- No token in a URL, in page storage, or in any repo file. Refresh token only in a per-user file with access limited to the current user (`chmod 0600`; on Windows `icacls` removing inheritance and granting only the current user). No native dependencies.
- No `Access-Control-Allow-Origin: *`; `Host` and `Origin` checks reject any origin other than the proxy's own.
- The role comes only from the server (`/auth/me`, workspace members); `panel.json` holds only `serverUrl`, `workspaceId`, optional `workspaceDir`.
- In Manager view and while "Preview as Manager" is on, the proxy rejects every non-`GET` request except `/_panel/*` and its own refresh/logout.
- `frontend/src/services/api.ts` and the existing dashboard are not modified. The panel has its own client (`src/panel/client.ts`) that calls relative `/api/v1` with no token handling.
- Verification commands: `cd sidecar && npm test && npm run build`; `cd frontend && npm run typecheck && npm test && npm run build && npm run build:panel`; backend and runner suites must stay green if touched (`cd backend && ..\.venv\Scripts\python -m pytest -q`).
- Commit steps run only when the user says to commit.

## Review Focus

1. Access token expires mid-session (15 min) and the refresh token has been revoked: the panel returns to "Sign in" without a blank screen or a retry storm.
2. The ClaudeBridge server is unreachable or restarts: WebSocket reconnects with backoff (1 s to 30 s, jitter), re-authenticates with a fresh token, refetches lists on `resync`, and shows a "reconnecting" indicator.
3. A web page in the user's browser sends requests to the proxy port (no or wrong `Origin`/sidecar secret, `Host` rebinding): all rejected.
4. A user in several workspaces, or in none: picker appears or a clear empty state; the role never widens.
5. Narrow widths (350 px) with long task titles, 100+ tasks, zero tasks, and a task with no verification fields: no overflow, no crash.

## File Structure

New: `sidecar/` (proxy source: `src/{server,config,session,proxy,upstream,local,ws}.ts`, tests in `sidecar/test/`, `package.json`, `esbuild` build to `dist/server.cjs`); `plugin/` (templates: `plugin.json`, `sidecars/claudebridge_panel/sidecar.json`, `skills/claudebridge/SKILL.md`, `shell.css`); `scripts/build-plugin.mjs` (assembles the install folder); `frontend/panel.html`, `frontend/vite.panel.config.ts`, `frontend/src/panel/*`.
Modified: `frontend/package.json` (`build:panel` script), `docs/SECURITY.md`, `docs/RUNNER_SETUP.md` (or a new `docs/ORCA_PANEL.md`).

---

### Task 1: ORCA smoke test (about 5 minutes, throwaway) — GATE

**Files:**
- Create (outside the repo): `~/.gemini/config/plugins/claudebridge-smoke/{plugin.json, sidecars/smoke/sidecar.json, sidecars/smoke/server.cjs, sidecars/smoke/ui.html}`

**Interfaces:**
- Produces: written findings appended to spec §7 (a "Smoke test results" subsection) that later tasks rely on: iframe width, how port/sidecar token reach the page, whether same-origin `fetch`/`WebSocket` work, CSP or `sandbox` on the iframe, any workspace-folder env var.

- [ ] **Step 1: Create the minimal plugin.** `plugin.json` `{ "name": "claudebridge-smoke", "displayName": "ClaudeBridge smoke test", "version": "0.0.1" }`; `sidecar.json` copied from the structural-biology one with `command: "node"`, `args: ["server.cjs"]`, `has_web_ui: true`, one view `{ "entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE", "path": "/ui.html", "title": "ClaudeBridge smoke" }`.
- [ ] **Step 2: Write `server.cjs`** (plain `http` server, no dependencies) listening on `127.0.0.1:${ANTIGRAVITY_SIDECAR_WEB_PORT || 0}`; serves `/ui.html`; serves `/echo` returning the request headers, method and URL as JSON; accepts a WebSocket upgrade on `/ws` and echoes messages; logs all `ANTIGRAVITY_*` environment variables (names and whether set, not values of tokens) to `server.log` next to the script.
- [ ] **Step 3: Write `ui.html`** that on load prints: `window.innerWidth`, `location.href` (to see whether a token arrives in the URL), `document.cookie`, the result of `fetch('/echo')` (are any `X-Sidecar-Token` or other host headers present?), the result of opening `new WebSocket('ws://'+location.host+'/ws')` and echoing a message, and whether `window.parent` access throws (iframe sandbox).
- [ ] **Step 4: Reload ORCA's plugins** and open the sidecar from the pane. Expected: "ClaudeBridge smoke" opens in the right-hand pane and shows the page.
- [ ] **Step 5: Record the findings** in spec §7 under "Smoke test results": width, token delivery method (env var only / URL / header / cookie), same-origin `fetch` and WebSocket ok or blocked, CSP or sandbox, env var names, and whether a workspace folder is exposed. State the verdict: GO (header or cookie works), GO with cookie fallback (spec §10), or NO-GO.
- [ ] **Step 6: Stop and ask the user to sign off the verdict. Do not continue to Task 2 without it.** Delete the smoke plugin folder afterwards.

### Task 2: The local proxy (`sidecar/`) — provisional

**Files:**
- Create: `sidecar/package.json`, `sidecar/tsconfig.json`, `sidecar/src/{server,config,session,upstream,proxy,ws,local}.ts`, `sidecar/test/*.test.ts`

**Interfaces:**
- Produces: `loadConfig(path: string): PanelConfig` (`{ serverUrl: URL; workspaceId?: string; workspaceDir?: string }`; throws on bad scheme or non-local `http`); `class SessionStore { constructor(dir: string); load(): { refreshToken: string } | null; save(refreshToken: string): void; clear(): void }` (file permissions applied on save); `class Upstream { constructor(config: PanelConfig, store: SessionStore, fetchImpl?: typeof fetch); login(email: string, password: string): Promise<void>; accessToken(): Promise<string>; me(): Promise<Me>; logout(): Promise<void> }` (single-flight refresh, refresh before expiry and on 401); `createServer(opts: { config: PanelConfig; store: SessionStore; hostToken?: string; uiDir: string }): http.Server`; panel-internal routes `POST /_panel/login`, `POST /_panel/logout`, `GET /_panel/session` -> `{ signedIn: boolean; role: "owner"|"admin"|"member"|"viewer"|null; workspaces: {id: string; name: string; role: string}[]; workspaceId: string|null; readOnly: boolean }`, `POST /_panel/workspace` (`{ workspaceId }`), `POST /_panel/mode` (`{ readOnly: boolean }`, only allowed to turn read-only on for non-viewers and never off for viewers), `GET /local` -> `{ branch: string|null; repo: string|null }`.

- [ ] **Step 1: Write failing tests (vitest, `fetch` mocked):** `loadConfig` rejects `http://example.com` and accepts `http://127.0.0.1:8010`, `http://localhost:8010` and `https://x.onrender.com`; `SessionStore` round-trips a token and sets restricted permissions (POSIX mode `0600`; on Windows asserts the `icacls` command is invoked with the current user only, via an injected runner); `Upstream.accessToken` refreshes once under concurrent calls and clears the store when refresh returns 401; the proxy rejects (403) requests with a wrong `Origin`, a wrong `Host`, and a missing or wrong host token / fallback cookie; forwards `GET /api/v1/tasks` with `Authorization` injected and no client-supplied `Authorization` passed through; refuses `/api/v2/x`, `/etc/passwd` and absolute-URL paths; refuses upstream redirects to another origin; in read-only mode returns 403 for `POST /api/v1/tasks/x/review` but allows `GET`; `POST /_panel/mode {readOnly:false}` is rejected for a viewer session; `GET /local` returns only branch and credential-stripped origin.
- [ ] **Step 2: Run `cd sidecar && npm test`; expected FAIL.**
- [ ] **Step 3: Implement** the modules above. `local.ts` runs `git rev-parse --abbrev-ref HEAD` and `git remote get-url origin` with fixed arguments in `workspaceDir`/the host-provided folder, never from request input. `ws.ts` accepts the browser WebSocket on `/ws`, opens the upstream WebSocket, sends the first-message auth `{type:"auth", token, workspace_id}`, relays frames both ways, and reconnects upstream with backoff (1 s to 30 s, jitter), re-authenticating with a fresh access token each time and forwarding `resync` events. Use the host-token mechanism the smoke test proved (header, or the cookie fallback).
- [ ] **Step 4: Build with esbuild to `dist/server.cjs`; run it against the local backend and `curl` the routes above. Expected: login works, `/api/v1/tasks` returns data.**
- [ ] **Step 5: Commit** `feat: ORCA sidecar proxy`.

### Task 3: Panel bundle (read-only core) — provisional

**Files:**
- Create: `frontend/panel.html`, `frontend/vite.panel.config.ts`, `frontend/src/panel/{main.tsx,PanelApp.tsx,client.ts,useSession.ts,useRealtime.ts,SignIn.tsx,WorkspacePicker.tsx,LiveAgents.tsx,TeamPulse.tsx,NeedsReview.tsx}`, `frontend/src/panel/panel.test.tsx`, `plugin/shell.css`
- Modify: `frontend/package.json` (add `"build:panel": "vite build -c vite.panel.config.ts"`)

**Interfaces:**
- Consumes: Task 2 routes. Produces: `panelClient` with `session(): Promise<SessionInfo>`, `login(email, password)`, `logout()`, `setWorkspace(id)`, `setReadOnly(on)`, `get<T>(path)`, `post<T>(path, body)` (all relative URLs, no tokens); `useRealtime(workspaceId)` returning `{ connected: boolean; lastEvent: unknown }` that refetches on `resync` and shows "reconnecting".

- [ ] **Step 1: Write failing tests with the existing mock/test harness style:** `shows Sign in when not signed in`; `shows workspace picker when several workspaces`; `shows Live Agents with status and tool icon`; `shows Team Pulse counts (running, waiting approval, blocked)`; `renders at 350px without horizontal overflow with a 120-character task title`; `empty states for zero tasks and zero agents`; `shows reconnecting indicator and refetches after resync`; `Needs Review row hides verification and ship fields when the API does not return them`.
- [ ] **Step 2: Run `cd frontend && npm test`; expected FAIL.**
- [ ] **Step 3: Implement** the components, reusing existing types, `ToolIcon`, and `ui.tsx` primitives; single column layout; its own CSS tokens (no host CSS dependency); mock mode via `VITE_MOCK=1` so the panel runs without a backend for demos.
- [ ] **Step 4: Run `npm run typecheck && npm test && npm run build && npm run build:panel`; expected pass.**
- [ ] **Step 5: Commit** `feat: compact ClaudeBridge panel UI`.

### Task 4: Developer actions — provisional

**Files:**
- Modify: `frontend/src/panel/NeedsReview.tsx`, `panelClient`; tests in `panel.test.tsx`; proxy tests if routes change

**Interfaces:**
- Consumes: existing `POST /api/v1/tasks/{id}/review` (`{ action: "approve"|"reject", reason?, override? }`).

- [ ] **Step 1: Failing tests:** `approve sends one review request and removes the row`; `reject requires a reason`; `approve anyway appears only when the gate blocks and requires a reason`; `a failed request (403/409) shows the server message and keeps the row`; `buttons are absent when the session is read-only`.
- [ ] **Step 2: Implement; run frontend suites; expected pass.**
- [ ] **Step 3: Commit** `feat: approve and reject from the panel`.

### Task 5: Manager view and Preview as Manager — provisional

**Files:**
- Modify: `useSession.ts`, `PanelApp.tsx`, `TeamPulse.tsx`; add `RecentDecisions.tsx`; tests

- [ ] **Step 1: Failing tests:** `viewer role renders Manager view with no action buttons`; `member role renders Developer view`; `Preview as Manager hides actions and sends readOnly to the proxy`; `turning Preview off is not offered to viewers`; `recent shared-memory decisions list renders and is read-only`.
- [ ] **Step 2: Implement and run frontend and sidecar suites; expected pass.**
- [ ] **Step 3: Commit** `feat: manager read-only view`.

### Task 6: Packaging and docs — provisional

**Files:**
- Create: `scripts/build-plugin.mjs`, `plugin/plugin.json`, `plugin/sidecars/claudebridge_panel/sidecar.json`, `plugin/skills/claudebridge/SKILL.md`, `docs/ORCA_PANEL.md`
- Modify: `docs/SECURITY.md`

- [ ] **Step 1:** `build-plugin.mjs` builds `sidecar/` and `frontend` (`build:panel`) and assembles `claudebridge/` ready to copy to `~/.gemini/config/plugins/` (a `--install` flag copies it). Manifest fields match the smoke-tested shape. Add `mcp_config.json` only if the user asks.
- [ ] **Step 2:** Run the full flow by hand in ORCA against the local backend: sign in as a member, approve a mock task, sign in as a viewer, confirm no actions, stop the backend and watch reconnect. Record results in `docs/ORCA_PANEL.md`.
- [ ] **Step 3:** Write the `SECURITY.md` section (loopback proxy, credential file, read-only enforcement, residual risks from spec §9) and the install doc (config file, remote HTTPS, manager invite flow).
- [ ] **Step 4: Run all suites; expected pass. Commit** `feat: package and document the ORCA panel`.

---

## Self-Review

- **Spec coverage:** §3 constraints and §5 design (Tasks 2–3), views (Tasks 3, 5), §6 auth and §10 calls (Tasks 2, 5), §7 build order (Tasks 1–6), smoke-test gate and fallback (Task 1, Global Constraints), shared client rule (Task 3), Windows credential handling (Task 2), runner status file and Phase 2 items are intentionally absent (Messages, Submit branch, scoped read-only key, runner status file).
- **Type consistency:** `SessionInfo` fields match the `/_panel/session` response; `readOnly` is the same flag in Tasks 2, 3 and 5; the review request body matches the existing endpoint.
- **Proportion:** signatures, test names and spec values only; bodies are left to the implementer.
