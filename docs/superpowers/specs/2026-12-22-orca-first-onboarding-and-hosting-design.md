# ORCA-first onboarding and agent hosting: design

Status: **approved 2026-12-22, decisions D1 to D12 in Section 9 all accepted as recommended.** Milestone 1 is implemented first (`v0.1.1`); the M2-1 spikes run before any hosting code.
Related: `2026-12-22-zero-terminal-runner-onboarding-design.md` (Phase A shipped; Phases B and C are re-scoped by Section 7 here),
`docs/ORCA_PANEL.md`, `docs/SECURITY.md` ("ORCA panel plugin", "GitHub pull requests and CI").

## 1. Goal and principles

A new user installs the plugin from the ORCA directory and, **without leaving ORCA or opening a terminal**, creates an account, picks or
creates a workspace, optionally lets this computer host agents, and runs tasks. The headless `claude-bridge-runner` stays as the
optional 24x7 and CI-evidence engine.

1. **Least new authority.** Every new ORCA capability is justified by a user-visible feature and is opt-in at the feature level (the
   install prompt still shows it, because ORCA binds approval to the manifest).
2. **The agent never holds more than its lane.** Today a headless agent holds *no* ClaudeBridge credential at all (Section 3.2). Any
   weakening in ORCA mode is explicit, off by default and called out.
3. **Evidence stays separate from claims.** Nothing in this spec lets an agent, or this plugin on the agent's behalf, write CI results
   the plugin did not observe itself (`docs/SECURITY.md`).
4. **One origin per credential.** The user session, the host token and lane tokens each talk only to the configured ClaudeBridge origin.
5. **Honest limits.** ORCA closed means hosted agents offline. Some steps (`gh auth login`) remain a terminal step.

## 2. What was inspected (facts this design depends on)

**ORCA host API 1.10 / manifest v2** (`orca skills get orca-plugin-authoring`):
* Worker methods: `workspace.list`, `project.list`, `workspace.create` (new branch and worktree; `agent` and `prompt` optional; ORCA picks
  the path), `agent.launch`, `agent.resume`, `agents.list` (state `working | blocked | waiting | done`), `terminal.read/create/close/send`,
  `statusBar.update`, `secrets.*`, `storage.*`, `settings.*`, `notifications.show`.
* Events (need `main`): `workspace.created/removed/changed`, `agent.status.changed`. Hooks: `agent.launch.before` (may change `command` and
  add `env`, or deny), `agent.prompt.before`, `agent.tool.before` (**Claude Code only honours a deny**; other agents only report),
  `workspace.create.before/after` (`after` carries `workspaceId`, `path`, `branch`).
* `contributes.statusBarItems` plus `main`: **the worker is started when the plugin is enabled and kept running**; items change with
  `statusBar.update`. This solves "keep the worker alive while hosting" without a tray app.
* `contributes.mcpServers` entries are `url` **or** `command`/`args`/`env` ("nothing secret"). There is **no field for an
  `Authorization` header** and the `url` is static, so a user-chosen ClaudeBridge origin and a bearer token cannot be declared there.
* There is no way to run a process or read a file from the worker: no exit codes, no `git`, no `gh`.
* Any content change re-prompts for approval ("bound to exactly these files and this access").

**ClaudeBridge today:**
* Host registration, heartbeat, hosted-agent list and lane-token minting exist (`/hosts/register`, `/runner/host/heartbeat`,
  `/runner/host/agents`, `/runner/host/agents/{id}/token`). `claim`, `heartbeat`, `progress`, `complete`, `fail` need the **lane**
  token (`cbat_`), not the host token (`cbht_`). `JobHeartbeatResponse.cancel_requested` exists. A job whose heartbeats stop for 120 s is
  recovered (re-queued, up to `runner_max_stale_recoveries`).
