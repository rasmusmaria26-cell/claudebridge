# ClaudeBridge ORCA panel plugin — design

Status: revised 2026-12-14 after the ORCA smoke test passed. Nothing here is built.
Supersedes the earlier "sidecar" version of this document (Antigravity `sidecar.json` plus a
localhost proxy), which targeted the wrong plugin system.
Related: `docs/superpowers/specs/2026-12-10-low-friction-ship-flow-design.md` (Needs Review
actions use its verification and ship states when the API returns them), `docs/SECURITY.md`.

## 1. Intent and why

ClaudeBridge is a browser dashboard that lives apart from the place where the team works. The
goal is a compact, always-available **panel in ORCA's right sidebar** so a developer can see
what needs review and approve it without leaving ORCA, and a manager can glance at team progress
without being able to change anything.

## 2. Goals / non-goals / anti-goals

Goals
- A native ORCA plugin (`orca-plugin.json`, `contributes.panels`) that adds a ClaudeBridge panel to the right sidebar.
- Two views from one panel: Developer/Team and Manager/Read-Only.
- Works against a local backend (`http://127.0.0.1`) and a remote HTTPS backend (Render/VPS), with WebSocket reconnect.
- No duplicated UI: the panel is a compact build of code in `frontend/`.

Non-goals (first cut)
- Replacing the full web dashboard; the panel is a compact subset.
- A new backend permission model; the existing `VIEWER` role is the manager scope.
- Per-agent inbox for human users (inboxes belong to agents).
- Antigravity (`agy`) sidecars and `~/.gemini` plugins.
- Publishing to ORCA's plugin catalog (decided later).

Anti-goals (a failure even if it "works")
- A raw access or refresh token readable by the panel page, written to a repo, or put in a URL.
- A manager-mode session that can approve, reject, submit or change anything.
- A worker that behaves as a generic proxy to arbitrary hosts or arbitrary API paths.

## 3. What the smoke test proved (2026-12-14, ORCA 1.4.304, plugin API 1.10)

- A dev-folder plugin with `trusted-worker` and one panel loads, and the panel renders in the right sidebar.
- `panelWidth` was **219 px** at the default sidebar size, so the layout must work from about 220 px up and widen gracefully.
- The panel frame has no network (`fetch` blocked, as documented). The worker (Node v24.23.0, global `WebSocket`) reached `GET /api/v1/health` (200) and opened `ws://127.0.0.1:8010/api/v1/ws`.
- `plugin.request` (panel to worker) and `panels.post` (worker to panel) both work.
- `secrets.protection` is `os-keyring`; set, get and delete round-tripped.
- Granted capabilities were exactly those declared (`secrets:own`, `storage:own`).

## 4. Constraints

