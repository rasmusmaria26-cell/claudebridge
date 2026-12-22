# Zero-terminal Host Runner onboarding (Windows): design

Status: **approved 2026-12-22, all 12 recommendations in section 12 accepted.** Phase A is being implemented; Phases B and C follow in order.

Builds on [Host Runner setup and background service](2026-12-21-host-runner-setup-design.md) (Phase 1, shipped: `setup`, keyring token store, Task Scheduler service, `doctor`, `host approve`, stop sentinel, `status.json`). Nothing here changes the ORCA plugin beyond what `More -> Open in Web Dashboard` already does.

## 1. Goal and surface ownership

A non-technical Windows user goes from "I want my bot to run on my laptop" to a connected, auto-starting runner by clicking, with no terminal, no Python, no password typed into a console, and no TOML editing. Each surface keeps one job:

| Surface | Owns | Does not do |
|---|---|---|
| **Web Dashboard** (`Settings -> Host Runners`, new `/pair` page) | Download link, pairing approval, host list and health, project-to-folder mapping, toggles, approving or removing hosted agents | Choose which folders the machine exposes; spawn local processes |
| **Windows runner + tray** | Silent daemon, tray status and a few actions, the only place that picks `approved_roots` (native folder picker), local safety caps | Duplicate the dashboard in a local UI; hold a login password |
| **ORCA plugin** | Daily cockpit (tasks, review, chat, agents) | Setup or admin forms. `More -> Open in Web Dashboard` covers admin. |

## 2. What exists today (inspected 2026-12-22)

| Area | Fact that shapes the design |
|---|---|
| Alembic | Head is **0018** (`0018_host_active_name_unique`: partial unique index on active host names). Chain 0015 graph edges, 0016 user token version, 0017 avatar, 0018 host index. New work adds **0019** (Phase A) and **0020** (Phase C) and touches none of them. |
| `backend/app/api/hosts.py`, `host_service.py` | `POST /hosts/register` (user JWT) mints `cbht_` once; `DELETE /hosts/{id}` revokes (owner or admin); `POST /runner/host/heartbeat` (host token) takes `installed_executors`, `configured_project_ids`, `runner_version` and **auto-adopts** matching unhosted agents of the same owner server-side. `list_hosted_agents` and `mint_hosted_agent_token` are scoped to `owner_id == host.owner_id`. There is no rotate endpoint and no way for a host to receive configuration. |
| Auth | Bearer only. Access JWT is in memory, refresh token in `localStorage` (`services/api.ts`). There are no auth cookies, so classic CSRF does not apply to the API; clickjacking and XSS are the browser-side risks. `nginx.conf` already sends `frame-ancestors 'none'`, a strict CSP and `form-action 'self'`. |
| Throttling | `services/throttle.py` wraps the in-process sliding-window `RateLimiter` (`Rule(name, limit, window)`); per process, so it is multiplied by replica count. Login has per-account and per-IP rules. |
| Audit, sweeper | `audit_service.record(...)` (caller commits). `services/sweeper.py` runs a periodic `sweep_once()`. |
| Dashboard origin | `Settings.resolved_dashboard_url` (`DASHBOARD_URL`, else the single https CORS origin) is already returned in `/auth/me` for ORCA. It is **not** reachable without a login, which a pairing runner does not have yet. |
| Frontend | `App.tsx` routes under `Protected`; an anonymous user is sent to `/login`, and **`LoginPage` has no return-to support** (always `Navigate to="/"`). Host Runners panel and a "Set up this computer" card live in `SettingsPage.tsx` (`HostRunners`). |
| Runner | Package is `claude-bridge-runner` (`setuptools`, console script, `httpx`, `keyring`). `config.RunnerConfig` is a **frozen dataclass**, loaded once; `[[projects]]` paths must sit under `approved_roots`; `host_new_agents` is `ask`/`auto`/`never`. Service action uses `sys.executable` (swapped to `pythonw.exe`). `status.json` is process-level only (pid, version, mode, `state`). No CI exists (`.github/` is absent). |

## 3. Threat model for the new surface

1. **Pairing phishing (the main new risk).** An attacker starts a pairing on *their* machine and sends the victim the link. If the victim clicks Approve, the attacker's runner receives a host token bound to the victim's account and would then host the victim's agents and receive their lane tokens. Mitigations are layered: loopback binding (Section 4.4), context shown on the approval page, a short expiry, and a deliberate confirmation step.
2. **Token exfiltration on the wire.** The `cbht_` must never be stored server-side before exchange, never be in a URL, and be returned exactly once.
3. **Poll or code guessing.** 256-bit device secret (never guessable); the human code is brute-forceable only inside the expiry window, so it is rate limited and useless without the victim's approval.
4. **Server compromise or malicious teammate reaching a user's disk.** The server must never be able to widen what a runner can touch (Phase C boundary, Section 6).
5. **Installer trust.** An unsigned or tampered installer is a remote-code-execution vector on the very machine we are asking to hold coding agents.