* `JobCompleteRequest` accepts `branch`, `commit_hash`, `tests`, `exit_code`, and, **only on the runner's complete call**, `pull_request` and
  `ci_checks`. Agent-facing submit paths cannot set CI fields. The approve gate blocks a PR task without passing CI for the submitted commit.
* The headless runner does the dangerous work itself: worktree per task, sensitive-file filtering on commit, push and PR creation through
  `gh` with a hardened argument list, CI read-back, and it strips `CLAUDEBRIDGE_*`, `GH_TOKEN` and `GITHUB_TOKEN` from the agent's environment.
* The panel worker already has pre-login raw calls with an explicit target server (`login`, `previewInvite`, `signupWithInvite`), session
  refresh, and the validated one-origin client. It has no `child_process` by design.

## 3. Milestone 1: sign-up and server selection inside ORCA

Scope: **no new ORCA capability**, no manifest change except the version. Ships as plugin `v0.1.1`.

### 3.1 Worker (`orca-plugin/worker/`)

* `upstream.ts`
  * `authConfig(server?: URL)`: pre-login `GET /auth/config` through `raw` with an explicit target (the same shape as `previewInvite`). Not
    in `AllowedGet`, because `get()` is the authenticated path; the target override is the pre-login mechanism.
  * `signup(body, server?: URL)`: `POST /auth/signup`, then `login()` with the same credentials (exactly what `signupWithInvite` does), so the
    session adoption, epoch handling and keyring write stay in one place. `"/auth/signup"` is added to `AllowedPost` for type-level
    completeness and routed to `raw` in `post()` next to `/auth/login`; the handler uses the explicit-target method because there is no
    configured server yet on first run.
  * Neither the password nor the invite code is stored, logged or put in an error message. 429 keeps the existing `Retry-After` wording.
* `validate.ts`: `parseSignupInput` (strict keys: `email`, `password` 12..128, `displayName` 1..120, `inviteCode?` <= 200, `serverUrl?`) and
  `parseAuthConfigInput` (`serverUrl?`). Unknown fields rejected, as everywhere else.
* `handlers.ts`
  * `cb.authConfig` -> `{ signup_enabled, invite_code_required }`. On any failure the handler returns `{ signup_enabled: true, invite_code_required: false, unknown: true }` so the form still shows and the server stays the authority (same fallback as `LoginPage`).
  * `cb.signup` -> `resolveOptionalServer`, `upstream.signup`, `realtime.stop()`, `resetState()`, `persistServer(url)`, `loadSession()`. A failed sign-up leaves any existing session untouched.
* Role and preview guards do not apply (pre-login). Tests mirror `cb.login`: success, wrong server, 403 `signup_disabled`, 403 `invalid_invite_code`, 409 `email_taken`, 422 short password, 429 with `Retry-After`, redirect refused, password absent from logs and storage.

### 3.2 Panel (`frontend/src/panel/SignIn.tsx`)

Three modes in one card, switched by a small link row (default `Sign in`):

| Mode | Fields | Notes |
|---|---|---|
| Sign in | email, password | unchanged |
| **Create an account** (new) | name, email, password (12+), invite code only when `invite_code_required` | hidden entirely when `signup_enabled` is false, replaced by "Sign-ups are closed on this server. Ask a workspace owner for an invite." |
| Join with invite | unchanged | unchanged |

* `cb.authConfig` is called on mount and whenever the Local/Hosted target or the (validated, debounced 400 ms) server URL changes; a stale response for a previous server is ignored. While it loads, the mode link stays enabled.
* Password handling is unchanged: read once from the form, cleared immediately.
* Errors map exactly like `LoginPage` (`signup_disabled`, `invalid_invite_code`, `email_taken`, `validation_error`, unreachable).
* After success the panel lands on the existing workspace picker or the single workspace, then on the new **Get started** checklist (Section 5, chunk M2-0).

### 3.3 Stale server UX

