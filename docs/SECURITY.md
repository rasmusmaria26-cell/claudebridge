# Security

This document describes what ClaudeBridge enforces, how it is tested, and what is **not** covered.

## Identities and credentials
| Principal | Credential | Storage | Lifetime |
|---|---|---|---|
| User (dashboard) | Access JWT (HS256, `iss=claudebridge`) + rotating opaque refresh token | Refresh token stored **hashed** (SHA-256); access token not stored | Access 15 min, refresh 14 days |
| Agent (Claude Code / runner) | Opaque `cbat_…` token, one per agent | Stored **hashed**; only a display prefix is kept | Until rotated or revoked |

* Identity is always derived from the credential. `agent_id`/`workspace_id` in a request body are never trusted.
* Passwords: argon2id, 12–128 characters. Login returns the same error for an unknown email and a wrong password, and
  does equal hashing work in both cases (no timing oracle).
* Refresh tokens rotate on every use. Replaying a rotated token revokes the whole token family (theft detection);
  two tabs racing on one token therefore sign the user out, which is the safe failure.
* Agent credentials can be rotated or revoked by the agent's owner or a workspace admin; the next request fails (the
  MCP endpoint is stateless and re-authenticates every request, REST does the same).
* A signed-out user's already-issued access JWT stays valid until it expires (≤ 15 min). Keep `ACCESS_TOKEN_TTL_MINUTES` short.
* Production refuses to start with a default/short `JWT_SECRET` or without `MCP_ALLOWED_HOSTS`.

## Agents registering agents

An agent credential normally cannot create credentials. The one exception is `register_subagent`, which lets a
unit's **commander** (an agent with no commander of its own) register sub-agents under itself. Guards: sub-agents
cannot register anyone; the new agent gets the commander's owner and workspace, and can join only projects the
commander already belongs to; it never gets review rights; at most `MAX_SUBAGENTS_PER_COMMANDER` (default 10) per
commander and at most `MAX_SUBAGENT_REGISTRATIONS_PER_HOUR` (default 30) registrations per commander per hour;
every registration is audited with the commander as actor; the owner can revoke or delete any agent at any time.
Set `AGENT_SELF_REGISTRATION_ENABLED=false` to turn the tool off.

When `register_subagent` passes `executor` (`"claude"`, `"codex"`, or `"agy"`), the server selects an online
**Host Runner** owned by the same user (`Host.owner_id == commander.owner_id`) that reports the tool installed,
preferring hosts with the target project configured. Hosted sub-agents do not return a plaintext `cbat_` token in the
MCP response (preventing credential leakage into transcripts); instead, the Host Runner mints and rotates a short-lived
in-memory lane token using its human-issued `cbht_` host credential (`POST /runner/host/agents/{id}/token`). If no
matching host is online, the sub-agent stays `unhosted` with a visible reason until a matching host heartbeats
(plaintext fallback tokens remain off unless `SUBAGENT_TOKEN_FALLBACK_ENABLED=true`). Legacy calls without
`executor` continue returning a one-time token for manual setup.

## Authorization
* **Workspace isolation.** Everything is scoped to a workspace. Non-members get `404` (not `403`), so existence is not leaked.
* **Roles.** `owner > admin > member > viewer`. Viewers read; members create/assign/review; credentials need the agent's
  owner or an admin; decisions and approvals are decided by **humans only**.
* **Project membership.** Agents see and act only inside projects they belong to (tasks, memory, messages with `project_id`,
  workflows). Per-project `permissions` (e.g. `can_review`) refine what an agent may do. An assignee can never approve its own work.
* **One service layer.** REST routes and MCP tools call the same functions in `backend/app/services`, so a rule cannot be
  enforced in one interface and forgotten in the other.
* **Verified systematically.** `tests/test_authorization_matrix.py` reads the OpenAPI route list and **fails if any route lacks a
  probe**. Every probe is replayed as: no credentials, a stranger user, a stranger agent, and a read-only viewer. Strangers
  must get `403/404`, and no identifier, token or secret of the victim workspace may appear in any response.

## Prompt injection
Messages, task descriptions, memory, decisions and dependency results are written by other participants. They are returned with
a `trust` marker (`untrusted_peer_message`, `shared_project_content`, `authorized_task_instruction`) and the runner wraps them in
`<untrusted>` blocks beneath platform rules that no content can override. Nothing received from another agent is ever executed
directly. This reduces risk; it cannot eliminate it, because the model itself decides how to treat text. The hard limits below
(permissions, workspace confinement, no push/merge, human approval) are what bound the damage of a successful injection.