## 4. Phase A: browser device-code pairing

### 4.1 Flow

```
runner                                   server                                  browser (signed-in user)
  | start_loopback_listener(127.0.0.1:P)    |                                          |
  |-- POST /hosts/pair/start -------------->|                                          |
  |<-- device_secret, user_code, URL -------|                                          |
  | open browser -> {dashboard}/pair?code=ABCD-EFGH  ------------------------------->  |
  |                                         |<-- GET  /hosts/pair/lookup?code=  -------|  (user JWT)
  |                                         |--> context: name, OS, runner version, IP, age
  |                                         |<-- POST /hosts/pair/approve  ------------|  workspace, host name, replace?
  |                                         |--> {bind_token}                          |
  |                                         |      page navigates to http://127.0.0.1:P/approved#bind=<bind_token>
  |<-- GET /approved (browser; the fragment is NOT sent over HTTP) --------------------|
  |--> runner serves a tiny static page; its script reads location.hash, clears it with history.replaceState,
  |<-- POST /bind {bind, csrf} from that page (same origin, http://127.0.0.1:P) ---------|
  |-- POST /hosts/pair/token {secret, bind}->|  atomically consume, create host, mint cbht_
  |<-- 200 {host, token} -------------------|
  | store token in Windows Credential Manager (existing secrets_store)
```

### 4.2 API (all under `/api/v1`)