* The placeholder `https://claudebridge-backend.onrender.com` is replaced by `https://claudebridge-backend-sg.onrender.com` (also in the `hostedServer` setting placeholder in `orca-plugin.json`).
* **Open choice D1 (Section 9): hosted default.** Recommendation: a **one-click "Use the official hosted server" preset button** that fills the field, with the field itself left blank until clicked and never silently used. Reason: a public-directory user who clicks Sign in should not have credentials sent to an origin they did not choose; a visible preset gives the one-click convenience while keeping the choice explicit. The Local tab stays for developers.

### 3.4 Tests and release

Worker unit tests as above; panel tests for the three modes, config-driven fields, `signup_enabled: false`, stale-response race, password clearing. `npm run build`, package, `orca plugin validate/inspect` (grants identical to `v0.1.0`; the prompt still appears because content changed, but shows the same access). Release `v0.1.1` through the existing `release:stage` / `publish.mjs` flow.

## 4. Milestone 2: ORCA-native agent hosting

### 4.1 Three execution paths compared

| | A. ORCA-native attended | B. ORCA launches the runner | C. Headless runner (today) |
|---|---|---|---|
| Needs install outside ORCA | no | yes (`pipx`), plugin would type it into a terminal | yes |
| Plugin capabilities | `agent:launch`, `workspace:create`, `agent:read` | + `terminal:send` (runs commands) | none new |
| Worker needs `child_process` | no | no (terminal does it) | n/a |
| Agent sees a ClaudeBridge credential | **no (A1)** or short-lived lane token (A2, opt-in) | no | no |
| Controlled commit, secret-file filter, push, PR | **no**: the interactive agent works in a visible worktree | yes | yes |
| Runner-verified CI evidence | **no** | yes | yes |
| Runs unattended 24x7 | no (needs ORCA open and a human for permission prompts) | no (ORCA must stay open) | yes |
| Human sees the work | live, in ORCA | live, in a terminal tab | logs |

**Recommendation (D2):** ship **A (attended)** as the default ORCA hosting mode, with **C** unchanged as the unattended and
evidence-bearing path. **B is not built**: a plugin that installs software by typing into a terminal is a supply-chain consent problem for a
marginal gain over documenting C. A is honest about what it is: *a teammate's assigned task opens in your ORCA as a prepared workspace with
the agent started on it*, not a robot that merges code.

### 4.2 Host mode lifecycle (More > "Host agents on this computer")

State, in plugin `storage`: `hosting: { enabled, hostId, projectMap, approvedAgentIds, maxConcurrent }`. Secrets, in `orca.secrets` (separate keys,
never in panel state): `refresh_token` (existing), `host_token`.

1. **Toggle on** (members and above; viewers never see it): `POST /hosts/register` with the user session (`name` = a machine label the user types,
   prefilled with their ORCA display name plus "laptop"). The returned `cbht_` goes to `secrets.set("host_token")`. If a
   same-name host exists, ask "Replace?" (existing 409 handling and `DELETE /hosts/{id}`).
2. **Heartbeat** every 15 s with `installed_executors` = the agent kinds the user ticked (ORCA cannot probe for installed CLIs; a missing CLI
   surfaces as a launch failure that fails the job with a clear message, Section 4.5) and `configured_project_ids` = the mapped ClaudeBridge projects.
3. **Status bar** item `claudebridge-host` (right-aligned, `command` opens the panel): `Connected` (idle, success tone), `Working: <task title>` (accent), `Needs attention` (warning: an agent is `blocked`/`waiting`, or the token was revoked, or the server is unreachable > 60 s), `Paused` (neutral). Updated by the worker on every state change; `tooltip` carries the one-line reason.
4. **Toggle off / pause**: stops claiming new jobs; running ones continue unless the user chooses "Stop and release" (heartbeat `fail` with `cancelled`, then `DELETE /hosts/{id}` on "Remove this computer").
5. **Revocation**: a `401` on the host token puts the item in `Needs attention`, clears nothing silently, and offers "Re-register".

### 4.3 Project mapping with explicit consent