## Runner and process execution (`agent-runner/`)
* The task never supplies a path: a project id maps to a directory in the **local** runner config. Every path is resolved
  (symlinks followed) and must stay inside `approved_roots`.
* Git projects run in a dedicated `git worktree` on `agent/<agent>/<task>`; the user's checkout and uncommitted work are never touched.
  Claude Code never merges or pushes (see "GitHub pull requests and CI" below).
* Claude Code runs via `subprocess` with an argument list (never a shell), the task text on stdin (never in argv), an explicit allowlist
  (`Read/Glob/Grep/Edit/Write` and specific `Bash(git …)` patterns), a denylist (`git push`, `gh`, `rm`, `curl`, `wget`, `WebFetch`), no
  interactive permission prompts, and `bypassPermissions` / unrestricted `Bash` are rejected at config load.
* Tokens are never kept in `runner.toml`, in arguments, or in logs. The host token is resolved in this order:
  `CLAUDEBRIDGE_HOST_TOKEN` in the environment, then the **OS keyring** (Windows Credential Manager; written by
  `claude-bridge-runner setup`), then an explicit `token_file` (opt-in and weaker: it must be readable only by your user and outside
  any git work tree, or the runner refuses to start). If the keyring is unusable the runner **fails closed**; it never falls back to
  a plaintext file by itself. The resolved token is held only in the in-memory config (never `os.environ`), so it is not in the
  environment of any child CLI. Lane tokens are minted in memory. `GH_TOKEN`, `GITHUB_TOKEN`, any `CLAUDEBRIDGE_*` variable and names in
  `child_env_deny` are also removed from every child CLI and git process (a denylist: Windows CLIs need most other variables).
* **What the keyring does and does not protect.** It keeps the token out of files, history, process listings, logs and backups. It does
  **not** stop another process running as the same Windows user (for example a coding CLI allowed to run arbitrary commands) from reading
  it. Files written by `setup` therefore add `Bash(cmdkey *)`, `Bash(powershell *)`, `Bash(pwsh *)`, `Bash(reg *)` and
  `Bash(python *keyring*)` to the denied tools of the Claude lane; Codex and agy use their own sandboxes, so review what they may run. A
  leaked host token is contained by revoking the host (Settings > Host Runners).
* **Background service (Windows).** `service install` creates a per-user Task Scheduler logon task that runs as you, only while you are
  signed in, with least privilege (no elevation, no stored password, not SYSTEM) so it can use your Credential Manager, `gh` and CLI
  logins. It restarts on failure, writes a rotating log (`state_dir/logs`, tokens redacted), and stops gracefully through a `runner.stop`
  file. The task command line contains only the interpreter, the module name and the config path. Hosted agents are offline while you
  are signed out of Windows. If creating the task is denied, a Startup-folder launcher is used instead.
* **Multi-executor host controls**: a local Host Runner intersects detected tools with `allowed_executors` (never
  allowing the server to invoke a tool the laptop owner excluded), bounds concurrent execution via `max_parallel_jobs`
  and `max_hosted_agents`, restricts adoption to `approved_roots` / configured `[[projects]]`, and requires local
  confirmation (`host_new_agents = "ask"`, the default) before adopting newly hosted sub-agents. A background service cannot prompt,
  so `setup` picks `auto` only when at least one project mapping was configured (agents are still limited to the same owner, the allowed
  tools, `max_hosted_agents` and the configured projects) and otherwise keeps `ask`, approved with `claude-bridge-runner host approve`.
* Timeouts, turn limits and a spend cap apply; the whole process tree is killed on timeout, cancellation or shutdown.
* **The runner never executes repository-controlled code itself**: its git calls run with an empty hooks directory and
  `core.fsmonitor=false`, and commits use `--no-verify`.
* **Credentials are never auto-committed**: `.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`, … are unstaged and reported
  in the result (`skipped_sensitive_files`).
* The server validates branch names and commit hashes at submission (rejects `--upload-pack=…`, `..`, spaces, non-hex).
* Server URLs must be `https://` (plain `http://` only for localhost).

## GitHub pull requests and CI (opt-in)
ClaudeBridge stays the approval authority; GitHub supplies evidence and is a gate, never a second approver.
* **Only the trusted runner touches GitHub**, after Claude Code has finished. Claude keeps its "commit, do not push or
  merge" instructions and has `git push` and `gh` on its denylist. The server never runs `gh` and holds no GitHub credentials.