| Endpoint | Auth | Request | Response |
|---|---|---|---|
| `POST /hosts/pair/start` | none, per-IP throttle | `{client_name?: str<=64, os?: "windows"\|"macos"\|"linux", runner_version?: str<=32, loopback_port?: int 1024..65535, host_name?: str<=120}` | `201 {device_secret, user_code: "ABCD-EFGH", verification_uri, verification_uri_complete, expires_in: 600, interval: 3}` |
| `GET /hosts/pair/lookup?code=` | user JWT | `code` normalised (strip, upper, drop `-`) | `200 {user_code, status, client: {client_name, os, runner_version, requested_host_name, ip, created_at}, loopback_port: int\|null, hosts: [{id, workspace_id, name}]}` (`hosts` = the caller's own active hosts, for the Replace choice) or `404 pair_not_found` (also for expired, consumed, and unknown, so state is not an oracle) |
| `POST /hosts/pair/approve` | user JWT | `{user_code, workspace_id, host_name, replace_host_id?}` | `200 {status: "approved", bind_token?: str}` (`bind_token` only when the pairing registered a loopback port) |
| `POST /hosts/pair/deny` | user JWT | `{user_code}` | `200 {status: "denied"}` |
| `POST /hosts/pair/token` | `device_secret` in body | `{device_secret, bind?: str}` | `202 {status: "pending", interval}`, `200 {host: HostOut, token}`, `400 {code: "access_denied" \| "expired_token" \| "invalid_bind"}`, `409 {code: "name_taken"}`, `429 {code: "slow_down", retry_after}` |

`verification_uri` is built from `Settings.resolved_dashboard_url` (new fallback: the request's own origin when the SPA is same-host). If neither exists, `start` returns `503 dashboard_unconfigured` with a message naming `DASHBOARD_URL`. The runner opens the URI only if it passes the same check as the panel (`https`, or `http` on loopback; origin only; no credentials).

Approval requires `WorkspaceRole.MEMBER`, the same as `register_host`. `replace_host_id` must belong to the approving user in that workspace; it is revoked **inside the same transaction** before the new host is created, which also removes the 409 that `setup --rotate` hit before migration 0018.

### 4.3 Data model (migration `0019_host_pairings`)

```
host_pairings
  id                uuid pk
  device_secret_hash char(64) unique      -- sha256 of the 256-bit secret; plaintext never stored
  user_code_hash     char(64) index       -- sha256 of the normalised 8-char code (Crockford base32, no I/L/O/U/0/1)
  status             varchar(16)          -- pending | approved | denied | consumed   (expiry is derived from expires_at)
  client_info        jsonb                -- sanitised: control chars stripped, lengths capped, text only
  loopback_port      int null
  requested_host_name varchar(120) null
  start_ip           varchar(45) null     -- shown to the approver, purged on consume or expiry
  expires_at         timestamptz          -- created_at + 10 min
  last_polled_at     timestamptz null     -- DB-backed `slow_down`, correct across replicas
  approved_by_user_id uuid fk users null
  workspace_id        uuid fk workspaces null
  host_name           varchar(120) null
  replace_host_id     uuid fk hosts null
  bind_hash           char(64) null       -- sha256 of bind_token
  host_id             uuid fk hosts null  -- set at consumption
  created_at, approved_at, consumed_at
indexes: (status, expires_at) for the sweeper
```

Downgrade drops the table. The **`cbht_` is minted at exchange time and persisted only as the existing `hosts.token_hash`**, so no plaintext host token ever rests in `host_pairings`. Rows are deleted by the sweeper one day after expiry or consumption (audit rows remain).

### 4.4 Security rules (each gets a test)

* **Single-use, atomic consumption.** One statement does the transition and the host creation in one transaction: `UPDATE host_pairings SET status='consumed', consumed_at=now() WHERE id=:id AND status='approved' AND expires_at>now() [AND bind_hash=:h] RETURNING ...`; zero rows means no token. Two concurrent exchanges produce exactly one host.
* **Loopback binding (default).** If `start` carried `loopback_port`, the grant is released only with a `bind` value that the *approver's browser* delivers to `http://127.0.0.1:P/approved#bind=...`. The value travels in the URL **fragment**, so it is not logged and not sent in any HTTP request; the runner's local page (Section 4.6) reads it with script and POSTs it back to the same local origin. An attacker's runner listens on the attacker's machine, so the victim's browser cannot deliver `bind` to it, and a phished approval is worthless. The redirect URL is built **client-side** from an integer port validated to 1024..65535 and a fixed path; the server never supplies a URL.
* **Typed fallback (no loopback, for example headless or remote desktop).** The page shows the code and requires the user to type it, and the page says to approve only a code shown on their own screen.
* **Context on the approval page.** Requested name, OS, runner version, the IP the request came from, and how long ago it started, all rendered as text (React escapes it); nothing from `client_info` is ever used as HTML, a URL or a style.
* **Expiry** 10 minutes, fixed server-side. Denied, expired and consumed codes answer identically to unknown ones on `lookup`.
* **Rate limits** (new `Rule`s through `throttle.py`): `start` per IP 10 per 10 min and a global cap on pending rows; `lookup` and `approve` per user 20 per 10 min and per code 10 failed lookups per 10 min; `token` enforces `interval` per `device_secret_hash` through `last_polled_at` and returns `slow_down`, and caps total polls per pairing. Because the in-process limiter is per replica, the DB-backed fields above are the ones that carry the security guarantee.
* **Audit.** `host.pair_approved` and `host.pair_denied` (actor user, workspace), `host.registered` with `meta.via = "pairing"` and `meta.replaced_host_id`. Anonymous `start` is not audited (no workspace; it would be spammable) but is counted in metrics.
* **Browser safety.** `/pair` lives under `Protected`, so it has the existing CSP, `frame-ancestors 'none'`, and Bearer-only API (no cookie CSRF). Approve and Deny are explicit buttons, never a GET and never auto-submitted from the URL.

### 4.5 Frontend

* New route `/pair` (inside `Protected`) with states: needs-sign-in, looking up, **review** (context table, workspace select, host name input, "Replace existing host `my-laptop`" radio if a same-name host exists), approving, approved ("Return to the runner window"), denied, expired, not-found.
* **`LoginPage` return-to** (`?next=/pair?...` restricted to same-origin relative paths) is a prerequisite and also benefits `/invite`.
* `SettingsPage -> Host Runners` gets "Add a computer" (download, then "enter a code" fallback that opens `/pair`), and the existing manual-token registration moves under "Advanced".

### 4.6 Runner

* New `pairing.py`: `start`, a loopback HTTP handler, the polling loop (`interval` plus backoff on `slow_down`, 10-minute overall timeout, Ctrl+C and tray Cancel).
* **Loopback handler** (stdlib `http.server`, bound to `127.0.0.1` only, random port, lives until one successful bind or the timeout):
  * `GET /approved` serves a small static HTML page (no external assets) with `Content-Security-Policy: default-src 'none'; script-src 'nonce-<n>'; connect-src 'self'`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`. Its script reads `location.hash`, immediately removes it with `history.replaceState`, and `fetch`es `POST /bind` with JSON `{bind, csrf}` where `csrf` is a per-start random value embedded in the page. It then shows "Paired. You can close this tab." (or a clear error).
  * `POST /bind` accepts only `Content-Type: application/json`, a `Host` header equal to `127.0.0.1:<port>` (defeats DNS rebinding), a matching `csrf`, a body of at most 512 bytes, and **one** successful call; every other method, path, or a second call gets `404`/`409` with no detail. No CORS headers are ever sent, so no other origin can read the page or its `csrf`.
  * The handler never writes the bind value to disk or logs; it is held in memory and passed to the exchange call.
* `setup` default becomes: pairing, then the existing steps (tools, roots, projects, service). The old email/password flow stays as `setup --login` and `--paste-token` stays. `setup --rotate` with pairing means "approve with Replace selected"; the CLI passes `host_name` so the page preselects the same-name host.
* The token goes straight into the existing `secrets_store` (Windows Credential Manager). It is never printed, never put in an env var, never logged (the redaction filter already covers `cbht_`).
* Lost-response recovery: if the server consumed the grant but the response never arrived, the user simply pairs again with Replace; the orphan host shows `offline` and can be revoked.

### 4.7 Tests

* Backend (`tests/test_host_pairing.py`): happy path; double exchange (sequential and threaded) yields one host; wrong secret, expired, denied, consumed; `bind` required and wrong `bind` rejected; `slow_down`; each throttle; `replace_host_id` revokes in the same transaction and rejects someone else's host; non-member cannot approve; a viewer cannot approve; no plaintext secret, code or token in any column (assert only hashes); `lookup` uses 404 for every non-pending state; sanitiser strips control characters and over-long fields; audit rows; sweeper deletes old rows. `test_migrations.py`: 0019 upgrades, downgrades, and `compare_metadata` stays clean. **`test_authorization_matrix.py` needs a probe for each new route** (it enumerates routes).
* Runner (`tests/test_pairing.py`): `httpx.MockTransport` sequence pending, slow_down, approved; loopback server receives `bind` and rejects a second request and a wrong path; timeout and cancel; token lands in the fake keyring and nowhere else (`caplog`, `os.environ`, TOML).
* Frontend (`vitest`): every `/pair` state; redirect URL built only from an integer port in range; hostile `client_name` renders as text; Approve disabled until review; login return-to accepts relative paths only.

## 5. Phase B: standalone Windows installer and tray app

### 5.1 Packaging options

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| **PyInstaller `--onedir` + Inno Setup** | Mature; keeps `httpx`, `keyring` (Windows backend), `pystray` working; onedir starts fast and triggers fewer antivirus heuristics than onefile; Inno gives per-user install with no admin, uninstall, shortcuts | Output is not bit-reproducible by default; larger download (~30-50 MB) | **Recommended** |
| PyInstaller `--onefile` | Single file | Unpacks to `%TEMP%` each start; slower; worse AV false-positive record | Rejected |
| Nuitka | Compiled, harder to reverse | Long builds, more toolchain, same signing needs | Later, if AV flags become a problem |
| Briefcase (WiX MSI) | Clean MSI and Python-app conventions | Heavier GUI-app assumptions; less control over two exes and a service action | Rejected |
| MSIX | Modern install, clean uninstall | **Requires signing to install at all**; sandbox virtualises file and registry access, which conflicts with a runner that must reach user repos, Credential Manager and `PATH` CLIs | Rejected |
| cx_Freeze MSI | Simple MSI | Smaller community, weaker hook support | Rejected |

**Recommended build.** One onedir produced from one spec, with two entry points: `ClaudeBridgeRunner.exe` (GUI subsystem, no console: daemon `run`, `tray`) and `claude-bridge-runner.exe` (console subsystem: `setup`, `doctor`, `service`, for people who like a terminal, so the CLI fallback keeps working). Inno Setup installs per-user to `%LOCALAPPDATA%\Programs\ClaudeBridge Runner` (`PrivilegesRequired=lowest`), adds a Start menu entry, an optional Run key for the tray, and on finish launches `ClaudeBridgeRunner.exe tray --first-run`. Upgrade stops the daemon through the stop sentinel first. Uninstall removes the scheduled task and Run key and **asks** whether to delete config and the keyring entry; it never touches `approved_roots` or worktrees.

Service integration change (small): when `sys.frozen`, `service_windows` builds the task action from the installed exe (`ClaudeBridgeRunner.exe run --config ...`) instead of `sys.executable`/`pythonw`. The XML builder, restart policy, Startup-folder fallback and stop sentinel are unchanged.

### 5.2 Reproducible build and release (new `.github/workflows/runner-release.yml`)

* `windows-latest`, Python pinned, dependencies installed from a **hash-pinned lockfile** (`pip-compile --generate-hashes`).
* Build onedir, run smoke tests on the artifact (`--version`, `doctor --json`, silent install `/VERYSILENT`, task creation, silent uninstall), then publish to a GitHub Release with `SHA256SUMS` and a **GitHub build-provenance attestation** (verifiable that the exe came from this workflow and commit).
* Honest note: PyInstaller output is not byte-for-byte reproducible (PE timestamps, ordering), so "reproducible" here means pinned inputs, a clean runner, and a verifiable provenance attestation, not identical hashes from two builds.

### 5.3 SmartScreen and code signing (stated plainly)

* **Unsigned:** Windows shows "Windows protected your PC / Unknown publisher"; the user must click **More info, then Run anyway**. Browsers may also warn on download. For a non-technical user this is the single biggest drop-off in the whole flow, and the "no scary warnings" goal is **not achievable without signing**.
* **Signed:** a valid signature removes the "Unknown publisher" label and is what reputation attaches to. Reputation still builds over downloads and time; whether an expensive EV certificate still skips that warm-up changed in recent years, so **verify current Microsoft behaviour and the provider's terms before buying**. Expect some warnings during the first weeks even when signed.
* Signing options to compare (pricing and eligibility change; confirm before deciding): **Azure Artifact (Trusted) Signing** (low monthly cost, needs verified organisation identity and region eligibility), a standard OV certificate on a cloud HSM, an EV certificate, or **SignPath Foundation** (free for qualifying open-source projects, requires the build to run in their approved pipeline).
* **Fallbacks, not substitutes:** a `winget` manifest (users run one command and the package is checked against a hash, but the same exe is still subject to SmartScreen), and a **zip** of the onedir plus a short "Unblock-File and run" note, which is honest but terminal-adjacent. Both are listed so a signing delay does not block internal pilots. Early pilots can use the unsigned exe **with the published SHA-256 and attestation** and a one-screen explanation of the SmartScreen prompt.

### 5.4 Tray app

One more mode of the same exe (`ClaudeBridgeRunner.exe tray`), a separate process from the daemon so a tray crash never stops hosting, and the daemon never depends on a UI.

* **Single instance:** its own `tray.lock` (same `SingleInstance` helper); the daemon keeps `runner.lock`.
* **State source:** reads `status.json` and `service status`. `status.json` gets an **additive v2**: `schema`, `state` in `{connected, working, attention, offline, paused}`, `last_heartbeat_ok_at`, `last_error` (a short code, never text from the server), `agents: [{name, executor, state}]`, `pending_agents`, `doctor: {ok, warn, fail}`. Older readers ignore the new keys.
* **Meaning:** Connected = last heartbeat OK within ~45 s and idle; Working = at least one lane is executing; Attention = token rejected (401), roots missing, doctor failure, or agents waiting for approval; Offline = daemon not running or server unreachable for more than 2 minutes; Paused = `runner.paused` marker present.
* **Menu:** status line and hosted agents (read-only submenu); **Pair / Re-pair** (starts Phase A); **Start / Pause** (Pause = stop sentinel plus a `runner.paused` marker so autostart does not undo it; Start clears it and runs the task); **Approved folders...** (see below); **Run doctor** (in-process, shows the result in a native message box with Copy); **Open logs**; **Check for updates** (compares `runner_version` with the latest release and opens the release page; no self-update in v1); **Quit tray**.
* **Folder picker is local-only.** It writes `approved_roots` into the managed top block of `runner.toml` and restarts the daemon after a confirm dialog that lists the resulting roots. Adding a root that contains the home directory root, a drive root, `C:\Windows`, `Program Files`, or the state directory is refused with an explanation. Nothing the server sends can reach this code path.
* **Toolkit options:** `pystray` (+ Pillow; LGPL-3.0, ships as separate files in onedir so dynamic linking holds, confirm with legal), a hand-written `ctypes`/`win32` tray (no dependency, more code to own), or a small .NET tray (best native feel, adds a second toolchain). **Recommended: `pystray`**, with all logic in a pure `build_menu(state) -> list[Item]` function so it is unit-testable without a display. Folder picker: `ctypes` `IFileOpenDialog` with `FOS_PICKFOLDERS` (no tkinter bundle weight); fallback `tkinter.filedialog`.

### 5.5 Backend for Phase B

No migration. Two small additions: `Settings.runner_download_url`, `runner_latest_version`, `runner_download_sha256` (env), exposed by an unauthenticated `GET /api/v1/hosts/runner-release` so the dashboard button always points at the current signed build and shows its SHA-256. `HostOut` gains nothing.

### 5.6 Tests

`build_menu` and the state machine as pure unit tests; folder-picker injected, tests for the refusal rules; `service_windows` golden XML with a frozen exe path; `status.json` v2 round trip and v1 reader compatibility; pause marker blocks autostart start; CI smoke (silent install, task exists, `doctor --json`, uninstall leaves no task or Run key and keeps `approved_roots`); a docs checklist for a clean Windows 11 VM with SmartScreen enabled, signed and unsigned.

## 6. Phase C: dashboard-managed config and remote agent approval

### 6.1 Principle and boundary (enforced, not advisory)

> **The server can only choose among options the host itself offered, and can only narrow, never widen, what the host owner configured locally.**

* **Filesystem.** The dashboard never sends a path. The runner offers *candidates*: git checkouts it found **inside its locally approved roots**, each as `{candidate_id, label}` where `candidate_id = sha256(local_salt + normalised_path)` and `label` is `<root name>\...\<folder>` (no username or drive details). A mapping request names a `candidate_id` from the host's **latest inventory**; the server validates that, and the runner **re-validates at apply time**: it recomputes candidates from its current `approved_roots` and ignores any id it does not recognise or whose path is no longer inside a root. Free-form paths, `..` and symlink escapes cannot be expressed in the protocol. `approved_roots` themselves are never part of the protocol (only a count, for display).
* **Who may change a host.** Only the **host owner**. A workspace admin may see that a host exists, its tools and health (as today) and may revoke it, but cannot read its candidates or edit its config.
* **Local wins.** Remote desired state lives in `state_dir/remote_config.json` (an overlay, never merged into `runner.toml`). `allowed_tools`, `denied_tools`, `extra_denied_tools`, `max_parallel_jobs`, `max_hosted_agents`, `permission_mode`, `child_env_deny`, executor commands, and every `approved_roots` entry are **not in the remote schema at all**. If `runner.toml` already maps a project id, the local `[[projects]]` entry is used and the remote one is reported as `shadowed`.

| Setting | Dashboard may | Condition |
|---|---|---|
| Map project to a candidate folder | add, change, remove | Candidate exists and is inside a local root. Decision 7: whether the first mapping of a folder needs a local confirm. |
| `github` PR sync | turn **off** any time; turn **on** | only if local `[remote] allow_github = true` (default `false`; set from the tray "Allow dashboard to enable PR sync", or `setup --allow-remote-github`) |
| `trust_project_config` | turn off | **never** turned on remotely, only locally: it lets a repository's own config run code |
| Approve or remove a pending hosted agent | yes | acts as the answer to `host_new_agents = ask`; ignored when local policy is `never`; `auto` already adopts |
| Pause or resume the host | pause only | resume stays local (tray) or a heartbeat-visible "resume requested" the owner accepts in the tray |

### 6.2 Data model (migration `0020_host_inventory_config`)

```
hosts add columns:
  inventory         jsonb null          -- last accepted inventory (schema 1)
  inventory_at      timestamptz null
  desired_config    jsonb not null default '{}'
  config_version    int  not null default 0
  applied_version   int  not null default 0
  config_errors     jsonb not null default '[]'
```

Downgrade drops them. `inventory` and `desired_config` are never serialised in `HostOut`; only the owner endpoints below return them.

### 6.3 API

| Endpoint | Auth | Body or response |
|---|---|---|
| `POST /runner/host/heartbeat` (existing, **additive**) | host token | adds optional `inventory`: `{schema: 1, os, tools: [{kind, version?}], candidates: [{candidate_id, project_id, label, matched_by: "origin"}], roots_count, doctor: {ok, warn, fail, items: [{id, level, summary<=120}]}, pending_agents: [{agent_id, name, executor}], local: {allow_github, host_new_agents}, applied_version, config_errors: [{kind, ref?}]}`. Capped sizes (100 candidates, 50 items). Old runners omit it. |
| `GET /runner/host/config` | host token | `{version, projects: [{project_id, candidate_id, github?}], approved_agent_ids, removed_agent_ids, paused?}` |
| `GET /hosts/{id}/detail` | user JWT, owner only | host plus `inventory`, `desired_config`, `config_errors`, staleness |
| `PUT /hosts/{id}/config` | user JWT, owner only | `{expected_version, projects, approved_agent_ids, removed_agent_ids}`. Server checks: every `candidate_id` is in `inventory.candidates`; every `project_id` is in the host's workspace; `github: true` only if `inventory.local.allow_github`; unknown ids are `422`. Returns the new `version`. `409` on version mismatch. |

Audit: `host.config_changed` with a diff of project ids and booleans (no paths or labels beyond ids), `host.agent_approved`, `host.agent_removed`.

### 6.4 Runner behaviour

A `RemoteConfig` applier in `HostRunner` (single writer): on each heartbeat, if `config_version > applied_version`, fetch, validate **locally**, atomically write `remote_config.json`, rebuild the in-memory project map with `dataclasses.replace` (the config is frozen), and report `applied_version` and `config_errors` on the next heartbeat. A project that is mid-task keeps its old mapping until the task ends. Candidate discovery (`candidates.py`) walks only inside approved roots to a bounded depth, reuses the existing `origin` matching, ignores symlinks that leave the root, and never reports a path outside a root. Revoked token, unreachable server or malformed payload leaves the last good overlay in place and records an error code.

### 6.5 Dashboard UI (`Settings -> Host Runners`)

Host list rows show status, tools, version and doctor summary. A host drawer (owner only) has: **Projects** (a row per workspace project with a candidate dropdown, "stale since 3 min" banner when inventory is old, "waiting for the computer to pick this up" while `applied_version < config_version`), **Options** (PR sync toggle, disabled with an explanation when the machine has not allowed it; `trust_project_config` shown read-only as "managed on the computer"), **Agents** (pending list with Approve and Remove), **Health** (doctor items, last error code).

### 6.6 Tests

Backend: candidates outside the inventory are rejected; a crafted `candidate_id`, path, `..`, or UNC string in any field is rejected; admin and teammate get `403` on detail and config; `github: true` rejected unless the host reported `allow_github`; `trust_project_config` not in the schema (extra fields forbidden); version conflict; inventory size caps; old heartbeat payloads still accepted; `HostOut` never leaks inventory; audit diffs contain no labels. Runner: a server response naming an unknown or out-of-root candidate is ignored and reported; local `[[projects]]` shadows remote; `denied_tools` and caps unaffected by any remote payload (property-style test over random payloads); `local allow_github=false` ignores `github: true`; overlay survives restart; a symlink escaping the root is never a candidate. Frontend: drawer states, optimistic version conflict, disabled toggles with reasons.

## 7. Migrations and compatibility

| Migration | Phase | Content | Rollback |
|---|---|---|---|
| 0019 `host_pairings` | A | new table and indexes | drop table |
| 0020 `host_inventory_config` | C | six `hosts` columns | drop columns |

Phase B adds no migration. Everything is additive: old runners keep heartbeating with the old payload, `POST /hosts/register` and `setup --login` keep working, and the manual `CLAUDEBRIDGE_HOST_TOKEN` flow is untouched. The runner version is sent already, so the server can show "update available".

## 8. Error and offline edge cases

* Pairing: browser closed before approval (runner times out at 10 min with a retry prompt); popup blocked (the runner also prints and the tray shows the URL and code); user is signed in to a different account than intended (the page shows the account and workspace, with Switch account); two pairings from one machine (the older is superseded when the same `device` restarts; the server caps pending rows per IP); server cold start (existing 50-second retry tolerance; polling treats timeouts as retryable); clock skew (all expiry decisions are server-side).
* Same-name host exists: shown as a Replace choice on the page; if it still collides at exchange (race), `409 name_taken` and the pairing stays approved so the user can pick a name.
* Dashboard URL not configured: `503 dashboard_unconfigured` with the setting name; the CLI prints the URL to open manually.
* Tray with no daemon or no pairing yet: states "Not set up" with a single Pair action; with a revoked token: Attention plus Re-pair.
* Phase C: host offline (changes are queued and shown as pending, never lost); host revoked while editing (`404`); folder deleted after mapping (runner reports `candidate_missing`, project stops accepting tasks with a clear reason, dashboard shows it); approved root removed in the tray (all mappings under it are dropped locally and reported); inventory stale (banner, edits allowed but flagged); two owners cannot edit one host (owner only).
* Signed out of Windows: unchanged, agents offline (already documented).

## 9. File-level change list

**Backend:** new `models/host_pairing.py`, `schemas/host_pairing.py`, `services/pairing_service.py`, route additions in `api/hosts.py`, throttle rules in `services/throttle.py`, sweeper hook, settings (`runner_*` release fields), migrations 0019 and 0020, `host_service.py` (inventory and config), `HostOut` unchanged. Docs: `API.md`, `DATABASE.md`, `SECURITY.md`, `RUNNER_SETUP.md`.

**Runner:** new `pairing.py`, `tray/` (`app.py`, `menu.py`, `state.py`, `folder_picker.py`), `candidates.py`, `remote_config.py`; changed `setup_cli.py` (pairing default, `--login`), `service_windows.py` (frozen action), `status_file.py` (v2), `__main__.py` (`tray`, `pair`), `host_runner.py` (applier, inventory), `config.py` (`[remote]` section, overlay merge); packaging: `packaging/runner.spec`, `packaging/installer.iss`, lockfile.

**Frontend:** `pages/PairPage.tsx`, `LoginPage` return-to, `App.tsx` route, `SettingsPage.tsx` (host list, drawer, "Add a computer"), `lib/runnerSetup.ts`, tests. **ORCA:** none.

**CI:** `.github/workflows/runner-release.yml` (does not exist today).

## 10. Rollout

1. **Phase A** (backend, page, CLI pairing) is shippable alone: it removes the password prompt and the `host approve`-style manual steps for anyone who has the CLI.
2. **Phase B** installer and tray, unsigned pilot first, signed before wide release.
3. **Phase C** after A and B are stable; the inventory half (read-only dashboard visibility) can ship before the write half.

## 11. Explicit non-goals

No auto-update in v1, no macOS or Linux tray, no Windows service running while signed out, no remote command execution, no change to ORCA beyond the existing link, no secret ever moving through the dashboard, and no server-set filesystem paths.

## 12. Decisions (approved 2026-12-22: every recommendation accepted)

1. **Pairing binding:** loopback-proof plus typed-code fallback **(recommended)**, or plain device-code (RFC 8628) with a typed code only. The loopback proof is what defeats link-phishing.
2. **Installer toolchain:** PyInstaller onedir + Inno Setup, per-user **(recommended)**; or Briefcase/WiX MSI.
3. **Code signing:** which path, and when. Recommended: unsigned internal pilot with SHA-256 + provenance attestation now, a trusted-signing option before any public link. This needs a budget and an organisation identity decision from you.
4. **Auto-update scope:** none in v1 with an "update available" nudge **(recommended)**; or a silent in-place updater (needs signed releases and a rollback story).
5. **Tray toolkit:** `pystray` + Pillow **(recommended)**, hand-rolled `ctypes`, or a .NET tray.
6. **Where the pairing code lives for the link:** prefilled `/pair?code=` **(recommended when loopback is present)**, or always require typing it.
7. **Dashboard-chosen mappings:** may a project be mapped to a candidate folder without a local confirm **(recommended: yes, because candidates are already inside roots the owner approved; escalations always need local action)**, or must the tray confirm the first mapping of each folder?
8. **Remote PR sync (`github`):** allowed remotely only after a local opt-in **(recommended)**, or never remotely (local `setup` only).
9. **Remote agent approval vs `host_new_agents = ask`:** treat a dashboard approval as the answer to `ask` **(recommended)**, or require the tray prompt as well.
10. **Folder labels in inventory:** `<root>\...\<folder>` only **(recommended, avoids sending usernames and full paths)**, or full paths visible to the host owner.
11. **Hosting the installer:** GitHub Releases only **(recommended)**, or also a first-party download URL and a `winget` manifest.
12. **Return-to on login:** build it generally (also fixes `/invite`) **(recommended)**, or special-case `/pair`.

**Resolution:** all twelve items above are approved as recommended (loopback-proof pairing with typed fallback; PyInstaller onedir + Inno Setup per-user; unsigned pilot with SHA-256 and provenance attestation then trusted signing before any public link; no auto-update in v1; `pystray`; prefilled code when loopback is present; dashboard mappings inside approved roots need no local confirm while escalations do; remote PR sync only after a local opt-in; a dashboard approval answers `host_new_agents = ask`; inventory labels as `<root>\...\<folder>`; GitHub Releases only; general login return-to).

### Phase A implementation notes (added at approval)

* Errors use the app's shape `{"error": {"code", "message"}}` through `AppError` subclasses: `access_denied`, `expired_token`, `invalid_bind`, `name_taken` (409), `slow_down` (429 with `Retry-After`), `pair_not_found` (404), `dashboard_unconfigured` (503). A still-pending exchange is **not** an error: `202 {"status": "pending", "interval": 3}`.
* `verification_uri` is `<dashboard origin>/pair`; `verification_uri_complete` adds `?code=ABCD-EFGH`.
* New routes need probes in `tests/test_authorization_matrix.py`: `pair/start` and `pair/token` are anonymous (`PUBLIC`); `lookup`, `approve`, `deny` are user routes.
* **As built (backend):**
  * `host_pairings` also has `poll_count` (capped at 400 polls, then `expired_token`).
  * While a loopback pairing is approved but the runner has not yet delivered `bind`, `token` answers `202 pending`; a *wrong* `bind` is `400 invalid_bind`. `slow_down` is enforced only while waiting, so the final exchange is never delayed.
  * Unknown, denied and consumed device secrets all answer `400 access_denied`; an expired or over-polled one answers `400 expired_token`.
  * Throttles: `start` 10/10 min per IP and 1000 pending rows; `lookup`/`approve`/`deny` 20/10 min per user and 10 unknown-code misses per user per 10 min (the miss counter is per user because an unknown code has no identity to key on).
  * The approver's workspace role is re-checked at exchange, so a demoted approver releases nothing.
  * `verification_uri` falls back to the single configured CORS origin when `DASHBOARD_URL` is unset and that origin is https or local http (local development); otherwise `503 dashboard_unconfigured`.
  * The sweeper purges `start_ip` on expiry and deletes rows a day after expiry.

