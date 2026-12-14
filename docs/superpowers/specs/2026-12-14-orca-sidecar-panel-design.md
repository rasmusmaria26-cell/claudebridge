# ClaudeBridge ORCA sidecar panel — design

Status: draft for review. Nothing here is built. Date: 2026-12-14.
Related: `docs/superpowers/specs/2026-12-10-low-friction-ship-flow-design.md` (the Needs Review
actions assume its verification and ship states), `docs/SECURITY.md`.

## 1. Intent and why

Today ClaudeBridge is a browser dashboard that lives apart from the place where the team works.
The goal is a compact, always-visible **ORCA side panel** (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`, about
350–450 px wide) that sits next to the workspace and chat, so a developer can see what needs
review and approve it without leaving ORCA, and a manager can glance at team progress without
being able to change anything.

## 2. Goals / non-goals / anti-goals

Goals
- A plugin that docks a real-time ClaudeBridge panel in ORCA, separate from chat.
- Two views: Developer/Team and Manager/Read-Only, from the same panel.
- Works against a local backend (`http://127.0.0.1`) and a remote HTTPS backend (Render/VPS), with WebSocket reconnect.
- No duplicated UI: the panel reuses `frontend/` code (API client, types, components).

Non-goals (first cut)
- Replacing the full web dashboard; the panel is a compact subset.
- New backend permission model; the existing `VIEWER` role is the manager scope.
- Per-agent inbox for human users (inboxes belong to agents).
- Mobile or non-ORCA hosts.

Anti-goals (a failure even if it "works")
- A raw access/refresh token readable by the page, written to a repo, or put in a URL.
- A manager-mode session that can approve, reject, submit or change anything.
- A localhost proxy that can be used to reach arbitrary hosts or to hit the backend from other local web pages.

## 3. Constraints

- The sidecar is a local Node server launched by ORCA from `sidecar.json` (`command`/`args`, `has_web_ui: true`) and shown in an iframe at the declared `ui_config.views[].path`. The host passes `ANTIGRAVITY_SIDECAR_WEB_PORT` and `ANTIGRAVITY_SIDECAR_UI_TOKEN` through the environment (observed in the installed `structural-biology` plugin; the exact contract is confirmed by the smoke test, §7).
- Plugins load from `~/.gemini/config/plugins/<name>/` and workspace `.agents/plugins/<name>/` (confirmed by the team).
- Iframes do not inherit host CSS: the panel ships its own tokens (the reference uses a `shell.css`).
- Backend facts: access token 15 min, rotating refresh token 14 days (`/auth/login`, `/auth/refresh`, `/auth/logout`); the dashboard WebSocket authenticates with a first message `{"type":"auth","token","workspace_id"}` and needs at least `VIEWER`; server emits `ping` and `resync`; `cors_origins` defaults to `http://localhost:5173`.
- `docs/SECURITY.md`: server URLs must be `https://` except localhost; no tokens in URLs or committed files.

## 4. Approaches considered

- **A. Local proxy sidecar serving a compact build of `frontend/` (chosen).** The sidecar's Node server serves the static panel bundle and proxies `/api/v1` and `/ws` to the configured ClaudeBridge server, holding the credentials. Same-origin for the page, no CORS or CSP changes, no token in page storage.
- **B. Iframe the hosted web dashboard directly.** Least code, but needs `cors_origins`/frame-embedding changes on the server, keeps tokens in `localStorage` inside the iframe, cannot work offline for a local backend, and the full dashboard is not compact. Rejected.
- **C. MCP-only plugin with no UI.** Already possible and does not meet the goal. Kept as an optional `mcp_config.json` addition.

## 5. Design

Layout (installed to `~/.gemini/config/plugins/claudebridge/` or `.agents/plugins/claudebridge/`):
```
plugin.json                       name, displayName, logo, version
mcp_config.json                   optional: existing ClaudeBridge MCP server
skills/claudebridge/SKILL.md      optional
sidecars/claudebridge_panel/
  sidecar.json                    command node, args dist/server.cjs, has_web_ui, AUX_PANE view -> /ui.html
  dist/server.cjs                 static server + proxy (built from sidecar/ in this repo)
  dist/ui/                        compact panel bundle (built from frontend/)
```
Source in this repo: `sidecar/` (the Node proxy) and a second Vite entry in `frontend/` (`panel.html` + `src/panel/`) reusing `services/api.ts`, `types/api.ts`, and the shared components. A build script copies both into the plugin folder.

Proxy rules
- Binds `127.0.0.1` only. Requires the host-provided sidecar token on every request (header or the mechanism the smoke test finds); no `Access-Control-Allow-Origin: *`.
- Forwards only `/api/v1/*` and `/ws`; the upstream origin is fixed from the user config, never taken from a request. No redirects followed off the configured origin.
- Injects `Authorization: Bearer <access>` on REST and sends the first-message auth on the upstream WebSocket itself; the page never sees an access or refresh token.
- Refreshes the access token before expiry and on a 401; on refresh failure it clears the stored session and the panel shows "Sign in".
- Config in `~/.claudebridge/panel.json` (server URL and chosen workspace id only; the role always comes from the server), the refresh token in a separate `0600` file. `http://` accepted only for `localhost`/`127.0.0.1`; otherwise `https://` is required.
- WebSocket: browser to proxy to server with exponential backoff reconnect (1 s to 30 s, jitter), re-authenticates with a fresh access token on every reconnect, and on `resync` or reconnect the panel refetches its lists.

Local context (read-only `GET /local`, fixed commands, no user-supplied paths)
- Current repo and branch for the workspace folder (`git rev-parse --abbrev-ref HEAD`, `git remote get-url origin` with credentials stripped).
- Whether an `agent-runner` is alive for this machine, from a small status file the runner writes in its state directory (needs a runner change), falling back to the server-side runner heartbeat.

Views
- **Developer/Team** (login with a member or higher): *Needs Review* queue (verification pill, reviewer verdict, 1-click **Approve**/**Reject**, **Approve anyway** only when the gate blocks, ship state once available); *Live Agents* (online/idle/busy, tool icon for `claude`/`codex`/`agy`); *Quick actions* (Submit current branch; Phase 2); *Messages* (Phase 2).
- **Manager/Read-Only** (login with a `VIEWER`): *Team Pulse* (running / waiting approval / blocked), who is working on what, pending approvals, recent shared-memory decisions. No action buttons are rendered, and the server rejects writes for `VIEWER` regardless.
- The panel picks the view from the logged-in user's workspace role. An optional **Preview as Manager** toggle (developer sessions only) hides actions client-side for demos; it is a display switch, not a security boundary.

## 6. Auth

- First run shows a **Sign in** form (email and password, plus server URL). The proxy calls `/auth/login` and keeps only the refresh token on disk. A manager signs in with their own `VIEWER` account, invited through the existing workspace-members API.
- No backend change is required for the MVP: the `VIEWER` role, REST authorization and WebSocket check already exist. A scoped read-only API key for managers without a login is a Phase 2 option.
- Server hosting: local `http://127.0.0.1:<port>` and remote HTTPS both supported; `mcp_allowed_hosts` is not involved because the panel uses REST and WebSocket, not MCP; the remote server's `cors_origins` needs no entry because the browser only talks to the local proxy.

## 7. Build order

1. **Smoke test (about 5 minutes, throwaway).** A minimal `plugin.json`, `sidecar.json` (node static server, AUX_PANE `/ui.html`) and a hello-world `ui.html` installed under `~/.gemini/config/plugins/`. Confirm ORCA renders the pane, record the real iframe width, how the sidecar token and port reach the page (env vs query vs header), whether `fetch` and `WebSocket` to the same origin work, and whether the iframe has a CSP or `sandbox` attributes. Update this doc with what it shows before any further work.
2. Proxy server with config, token injection and the proxy rules above, with unit tests.
3. Panel bundle reusing `frontend/` code: Sign in, Needs Review, Live Agents, Team Pulse, mock mode (`VITE_MOCK=1`) for demos.
4. Approve/Reject wired to the existing endpoints; WebSocket reconnect and resync.
5. Manager view and role detection; Preview as Manager toggle.
6. Packaging script, install docs, `SECURITY.md` section.
Phase 2: Submit current branch (after ship-flow Task 5), Messages, runner status file, scoped read-only key, verify and ship states in rows.

## 8. Left to the builder

Bundler choice for `server.cjs`, exact iframe size breakpoints and styling, polling versus WebSocket fallback intervals, plugin logo, whether the sidecar token is required on static assets, how the Windows `agy-node` command differs from `node`.

## 9. Known residual risks

- The sidecar contract (env vars, token delivery, CSP) is inferred from one installed plugin; the smoke test settles it.
- Any local process on the machine can try the localhost port; the host sidecar token and the 127.0.0.1 bind are the only gates.
- The refresh token on disk is protected by file permissions only (the same trust level as `runner.toml`), and Windows ACLs for `0600` need explicit handling.
- A `VIEWER` can read everything in the workspace that the REST API exposes to viewers, including project memory; Team Pulse should show only what the manager is meant to see, but the API does not narrow it further.

## 10. Builder-check resolutions (my calls, to be confirmed)

- **Workspace and role.** After login the proxy reads `/auth/me` memberships. One workspace is used automatically; several show a picker and the choice is remembered. The role comes only from the server; nothing in `panel.json` can widen the view. `VIEWER` gets the Manager view; owner/admin/member get the Developer view.
- **Login method.** The backend offers email and password only (`/auth/login`, optional sign-up). A manager first creates an account (sign-up, or an invite code if the server requires one), then a workspace admin adds that email as `VIEWER` through the members API. SSO and API-key login are out of scope.
- **Read-only enforced in the proxy too.** The proxy keeps a per-session mode. In Manager view, and while "Preview as Manager" is on, it rejects every non-`GET` request except its own refresh/logout. This is defence in depth on top of the server's `VIEWER` rules; the toggle itself is still only a convenience.
- **Sidecar token fallback and go/no-go.** If the smoke test shows the host token cannot be sent as a header on the iframe's requests, the proxy falls back to a per-launch random secret set as an `HttpOnly; SameSite=Strict` cookie, plus `Host` and `Origin` checks that reject any origin other than its own. Never put a token in a URL. If neither works, stop after step 1 and rethink; steps 2–6 are provisional until step 1 is signed off.
- **Shared API client.** The panel gets its own thin client (`src/panel/client.ts`) that calls relative `/api/v1` with no token handling; it shares types and components with the dashboard. `frontend/src/services/api.ts` and the main dashboard are not changed.
- **Ship-flow dependency.** The panel does not wait for the ship-flow work. Verification, ship state and "Approve anyway" render only if the API returns those fields; until then rows show the existing CI/gate information.
- **Windows credential file.** Store it in the user profile directory and run `icacls` to drop inherited access and grant only the current user. No native dependencies; DPAPI is a Phase 2 option.
- **Workspace folder.** Use an environment variable from ORCA if the smoke test finds one; otherwise a `workspace_dir` entry in `panel.json`. Only needed for the branch display and Phase 2 intake.