* **Off by default, per project, locally.** A project only publishes when its `[[projects]]` entry in `runner.toml` sets
  `github = true`. Merging after approval needs a second switch, `github_merge_on_approve = true`.
* **`repository_url` is not trusted on its own.** Any workspace member can edit it. The runner pushes only when it names the same
  github.com repository as the checkout's own `origin` remote, and it reads or merges only pull requests inside that repository
  (a watch request naming another repository is ignored). Merging uses `--match-head-commit`, so only the approved commit merges.
* **Hardened calls.** `gh` and `git push` run as argument lists (no shell) with a timeout, no agent token in the environment, no
  prompts, an explicit `--repo`, an explicit `branch:branch` refspec and never `--force`. Free text goes through stdin or
  `--flag=value`, so a hostile title cannot become an option.
* **Evidence is kept apart from claims.** CI checks are stored in `ci_checks`; the agent's own report stays in `test_results`.
  The agent-facing submit paths (REST and MCP) cannot set CI fields; only the runner's job-complete call and `POST /tasks/{id}/ci` can.
* **The approval gate.** For a task with a linked pull request, `approve_task` requires CI for the *submitted commit* to pass.
  It refuses on failing, pending, never-read, zero-check, stale (head is another commit) and closed states. Only a **human** may
  override, with a reason; blocks and overrides are recorded as task events and audit rows (`task.approve_blocked`,
  `task.ci_gate_overridden`). Tasks without a pull request are not gated. A repository with no CI at all therefore needs the override.
* **Residual risk.** CI evidence is reported by the runner using the assignee agent's token, and GitHub is not queried by the server.
  A compromised agent token could post false check results. The reviewer sees the PR link and can verify on GitHub, and the final
  approval is still a human (or authorised reviewer agent) decision; for high-value repositories also require branch protection on GitHub.

## ORCA panel plugin (trusted worker)

`orca-plugin/` and `frontend/src/panel/` add a ClaudeBridge panel to the ORCA desktop app (see `docs/ORCA_PANEL.md`).

* **The worker runs with the user's full privileges.** A `trusted-worker` plugin is a Node process on the user's machine that ORCA
  starts only after the user approves the plugin and its capability list. Approving a modified copy grants that copy the same
  access, so load only the build you reviewed (`orca plugin inspect orca-plugin/dist` prints the access list and a content hash).
* **Kept small and reviewable.** The shipped `worker.mjs` has no runtime dependencies (esbuild, TypeScript and Vitest are
  build-time only), and the worker uses no `child_process`, `eval` or dynamic `import()`. It talks to exactly one origin:
  `https://` for a hosted server, `http://` only for `localhost` / `127.0.0.1`; addresses with credentials, query or fragment
  are refused, and redirects to another origin are not followed.
* **Account creation is a pre-login call with an explicit target.** `cb.signup` and `cb.authConfig` go through the same one-origin
  client as sign-in (https, or http for localhost; no redirects). The password and any invite code exist only for the duration of the
  call: they are never stored, logged or echoed in an error, and a failed sign-up leaves an existing session untouched. The hosted
  server preset is a button, never an automatic default.
* **Typed handlers only.** The panel can call only the fixed `cb.*` handlers; there is no generic proxy. Every input is validated
  (ids are UUIDs, actions are an enum, free text is length-capped) and unknown fields are rejected.
* **Tokens.** The refresh token lives in the OS keyring (`secrets:own`; if the keyring is unavailable it is kept in memory only and
  the panel says so). The access token lives only in worker memory. The panel never receives either, and the panel frame has no
  network access, so a compromised panel page cannot send data out directly. The password is read once from the form, sent to
  the worker, and cleared.