- ORCA rules (from ORCA's plugin docs): panels run in an isolated frame with a closed network and talk to the plugin worker through `orca.plugin.request` and `orca.plugin.on`; the `trusted-worker` profile runs a full-access Node process only after the user approves it on install; the worker may be stopped when idle and restarted on the next request, event or panel request; an html panel's page closes when it is hidden.
- Plugin API is Alpha (`pluginApi` 1, ORCA >= 1.4.291 for `whenHidden`). Pin `engines.orca` and re-run `orca plugin check` on ORCA upgrades.
- Backend facts: access token 15 min, rotating refresh token 14 days; email and password login only; the dashboard WebSocket (`/api/v1/ws`) authenticates with a first message `{"type":"auth","token","workspace_id"}`, needs at least `VIEWER`, and emits `ping` and `resync`.
- `docs/SECURITY.md`: server URLs must be `https://` except localhost; no tokens in URLs or committed files.

## 5. Approaches considered

- **A. Native ORCA plugin: sandboxed panel plus trusted worker (chosen).** The worker owns the network, the session and the WebSocket, and answers typed requests from the panel. Tokens never reach the page; the refresh token lives in the OS keyring.
- **B. Antigravity sidecar with a local Node proxy (earlier plan).** Not ORCA's plugin system; needs a localhost port, a host token with unknown delivery, and file-permission handling. Dropped.
- **C. A `sandboxed-ui` panel with no worker.** Cannot reach ClaudeBridge at all because the frame has no network. Rejected.

## 6. Design

Layout (a dev folder first, later installable from Git):
```
orca-plugin/
  orca-plugin.json     manifestVersion 2, id "claudebridge", execution "trusted-worker", main "worker.mjs"
  worker.mjs           bundled from orca-plugin/worker/*.ts (no third-party dependencies)
  panel/               built from frontend/ (second Vite entry), index.html + assets
  README.md
```
Manifest: one panel `{ id: "panel", title: "ClaudeBridge", icon: "agent", entry: "panel/index.html" }`; capabilities `secrets:own` (refresh token), `storage:own` (chosen workspace, last view), `settings:own` (server URL setting). Later: `workspace:read` for branch and repo (instead of running `git`), `notifications:show` for review alerts.

Worker responsibilities
- Holds the session: calls `/api/v1/auth/login`, `/refresh`, `/logout`; stores only the refresh token via `secrets.set`; keeps the access token in memory; refreshes before expiry and on 401; clears the session if refresh fails. If `secrets.protection` is not `os-keyring`, signing in is refused for persistence (session stays in memory only) and the panel says so.
- Server URL from settings, validated: `http://` only for `localhost`/`127.0.0.1`, otherwise `https://`; redirects are not followed off the configured origin.
- Not a generic proxy: it exposes only typed handlers (`panels.handle`), each calling one fixed endpoint: `cb.session`, `cb.login`, `cb.logout`, `cb.setWorkspace`, `cb.queue` (tasks needing review), `cb.agents`, `cb.pulse`, `cb.decisions`, `cb.review` (approve/reject/override), `cb.setPreview`.
- Realtime: one `WebSocket` to `/api/v1/ws` with first-message auth, exponential backoff (1 s to 30 s, jitter), fresh access token on every reconnect; relays events to the panel with `panels.post("cb.event", ...)`; on `resync` or reconnect it posts `cb.resync` so the panel refetches.
- Because ORCA may stop an idle worker, the panel also polls `cb.ping` while visible (about every 20 s) and refetches after any reconnect; the WebSocket is an optimisation, not the only source of truth.
- Enforcement: `cb.review` is rejected unless the server-reported role is member or higher and preview-as-manager is off. This is defence in depth on top of the server's own `VIEWER` rules.

Panel
- Compact single column designed for 220 px and up (stack, truncate with ellipsis, no horizontal scroll); uses ORCA's `--orca-*` CSS variables so it follows the theme; reuses types, components and (where it avoids token handling) mock data from `frontend/`; its own thin client that calls only `orca.plugin.request`.
- **Developer/Team** (member or higher): *Needs Review* (verification pill, reviewer verdict, **Approve**/**Reject**, **Approve anyway** only when the gate blocks, ship state when present), *Live Agents* (online/idle/busy, tool icon for `claude`/`codex`/`agy`). Phase 2: Submit current branch, Messages.
- **Manager/Read-Only** (`VIEWER`): *Team Pulse* (running / waiting approval / blocked), who is working on what, pending approvals, recent shared-memory decisions. No action buttons are rendered.
- The view comes from the logged-in user's workspace role. **Preview as Manager** (developer sessions only) hides actions in the panel and makes the worker reject writes; it is a convenience, not a security boundary.

## 7. Auth

- First run shows **Sign in** (server URL, email, password). A manager signs in with their own `VIEWER` account, added by a workspace admin through the existing members API. No backend change is required for the MVP.
- After login the worker reads `/auth/me` memberships: one workspace is used automatically, several show a picker, the choice is stored (`storage:own`). The role always comes from the server.
- A scoped read-only API key for managers without a login is a Phase 2 option.
- Local and remote servers both work; no `cors_origins` or `mcp_allowed_hosts` change, because the worker is not a browser.

## 8. Security notes (to land in `docs/SECURITY.md` when this is built)

- **A `trusted-worker` plugin runs with the full privileges of the user.** ORCA only runs it after the user approves it on install. The plugin must therefore be small, reviewable and dependency-free: no third-party packages in the worker, no `child_process`, no `eval`, no dynamic `import()`, no filesystem access beyond ORCA's host APIs, and the only network destination is the configured ClaudeBridge origin.
- Tokens: the refresh token only in the OS keyring (`secrets:own`); the access token only in worker memory; the panel never receives either. The panel frame has no network, so a compromised panel page cannot exfiltrate anything directly.
- The worker only talks to one fixed origin, validated as in §6, and only through typed handlers with strict input validation (ids are UUIDs, actions are an enum, free text is length-capped).
- Residual risks: the ORCA plugin API is Alpha; a user who approves a modified copy of the plugin grants it full local access; a `VIEWER` can read whatever the REST API exposes to viewers, including project memory; ClaudeBridge's own server-side permissions remain the real access control.

## 9. Build order

1. **Smoke test: done** (§3).
2. Worker core with typed handlers, session and realtime, unit-tested with a mocked `orca` object and `fetch`.
3. Panel build reusing `frontend/` code: Sign in, workspace picker, Needs Review, Live Agents, Team Pulse; mock mode for demos; verified with `orca plugin check` and `orca plugin shot` at 220 px.
4. Approve and Reject wired through `cb.review`.
5. Manager view, role detection, Preview as Manager.
6. Packaging, install docs, `SECURITY.md` section, manual test in ORCA.
Phase 2: Submit current branch (after ship-flow Task 5), Messages, branch and repo via `workspace:read`, review notifications via `notifications:show`, scoped read-only key, ship states, catalog or Git-URL install.

## 10. Calls made earlier that still apply

- The role comes only from the server; nothing configured locally can widen the view.
- Login is email and password only; managers are invited as `VIEWER`.
- The panel gets its own thin client; `frontend/src/services/api.ts` and the main dashboard are not changed.
- Verification, ship state and "Approve anyway" render only when the API returns those fields; the panel does not wait for the ship-flow work.

## 11. Left to the builder

Bundler for `worker.mjs` (esbuild expected), exact styling and breakpoints, polling intervals within the limits above, panel icon choice, how the plugin folder is produced from the repo (copy script), whether to keep `whenHidden: "keep"`.