* A card lists each ClaudeBridge project of the workspace next to a dropdown of ORCA projects from `project.list` (git kind only). The user
  chooses; nothing is auto-matched, because the worker cannot read git remotes. The map is local (`storage`), never sent to the server except as
  `configured_project_ids` (ids only).
* **The plugin never chooses a filesystem path.** Isolation comes from `workspace.create`, which makes a new branch and worktree where ORCA
  puts worktrees for that project. This is stricter than `runner.toml` (`approved_roots` stays the headless runner's concept; `docs/SECURITY.md` is unchanged for it).
* Unmapping a project immediately stops claims for it. The server cannot widen the map (consistent with the Phase C boundary in the earlier spec).

### 4.4 Job lifecycle

Hosted agents the server places on this host are listed by `GET /runner/host/agents` (existing placement logic is unchanged). The user approves
each new agent once in the card (client-side allow-list = today's `host_new_agents = "ask"`).

```
per approved agent, while enabled and below maxConcurrent (default 1; attended mode must not flood the user):
  lane = POST /runner/host/agents/{id}/token            (cbat_, memory only)
  claim = POST /runner/claim (lane)                     204 -> sleep 5 s (backoff to 30 s)
  map claim.project -> ORCA project (skip + fail job "project not mapped" if absent)
  workspace.create({projectId, name: "cb-<task8>", agent: <executor>, prompt: build_prompt(claim)})   # same untrusted wrapping as the runner
       -> workspace.create.after gives branch; remember {job, workspaceId, terminalId, branch}
  loop every heartbeat_interval:
       POST /runner/jobs/{id}/heartbeat -> cancel_requested?  -> Section 4.6
       agents.list / agent.status.changed:  working -> progress("Agent working")
                                            blocked|waiting -> status bar "Needs attention" + notification, progress("Waiting for you")
                                            done -> completion (below)
```

**Completion (A1, default).** The agent holds no ClaudeBridge credential. When its state becomes `done`, the worker calls `complete` with
`summary = "Finished in ORCA workspace <name> on branch <branch>. Review the diff in ORCA."`, `branch` (from `workspace.create.after`), no
`commit_hash`, no `tests`, no `exit_code`, and `execution_metadata = { host_kind: "orca", agent, workspace_name }`. The task moves to
review. The reviewer panel shows a clear **"Unverified: finished interactively in ORCA, no runner evidence"** badge, and a **Review in
ORCA** button (`workspace.open`) for the host's owner.

**Completion (A2, opt-in per host, D3).** "Let hosted agents use ClaudeBridge tools" injects a short-lived lane token so the agent can call
MCP (`submit_task_result` with its own summary, memory search, chat). The state `done` without a submitted result still completes as A1.
This is the only mode in which an agent process holds a ClaudeBridge credential; it requires the server work in 4.9 (token bound to one
job and expiring when the job ends) before it ships.

**Failure and recovery.** Launch error, missing CLI, or the workspace vanishing (`workspace.removed`) -> `fail` with a plain reason. ORCA
quitting or the machine sleeping stops heartbeats; after 120 s the server re-queues the job (existing recovery), and on the next start the
worker finds no matching running agent and does **not** resume or re-claim a stale job id. It starts clean. A job the worker claimed but
could not start is failed immediately, never left claimed.

### 4.5 Evidence, PR and CI integrity (what is kept, what is intentionally absent)

* A-mode results carry **no** `pull_request` and **no** `ci_checks`, so a pull-request task cannot reach green through ORCA hosting: the
  existing gate reports "never-read" and only a human override with a reason can approve (already audited).
* The server marks the result `evidence_source = "orca-attended"` (new execution_metadata key; no schema change) and the UI shows the badge.
  Tasks assigned to an agent whose project has `github = true` and a branch-protection expectation should be routed to a headless host by
  project policy (server-side hint only, D4).
* Pushing and PR creation stay user actions in ORCA's own source-control UI. If the user has **not** run `gh auth login`, nothing changes for
  ClaudeBridge: it never held GitHub credentials. This is the one step that remains a terminal step (Section 8).
* The plugin never calls `/tasks/{id}/ci` and cannot: that route requires an agent credential, and the plugin has no GitHub access.
* `agent.tool.before` (Claude Code only) denies `git push`, `gh pr`, `gh api` and `--force` for lane workspaces, matching the headless denylist.
  For Codex and Antigravity this guard is advisory-only (ORCA ignores their hook result), and the card says so.

### 4.6 Cancellation

`cancel_requested` is read from the heartbeat. The worker then (1) `agent.tool.before` denies every tool call of that terminal with
"Cancelled in ClaudeBridge" (Claude Code; effective at the next tool call), (2) posts `fail` (`cancelled`), (3) notifies the user and offers
**Close the session**. Closing the terminal needs `terminal:send` (`terminal.close`); to avoid requesting command-typing authority for a
cosmetic action, v0.2.0 does **not** close terminals (D5). The user closes the tab.

### 4.7 Zero-terminal MCP and hooks for interactive use

Two different needs:

1. **Agents the user launches themselves in ORCA** should have ClaudeBridge tools and presence without `claude mcp add`.
2. **Hosted jobs** (A2 only) need the same for the lane agent.

`contributes.mcpServers` cannot carry a bearer token or a user-chosen origin (Section 2), so it cannot be a plain `url` entry. Options:

| Option | How | Verdict |
|---|---|---|
| M1. Static `url` | impossible: origin is user-chosen, no auth header | rejected |
| M2. `agent.launch.before` rewrites `command` (`--mcp-config <json>`) | token in the command line and terminal scrollback; per-CLI flags differ | rejected for tokens; allowed only for token-free config |
| M3. **Stdio shim**: plugin ships `mcp-bridge.mjs`; `contributes.mcpServers = [{name:"claudebridge", command:"node", args:[<shim>]}]`; the launch hook adds `CLAUDEBRIDGE_URL` and `CLAUDEBRIDGE_TOKEN` to `env` for opted-in launches only | the shim talks to one origin from env, exits idle without a token, so other launches see a dead server | **recommended, behind spike S1** |
| M4. Status quo: copy a CLI snippet | works today | stays under **Advanced** in `RegisterAgentView` for external shells |

Opt-in design for M3 (D6): the user ticks "Connect agents I launch in ORCA to ClaudeBridge" for a chosen ClaudeBridge agent identity (created
with the existing `agents/register`; the `cbat_` goes to `secrets`, never to panel state). The `agent.launch.before` hook injects env only when
the launch's `workspaceId` is one the user mapped, and denies nothing otherwise. `agent.prompt.before` may prepend a short, token-free "you are connected as <agent>; project <name>" context line (off by default; a user setting).
**Blocker S1:** the shim needs a stable path for `args`. If ORCA gives no plugin-root-relative resolution, M3 is dropped for v0.2.0 and
interactive MCP remains M4 (documented) while hosted jobs use A1 only.

### 4.8 Permissions and the approval prompt

| New capability | Used for | Required? |
|---|---|---|
| `workspace:create` | `workspace.create` for each hosted job | yes, for hosting |
| `agent:launch` | `workspace.create({agent})` and fallback `agent.launch` | yes, for hosting |
| `agent:read` | `agents.list`, `agent.status.changed` (needs `contributes.events`) | yes, for hosting |
| `contributes.hooks`: `agent.launch.before`, `agent.tool.before` (and `agent.prompt.before` optional) | env injection (M3/A2), Claude push denylist and cancel | needs `onError: "pass"` except the guard hook |
| `contributes.events`: `agent.status.changed`, `workspace.created`, `workspace.removed` | lifecycle | yes |
| `contributes.statusBarItems` | host state | yes |
| `contributes.mcpServers` | M3 shim | only if S1 passes |
| `workspace:read` | already granted (`project.list`) | existing |
| **Not requested:** `terminal:send`, `terminal:read`, `automation:*`, `history:read` | cancel-by-close, scrollback, schedules, history | rejected: widest authority, no essential feature |

Effect on `orca.dev/plugins` installs: the **single** `v0.2.0` prompt lists the new access (start agents, create worktrees, hooks on agent
launches and tool calls). Hosting stays **opt-in at runtime** (off until the user flips the toggle) but the approval is install-time, so the
README and the listing must say "includes optional agent hosting". Users who only want the panel can stay on `v0.1.x` (D7).

### 4.9 Token isolation

| Credential | Lives in | Visible to the agent? |
|---|---|---|
| User refresh token | `orca.secrets` (keyring) | never (existing) |
| User access token | worker memory | never |
| `cbht_` host token | `orca.secrets` key `host_token`; memory while hosting | never; never in env, prompt or storage |
| `cbat_` lane token (A1) | worker memory only, dropped at job end | **no** |
| `cbat_` lane token (A2 / M3) | injected as `env` for that launch only | **yes, by design**; scoped to one lane |
| Agent identity token (M3 interactive) | `orca.secrets`; injected as env for opted-in launches | yes, for that agent identity only |

Rules: tokens are never placed in a prompt, a command line, `terminal.sendText`, a URL, notifications, logs or panel state; the redaction
filter list in the worker is extended with `cbht_`, `cbat_`, `cbbind_`, `cbps_`. The panel frame still never receives any token.
**Server work for A2/M3 (Section 4.10):** a lane token minted for a hosted job must be revocable and expire with the job; today's minting is
long-lived per agent, which is acceptable for the headless runner (the agent never sees it) but not for an agent process.

### 4.10 Server work

* `hosts.kind` (`runner` | `orca`) and an optional `client_version`, additive migration `0020`; the dashboard labels ORCA hosts.
* `execution_metadata.evidence_source` surfaced in `TaskOut` presenters and the review UIs (badge). No new write path.
* A2 only: job-scoped, expiring lane tokens (`POST /runner/host/agents/{id}/token?job=<id>`), revoked on complete/fail/cancel.
* Optional policy `projects.require_verified_evidence` (D4): block `orca`-kind hosts from claiming for that project.
* Phase A pairing is unchanged and remains the way a **headless** runner joins.

### 4.11 Tests

Worker: fake `orca.host` with scripted `workspace.create`, `agents.list`, `agent.status.changed`; the full lifecycle, cancellation via hook
deny, 120-s recovery behaviour, revoked host token, no token in any log/storage/prompt assertion, claim concurrency cap, project-not-mapped
failure, and an assertion that the worker module still has no `child_process`, `eval` or dynamic `import`. Panel: toggle, mapping card,
badge. Backend: `kind` migration and drift test, presenter badge, authorization-matrix probes for any new route. End-to-end rehearsal in
real ORCA against the hosted server before release.

## 5. Implementation chunks

* **M1** (`v0.1.1`): Section 3.
* **Spec approval** (this document).
* **M2-0** Get-started checklist in the panel: Account -> Workspace -> (optional) Host this computer -> Create a project -> First task. Pure UI over existing state; no new capability.
* **M2-1** Spikes before any hosting code: S1 (`mcpServers` args path), S2 (`agent.launch.before` env reaches the agent), S3 (`workspace.create` with `agent` and `prompt`: timing, `setup`, branch naming), S4 (`agent.status.changed` payload and `done` reliability for Claude/Codex/Antigravity), S5 (approval prompt wording and size).
* **M2-2** Host registration, heartbeat, status bar, mapping card, secrets (no job execution yet; agents appear online).
* **M2-3** Job lifecycle A1 (claim, workspace.create, monitor, complete/fail, recovery) plus the evidence badge.
* **M2-4** Cancellation, push denylist hook, notifications.
* **M2-5** (conditional on S1/S2) interactive MCP shim and env injection; A2 plus the server-side job-scoped tokens.
* **M2-6** `v0.2.0` release: README and `SECURITY.md` updates, `orca plugin inspect` diff of grants, publish.

## 6. Security audit summary

* **Largest new risk:** an interactive agent runs under the user's own credentials and settings, so a hostile task description is a prompt
  injection at user privilege, gated only by the agent's own permission prompts. Mitigations: the same `<untrusted>` wrapping as the runner,
  a hook that denies launches containing `--dangerously-skip-permissions` for lane workspaces, Claude-only push denylist, `maxConcurrent = 1`,
  and a first-run explanation. The repository's own `.mcp.json`/hooks are **not** isolated in ORCA mode (the runner uses
  `--setting-sources user --strict-mcp-config`); this is the same trust the user already places in a repo they open in ORCA.
* **Residual:** Codex and Antigravity tool calls cannot be denied by hooks. A1 results are unverified by design.
* **Unchanged:** the panel frame has no network; the worker talks to one origin; viewers cannot host or write; server role checks remain the authority.

## 7. Disposition of the earlier spec

* **Phase A (browser pairing):** shipped and kept. Still the entry for headless runners; the ORCA host path does not need it (the user is already signed in).
* **Phase B (Inno Setup installer, tray):** **deferred indefinitely** for ORCA users: the status bar item replaces the tray, ORCA replaces the installer. Revisit only for non-ORCA Windows users who want a 24x7 service.
* **Phase C (dashboard-managed config and remote agent approval):** **kept, narrowed.** The server-side inventory and `host_new_agents` APIs are useful to both host kinds; the ORCA card implements the approval client-side. The hard boundary stays: the server never writes paths, commands or tool permissions to any host.
* **`docs/RUNNER_SETUP.md`:** keeps `setup` as the headless path.

## 8. What cannot be removed

* `gh auth login` (and `gh auth setup-git`) on a fresh machine, only for the headless runner's PR/CI path; ORCA-hosted work never needs it.
* Installing a coding-agent CLI (`claude`, `codex`, `agy`) and logging into it; ORCA's own agent setup covers the user flow, the plugin cannot.
* Operator-side secrets: server `JWT_SECRET`, `DASHBOARD_URL`, database; password reset by an operator (CLI) because no email service exists.
* The headless runner install itself (`pipx`) for users who want unattended hosting.

## 9. Decisions (approved 2026-12-22: every recommendation accepted)

| # | Decision | Recommendation |
|---|---|---|
| D1 | Hosted default in the sign-in card | One-click "Use the official hosted server" preset; field blank until clicked; Local stays available |
| D2 | Execution path | A (ORCA-native attended) default; C unchanged; B not built |
| D3 | Does a hosted agent get a ClaudeBridge credential | A1: no. A2 is an opt-in follow-up gated on job-scoped, expiring lane tokens |
| D4 | Verified-evidence policy | Add a per-project option to forbid ORCA-kind hosts; default off; badge always on |
| D5 | Cancellation closes the terminal | No in v0.2.0 (avoids `terminal:send`); soft-cancel by hook deny, user closes the tab |
| D6 | Interactive MCP | Pursue the stdio shim only if spike S1 passes; otherwise document M4 and defer |
| D7 | Versioning | M1 ships as `v0.1.1` (same grants); hosting as `v0.2.0` with the new grants; announce it in the README |
| D8 | Defer Phase B; keep and narrow Phase C | Yes |
| D9 | Default concurrency per host | 1 (attended) |
| D10 | Mapping | Manual per-project choice from `project.list`; no auto-match |
| D11 | Capabilities | Request `workspace:create`, `agent:launch`, `agent:read`; do **not** request `terminal:send`, `terminal:read`, `automation:*` |
| D12 | Evidence wording | "Unverified: finished interactively in ORCA, no runner evidence" |