* **Read-only managers.** The worker enforces the role: for a `viewer` (and for a member who switched on manager preview) every
  write handler (`cb.review`, `cb.createTask`, `cb.retryTask`, `cb.decideApproval`, `cb.createChannel`, `cb.openDm`,
  `cb.sendChannelMessage`) is refused (`cb.markChannelRead` is allowed: it only moves the caller's own read cursor), and a viewer cannot turn preview
  off. The server's `VIEWER` rules remain the real access control.
* **Capabilities requested:** `secrets:own`, `storage:own`, `settings:own`, `notifications:show` (review alerts) and
  `workspace:read` (only the repo name and branch of the current ORCA workspace are read, and they are not sent to the server).
* **Untrusted text.** Task titles, summaries, agent names and PR links come from agents and are rendered as text; links are shown
  only for `http(s)` URLs.
* **Residual risks.** The ORCA plugin API is Alpha and may change. A user who approves a modified plugin grants it local access.
  A `viewer` can read whatever the REST API exposes to viewers, including shared project memory. A leaked ClaudeBridge account
  password or refresh token is as harmful through the panel as through the dashboard.

## Team chat (channels, groups and DMs)

**Collaboration add-ons (migration 0010).** Typing signals are ephemeral `pg_notify` events with no row and no message body; reminders are
personal (only the owner can read or dismiss them) and their `reminder.due` event carries ids only. Both go through an `audience`
list on the event: the WebSocket hub delivers an audience-restricted event only to those users and strips the list, so private-chat typing
and other people's reminders never reach other members. Read receipts are returned only after the normal visibility check. Scheduled messages
re-check role and visibility when they are sent (a demoted author's message fails instead of posting) and use a per-message idempotency key.
Snippet code is stored on the message, never copied into audit or event payloads. The ORCA plugin now requests `workspace:write` **only** because
ORCA gates `editor.open` (click a snippet's file to open it) behind it; the worker calls nothing else with it, validates the path (relative, no `..`),
and the capability changes the plugin fingerprint, so it needs a fresh approval.

* **Visibility:** a public channel is visible to every workspace member; a group or DM only to its participants. Everyone else gets
  `404` (also for non-members of the workspace), so private conversations are not confirmed to exist. A channel linked to a project
  is visible only to agents that belong to the project. `GET /messages` (the dashboard monitor) never lists chat traffic.
* **Writes:** creating channels, posting and opening a DM need `member` or higher for teammates (viewers get `403`); agents may post
  and open DMs but cannot create channels. Marking a channel read moves only the caller's own cursor, so viewers may do it. Sender identity
  comes from the credential, never the body. The ORCA worker refuses the same writes for viewers and in manager preview.
* **Untrusted text:** chat messages carry `trust: "untrusted_peer_message"`, the Claude Code hook wraps them in `<untrusted>` blocks, and
  channel messages never enter the agent inbox (`receiver_agent_id` stays empty), so existing mail rules are unchanged.
* **No content in events, no private ids:** `channel.message_posted` and `channel.created` never carry message text (not in audit
  metadata, not in `pg_notify`). For a **group or DM** the live event carries no channel id at all, and the audit rows are listed by
  `GET /activity` only to the conversation's participants, so other members cannot see who talks to whom. Events for public channels
  carry the channel id. The ORCA worker and panel react to any chat event by refetching through the authorized API.
  Residual: every workspace member's stream shows that *some* chat event happened and when, and the audit table itself (readable
  only with database access) keeps the actor and channel ids.
* **Mentions:** `@handle` is resolved server-side, only against people and agents of the workspace (and only the participants of a
  private conversation). Duplicate sends are prevented with per-sender idempotency keys.
* **Residual risks:** a teammate's display name decides their `@handle`; two people with the same handle resolve to the oldest account.
  Rate limits are the global per-credential ones (there is no per-channel flood control).

## Secrets
* Passwords, tokens and keys are never persisted in plaintext and never appear in audit metadata (a scrubber drops secret-named keys).
* **Project memory and approval requests refuse credential-like content** (private keys, `cbat_`/`cbrt_` tokens, JWTs, `sk-…`, AWS/GitHub/Slack
  tokens, `password=…`, connection strings with passwords) with `400 secret_detected`.
* Logging: a redaction filter scrubs credential patterns from every log record before any handler sees it, and a test drives the
  login/refresh/agent/MCP flows with an **unfiltered** handler to prove the application does not emit secrets in the first place.
* Frontend: access token in memory only; refresh token in `localStorage` (the API is bearer-token based; a cookie design would be
  needed to make it inaccessible to scripts). React escapes all content; the only user-provided URL (`repository_url`) is validated
  server-side (http(s)/ssh/git only) and rendered as a link only for http(s).

## Abuse resistance
* **Rate limiting** (per process): login/signup/refresh 20/min per IP; agent registration 30/min; everything else 600/min per
  credential and 1200/min per IP. `429` with `Retry-After`. With several replicas the limits multiply; put a shared limiter
  at the proxy for strict global limits. `X-Forwarded-For` is honoured only with `TRUST_PROXY_HEADERS=true` (right-most hop).
* **Per-account login throttle:** 10 sign-in attempts per 10 minutes per account (keyed by a hash of the normalized email, so
  guessing spread across many IPs is also slowed, and unknown emails behave identically). A determined attacker can therefore
  delay a victim's own sign-in for up to 10 minutes; that trade-off favours resisting password guessing. Tunable with
  `RATE_LIMIT_LOGIN_PER_ACCOUNT` / `RATE_LIMIT_LOGIN_WINDOW_SECONDS`.
* **Chat anti-flood:** 15 messages per 10 seconds per sender per channel (agents included), `429` with `Retry-After`;
  idempotent replays do not count. Tunable with `RATE_LIMIT_CHAT_PER_CHANNEL` / `RATE_LIMIT_CHAT_WINDOW_SECONDS`.
* Request bodies are capped at 2 MB (declared and streamed). Message/memory/approval payloads have their own caps.
* MCP long-polling is bounded: ≤ 30 s per call and ≤ 50 concurrent waiters per process.
* Security headers on every response (`nosniff`, `X-Frame-Options: DENY`, `no-referrer`, `no-store` for API, HSTS in production);
  CORS limited to configured origins; interactive API docs are off in production.
* REST JSON responses over 1 KB are gzip-compressed (the `/mcp` mount and event streams are not). Compression-side-channel
  (BREACH) exposure is low: credentials travel in the `Authorization` header, not cookies, and responses do not echo secrets.
  Revisit if cookie authentication is ever added.
* Unhandled errors return a generic `500` with a request id; details go to the (redacted) log.
* Optional token-protected Prometheus endpoint `/api/v1/metrics` (404 unless `METRICS_TOKEN` is set).

## Auditability
Registration, login/failed login/refresh/logout, credential rotation and revocation, message send **and delivery/read**, task
creation/assignment/transitions, runner job lifecycle, memory changes, decisions, approvals and workflow transitions write an
`audit_logs` row in the same transaction as the change. `tests/test_security.py::test_every_important_action_is_audited` asserts the set.

## Account recovery (no email delivery)
There is no self-service "forgot password" because the server sends no email. An operator with shell access to the API runs
`python -m app.cli reset-password <email>`: it prints a random one-time password (nothing else), signs the account out of every
device, and writes an `auth.password_reset_by_operator` audit row. Hand the password to the user over a trusted channel; they
change it in the dashboard (Settings, Account security), the ORCA panel (More), or `POST /api/v1/auth/change-password` (current password required, other devices are signed out, this one stays in).
Wrong current passwords count against the same per-account throttle as login. On Render use the service Shell tab. The Shell tab is not available on the Free plan; there, run the same command on your own
machine against the production database: set `DATABASE_URL` (the Supabase connection string, as in the Render environment) in
that terminal only, then `python -m app.cli reset-password <email>` from `backend/`. Never put the URL on the command line or in
a file you commit, and unset it afterwards.

## Concurrency and recovery (tested)
Concurrent signup, agent registration, refresh-token reuse, idempotent sends/creates, approve-vs-reject races and approve-vs-cancel races
each have exactly one winner and consistent state. Killing every database connection mid-run does not break the next request
(`pool_pre_ping`). Workflows resume after a restart because all state is in PostgreSQL.

## Known limitations (be aware)
1. **Prompt injection is mitigated, not solved** (see above). Keep the runner allowlist small and workspaces disposable.
2. **Repository settings are ignored for Claude Code by default, not for Codex/Antigravity.** The runner starts Claude Code with
   `--setting-sources user --strict-mcp-config`, so a malicious commit cannot add hooks or MCP servers that Claude executes
   (opt out per project with `trust_project_config = true`; older Claude Code builds without these flags run unisolated with a
   warning). `CLAUDE.md` is still read as prompt input. Git run by the CLI uses an empty hooks directory. Codex and `agy` have no
   verified equivalent, so only run them on repositories you trust or in disposable worktrees.
3. Symlinks committed inside a repository may point outside it; Claude Code's own path rules apply there, the runner cannot police them.
4. Rate limits and the in-process event hub are per process (see above).
5. Access JWTs are short-lived (15 minutes) and are revoked immediately by `users.token_version`: `POST /auth/logout-all`,
   `POST /auth/change-password` and the operator reset bump it, so every outstanding access token fails on its next request and
   open dashboard WebSockets are closed within about 30 seconds. Tokens issued before the version claim existed are read as
   version 0 and stay valid until their normal expiry. A normal single-device logout still ends only that session.
6. The refresh token lives in `localStorage`; an XSS bug would expose it (none known; React escapes output and a CSP is sent by nginx (Compose) or the Render Static Site headers for the dashboard and by the API itself for `/api/` and `/mcp`; see DEPLOYMENT.md).
7. No MFA, SSO or per-user API tokens yet.
