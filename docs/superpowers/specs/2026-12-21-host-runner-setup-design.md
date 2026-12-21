# Host Runner setup and background service: design

Status: **approved 2026-12-21.** Section 10 records the decisions.

## 1. Problem

Running a Host Runner today takes five manual steps: register a host in the dashboard and copy the one-time `cbht_` token; hand-write `runner.toml`; paste `$env:CLAUDEBRIDGE_HOST_TOKEN = "cbht_..."` into PowerShell; start `python -m claude_bridge_runner`; keep that terminal open. Closing the terminal or rebooting takes every hosted agent offline, and nothing says why (logs go to a console that no longer exists).

Goal: one command per computer, once, that survives reboots, with no weaker security than today. The security baseline is "the token only ever exists in the process environment" (`config.py`: *tokens are never read from a file*).

## 2. What exists today (inspected)

| Area | Fact that shapes the design |
|---|---|
| `config.py` | `build_config(raw, env)` reads `CLAUDEBRIDGE_HOST_TOKEN` / `CLAUDEBRIDGE_AGENT_TOKEN` from `env` only, and raises `ConfigError` if neither is set. `main.py` picks `HostRunner` when `config.host_token` is set. `[[projects]]` is read from `raw["projects"]` and each path must be under `approved_roots`. |
| `main.py` | `SingleInstance` holds `state_dir/runner.lock` (msvcrt/fcntl). Logging is `logging.basicConfig` to stderr, so there is no file log. Signals: `SIGINT` and `SIGTERM` only; on Windows `SIGTERM` cannot be delivered to another process, so a background runner could only be hard-killed. |
| `host_runner.py` | `host_new_agents = "ask"` (the default) calls `input()` and **skips every new agent when stdin is not a TTY**. A background service can therefore never adopt anything under `ask`. Adoptions are remembered in `state_dir/adopted_agents.json`. Lane tokens are minted in memory per lane and never written. |
| `register_cli.py` | Reuses the user's login (`getpass`, or `CLAUDEBRIDGE_PASSWORD`), picks the workspace, calls the API, saves the secret with `O_EXCL, 0o600`. Never prints a token unless asked. Does not register hosts yet. |
| `executor_probe.py` | Detects `claude`/`codex`/`agy` through `orca agent installed --json`, else `shutil.which` plus `--version`. Takes an injected `run` callable (easy to fake in tests). |
| `cli_executor.py` | Already resolves npm `.cmd` shims via `shutil.which`, since `CreateProcess` cannot find them by bare name. |
| `claude_executor.child_env` | Denies `CLAUDEBRIDGE_*`, `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, plus `child_env_deny`, and neutralises git hooks. This is the boundary that keeps the token from child CLIs. |
| Backend | `POST /hosts/register` (user token) returns the host and its `cbht_` once; `GET /hosts`; `DELETE /hosts/{id}` revokes (owner or admin). **There is no rotate endpoint.** A host only receives agents owned by the same user (`SECURITY.md`). |
| UIs | The dashboard `HostRunners` panel and the ORCA `HostRunnersView` show the token once and offer "Copy PowerShell env". The ORCA worker must stay free of `child_process` (`SECURITY.md`). |
| Packaging | `agent-runner/pyproject.toml` has only ruff and pytest config. There is **no installable package and no console script**. `requirements.txt` pins only `httpx`. |

## 3. Architecture

```
claude-bridge-runner setup        one-time: login, register host, keyring, runner.toml, optional service
claude-bridge-runner run          what the service launches (same loop as today; config + keyring resolved)
claude-bridge-runner service      install | uninstall | start | stop | status | logs
claude-bridge-runner host         token | forget | approve   (small maintenance helpers)
claude-bridge-runner doctor       read-only diagnosis (token present? server reachable? executors found? paths valid?)
```

New modules in `agent-runner/claude_bridge_runner/`:

- `secrets_store.py`: keyring get/set/delete plus the token-file fallback and the resolution order. No other module reads secrets.
- `setup_cli.py`: the flow in section 4. Reuses `register_cli._api` / `_pick` / `_check_server`.
- `service_windows.py` (Phase 1), `service_launchd.py`, `service_systemd.py` (Phase 2), behind one `ServiceBackend` protocol with an injected `run` callable.
- `runlog.py`: rotating file log plus a redaction filter.
- `status_file.py`: small `state_dir/status.json` the runner updates on every heartbeat (state, last heartbeat time, host id, version) so `service status` can answer without the network.

`__main__.py` already special-cases `register`; it becomes a small dispatcher over the sub-commands above, and the bare `python -m claude_bridge_runner --config ...` form keeps working unchanged.

**Token resolution (single function, in `load_config`, not in `build_config`):** `CLAUDEBRIDGE_HOST_TOKEN` env > OS keyring > explicit `token_file` (config key, opt-in). `build_config(raw, env)` stays pure, so all 47 existing runner tests remain valid. `load_config` looks in the keyring only when the environment has neither token, and passes the result in through the same `env` dict **copy** (never `os.environ`), so nothing leaks to child processes.

## 4. CLI UX flow: `setup`

```
> claude-bridge-runner setup --server https://claudebridge-backend-sg.onrender.com
ClaudeBridge email: you@example.com
Password: ********                      (getpass; never stored; used once to register)
Workspace: [1] Acme (only one: selected)
Host name [LUMAA-LAPTOP]:
Detected tools: claude (2.x), codex (0.17x), agy (not found)
Allow which tools on this computer? [claude,codex]:
Approved root (tasks may only run under it) [C:\Users\lumaa\orca\projects]:
Projects found on the server that match a local git checkout under that root:
  InspectFirst  -> C:\Users\lumaa\orca\projects\InspectFirst  (origin matches repository_url)   [Y/n]
New hosted agents: [a]uto-adopt (owner-bound, within the limits above) / [k]eep asking via `host approve`:
Registered host "LUMAA-LAPTOP". Token saved to Windows Credential Manager.
Wrote C:\Users\lumaa\.claudebridge-runner\runner.toml
Start automatically when you sign in to Windows? [Y/n]  -> Task "ClaudeBridge Runner" installed and started.
Run `claude-bridge-runner doctor` any time to check this setup.
```

Non-interactive form for scripts and the UI's copy button: every prompt has a flag (`--email`, `--workspace`, `--host-name`, `--tools`, `--root`, `--project name=path`, `--new-agents auto|ask|never`, `--service/--no-service`, `--yes`). The password is taken from `getpass`, or from `CLAUDEBRIDGE_PASSWORD` for CI, exactly as `register_cli` does. **No flag accepts a token or password.**

Alternative entry, for a host already created in the UI: `setup --paste-token` reads the `cbht_` with `getpass` (hidden, never an argument), validates it against `GET /runner/host/...` (or one heartbeat), and stores it. It then skips registration.

Behaviour details:

1. `_check_server` rules apply (`https://`, `http://` only for localhost).
2. After login the user's access token lives in memory only and is discarded after the register call. Password and user tokens are never written anywhere.
3. `POST /hosts/register` returns the `cbht_`; it goes straight into the keyring and is never printed. `--print-token` is deliberately not offered.
4. Executor detection reuses `probe_installed_executors` with a temporary config (all three allowed), then the user narrows the list. Absolute paths of the resolved binaries (including `.cmd` shims) are written into `[executors.*] command` / `claude_command` / `gh_command`, because a Task Scheduler launch does not have an interactive shell's `PATH` (section 6).
5. Project mapping: list `GET /projects`, and for each one with a `repository_url`, look for a git checkout under the root whose `origin` matches (the same trailing-`.git`-insensitive comparison the GitHub sync uses). Offer, never auto-add silently. Unmatched projects are listed with the manual `[[projects]]` snippet. GitHub delivery stays **off** (`github = false`); it is a separate, deliberate opt-in.
6. Defaults written to `runner.toml`: `permission_mode = "acceptEdits"`, the existing `DEFAULT_ALLOWED_TOOLS` / `DEFAULT_DENIED_TOOLS` (not copied into the file, so future tightening of the defaults applies automatically), `max_parallel_jobs = 1`, `max_hosted_agents = 6`, `worktrees_dir` inside the root, `state_dir = ~/.claudebridge-runner`. The file is written atomically and contains no secret.
7. **Re-running `setup`** is idempotent: it reads the existing file with `tomllib`, rewrites only the keys it owns (`server_url`, `host_name`, `allowed_executors`, `approved_roots`, `worktrees_dir`, `state_dir`, executor command paths), and **preserves** unknown keys, user-edited `[[projects]]` blocks (including `github`, `github_merge_on_approve`, `trust_project_config`, `extra_allowed_tools`), `child_env_deny`, and comments where practical (see open choice 7). It adds new projects only on request. It writes a `runner.toml.bak` first.
8. **Rotating the token:** `setup --rotate` (or `host token` => `setup --paste-token`) replaces only the keyring entry. Because the server has no rotate endpoint, rotate means: register a new host, store its token, then (with the user's confirmation, while the login is still in memory) revoke the old host with `DELETE /hosts/{id}`. See open choice 5.

## 5. Token storage and threat model

**Store.** Windows Credential Manager through the `keyring` library, service name `claudebridge-runner`, username `"<origin>|<host_name>"` (so two servers or two hosts on one machine never collide), value is the bare `cbht_` (Credential Manager's 2560-byte limit is not a concern). macOS Keychain and Linux Secret Service come with the same library in Phase 2.

**Precedence:** env var, then keyring, then `token_file` if set in `runner.toml`. The env var stays first for CI and for people who prefer today's flow.

**Keyring unavailable (headless Linux, locked-down VM, broken backend):** `setup` and `run` **fail closed** with a message that names the cause. There is no silent fallback to a plaintext file. The explicit escape hatch is `token_file = "<path>"` in `runner.toml` (or `setup --token-file <path>`), which:
- refuses a file that is world- or group-readable on POSIX (mode `0600` required, mirroring `register_cli.save_token`);
- on Windows, setup creates it with an ACL granting only the current user (`icacls /inheritance:r /grant:r %USERNAME%:F`), and `run` verifies no other principal has access, failing otherwise;
- is never inside a git work tree under `approved_roots` or `worktrees_dir` (checked at load);
- is documented in `SECURITY.md` as the weaker option.

**What this protects, and what it does not (stated honestly in `SECURITY.md`):**
- Protects against: the token in a committed file, in shell history, in `Get-Process` / Task Manager command lines, in logs, in a pasted terminal transcript, in a backup of the repo or `state_dir`.
- Does **not** protect against another process running as the same Windows user. Credential Manager entries are readable by the owner's processes (DPAPI), so a malicious program or a coding CLI that is allowed to run arbitrary commands can read it. The existing mitigations stay load-bearing: `child_env` deny list, no `Bash(*)`, denied `curl`/`wget`/`gh`, `executor_allow` narrowing, and git hooks neutralised. **Setup adds `cmdkey`, `powershell`, `reg` and `keyring` to the default denied commands for the Claude lane** and prints a one-line warning for Codex and agy, whose sandboxes are their own. This residual risk is the same as today, where the token sits in a shell's environment readable by child processes of the same user.
- A host token is scoped to hosting: it can heartbeat, list the owner's hosted agents, and mint **lane** tokens. Compromise is contained by revoking the host (`DELETE /hosts/{id}`, dashboard "Revoke").

**Never in env or args.** The runner never calls `os.environ[...] = token`. The resolved token exists only in `RunnerConfig.host_token` (already `field(repr=False)`), so `child_env()` has nothing to strip and its scrubbing is unchanged and still tested. The scheduled task's command line contains only the interpreter path, `-m claude_bridge_runner run`, and `--config <path>`.

**Logs.** `runlog.py` adds a redaction filter (regex for `cb[a-z]t_[A-Za-z0-9_-]+` and `Bearer ...`) to the root handler as a belt-and-braces measure; existing code already avoids logging tokens.

**Multi-server / account switching.** One `runner.toml` serves one server and one host registration. A second server is a second **profile**: `--profile staging` uses `~/.claudebridge-runner/profiles/staging/{runner.toml,state}` and its own task name (`ClaudeBridge Runner (staging)`) and keyring key. Default profile is `default`. (Open choice 4.)

**Uninstall cleanup.** `service uninstall` removes the scheduled task only (config, logs and token stay, so reinstalling is one command). `host forget` deletes the keyring entry. `service uninstall --purge` does both and removes the log and spool files but never touches `approved_roots` or `worktrees_dir`, and it reminds the user that the host still exists server-side, offering to revoke it when a login is available.

## 6. Windows background execution

**Mechanism.** A per-user **Task Scheduler** task "ClaudeBridge Runner", created from an XML definition fed to `schtasks /Create /XML <file> /TN ...` (an XML file lets us set restart and battery options that plain `schtasks /SC ONLOGON` cannot):

- Trigger: `LogonTrigger` for the current user. Principal: that user, `LogonType=InteractiveToken`, `RunLevel=LeastPrivilege`.
- Action: `<venv>\Scripts\pythonw.exe -m claude_bridge_runner run --config "<state_dir>\runner.toml"`, working directory `state_dir`.
- Settings: `RestartOnFailure` (every 1 minute, up to 999 times), `MultipleInstancesPolicy=IgnoreNew`, `ExecutionTimeLimit=PT0S` (no 72-hour kill), `DisallowStartIfOnBatteries=false`, `StopIfGoingOnBatteries=false`, `StartWhenAvailable=true`.
- It deliberately runs **as the interactive user, only while signed in**. A real Windows Service or "run whether the user is logged on or not" would require storing the Windows password or running as SYSTEM, and neither can read the user's Credential Manager, `gh` login, or Claude/Codex logins. The cost is that hosted agents are offline while the user is signed out; that is a stated limitation, not a bug.
- Tasks are created for the current user only: no UAC prompt, no admin. **To verify on the target laptop:** some Windows editions require elevation to create a logon-trigger task even for one's own user. If `schtasks /Create` returns "Access is denied", `service install` falls back to a **Startup-folder launcher** (`shell:startup`, a `.cmd` that runs `start "" /B pythonw ...` hidden), which needs no privilege and gives up only the automatic restart. `status` reports which method is active. (Open choice 3.)

**Pitfalls and how the design handles them**

1. **`pythonw.exe` has no console: `sys.stdout` / `sys.stderr` are `None`.** `logging.StreamHandler` and any direct `.write` would crash or vanish. `run` installs the rotating file handler **before** anything else and never installs a stream handler when `sys.stderr is None`; `main.py`'s `print(..., file=sys.stderr)` calls become `log.error` plus a stderr print only when a console exists. Uncaught exceptions are routed with `sys.excepthook` and `threading.excepthook` to the log, so failures are never silent. Logs: `state_dir/logs/runner.log`, `RotatingFileHandler` 5 files x 2 MB.
2. **Console window flashes from child processes.** A windowless parent makes every console child (`git`, `gh`, `claude`, `codex.cmd` via `cmd.exe`) allocate its own visible console. All `subprocess` calls in `claude_executor`, `cli_executor`, `workspace_manager`, `github_sync`, `executor_probe` get `creationflags |= CREATE_NO_WINDOW` on Windows (a single `win_flags()` helper). `claude_executor` / `cli_executor` already pass `CREATE_NEW_PROCESS_GROUP`, so they OR the two.
3. **Inherited handles / stdin.** Children are started with `stdin=DEVNULL` (probe and executors already do; setup audits the rest) so a handle-less parent does not break them.
4. **`PATH` differs between Task Scheduler and your shell.** A logon task gets the user's registry environment (user + system `PATH`), not changes made only in a shell profile, an ORCA terminal, nvm or a venv activation. Mitigation: `setup` and `service install` resolve **absolute** paths for `claude`, `codex`, `agy`, `gh`, `git` (including `.cmd` shims) and write them to `runner.toml`; `doctor` re-checks they still exist (npm global upgrades can move them) and `service install` is safe to re-run to refresh them. The runner logs the resolved executable path at startup so the log shows what it will really run.
5. **The Python it launches.** The task records `sys.executable` of the interpreter that ran `setup` (swapping `python.exe` for the sibling `pythonw.exe`). Moving or deleting that venv breaks autostart; `doctor` and `service status` check the file exists.
6. **Stopping cleanly.** `SIGTERM` is not delivered to a Windows process; `schtasks /End` is a hard kill, which would orphan a Claude child and leave a task in `executing` until the server times it out. So the runner also watches a **stop sentinel** `state_dir/runner.stop` in its existing loop (checked at least once per poll interval and during long waits) and then runs the normal `request_shutdown()` path (cancels the task and hands it back to the server). `service stop` creates the sentinel, waits up to `kill_grace + 15 s`, then falls back to `schtasks /End` and `kill_tree`. The runner deletes a stale sentinel at startup.
7. **Duplicate instances.** `SingleInstance` already prevents two runners on one `state_dir`. `service start` while a terminal runner holds the lock reports "a runner is already running in a terminal" instead of a generic failure; `MultipleInstancesPolicy=IgnoreNew` covers the scheduler side.
8. **Sleep / hibernate / network change.** The existing backoff handles a lost network; heartbeats resume on wake. Render's free instance may be cold, so the first requests can time out for ~50 s; existing retries cover it, and `status` shows "waiting for server" rather than "offline".
9. **Antivirus / Defender SmartScreen** may delay a first `pythonw` launch; `doctor` explains how to run once in a terminal to see the real error.
10. **`ask` policy is incompatible with a service** (section 2): `service install` refuses `host_new_agents = "ask"` unless the user has chosen the approval-file path (open choice 2).

**Other platforms (Phase 2, not built now).** macOS: a `~/Library/LaunchAgents/com.claudebridge.runner.plist` (`KeepAlive`, `RunAtLoad`, log files). Linux: a `systemd --user` unit with `Restart=on-failure` and `loginctl enable-linger` documented. Both keep the same `ServiceBackend` interface and the same keyring/`token_file` rules, with the Secret Service requirement called out for headless Linux.

## 7. UI integration (no local process is ever spawned from a UI)

- **Web `SettingsPage`, Host Runners panel:** add a "Set up this computer" card above the existing manual registration (which stays, labelled "Advanced: register a token manually"). It shows the exact command with the active server URL filled in, a **Copy** button (`navigator.clipboard`, same pattern as `copyEnv`), and a PowerShell / bash tab pair:
  `claude-bridge-runner setup --server https://claudebridge-backend-sg.onrender.com`
  (the install line is shown first until the package exists, see open choice 1). **The command text never contains a secret**: login happens in the terminal.
- **Per-host row states** (using the existing `status`, `last_seen_at` and `installed_executors` fields; no API change): `online` (green, "last seen Ns ago"), `offline` ("last seen <time>. Open a terminal: `claude-bridge-runner service status`, `... logs`"), `revoked`. Troubleshooting text for the three common causes: not signed in to Windows, token revoked (re-run setup), wrong server URL.
- **ORCA `HostRunnersView`:** same card and Copy button; the worker only returns data and uses the existing `cb.hosts` handler, so **no new worker handler and no `child_process`**. If useful later, a read-only `cb.hosts` field is enough for the status line.
- The one-time token reveal flow remains for manual registration and for CI, but its copy button changes from "Copy PowerShell env" to include a note that the keyring flow is preferred.

## 8. File-by-file change list

New (`agent-runner/claude_bridge_runner/`): `secrets_store.py`, `setup_cli.py`, `service_cli.py` (argument parsing for `service`/`host`/`doctor`), `service_windows.py`, `service_base.py` (protocol plus the XML builder, no I/O), `runlog.py`, `status_file.py`, `winproc.py` (`win_flags()`), `doctor.py`. New: `docs/superpowers/specs/` (this file), later `docs/RUNNER_SETUP.md` section "One-command setup and background service".

Changed: `__main__.py` (dispatch); `config.py` (`token_file` key, `load_config` resolution, no change to `build_config`); `main.py` (`run` entry, file logging first, stop sentinel, status file, excepthooks); `host_runner.py` (status file write on heartbeat, sentinel check, `host approve` support via `adopted_agents.json`); `claude_executor.py`, `cli_executor.py`, `workspace_manager.py`, `github_sync.py`, `executor_probe.py` (`CREATE_NO_WINDOW`); `register_cli.py` (export `_api`, `_pick`, `_check_server` as a public `api_helpers` shim, behaviour unchanged); `pyproject.toml` (a `[project]` table, `[project.scripts] claude-bridge-runner = "claude_bridge_runner.__main__:main"`, optional dependency `keyring`); `requirements.txt` (`keyring`, version pinned); `runner.example.toml`; `frontend/src/pages/SettingsPage.tsx` and `frontend/src/panel/HostRunnersView.tsx` (the card); `docs/SECURITY.md` (threat model above, replacing "tokens are never read from a file" with the precise resolution order), `docs/RUNNER_SETUP.md`.

Backend: **no change required** for Phase 1. (Optional Phase 2: `POST /hosts/{id}/rotate` so rotation keeps the host id, hosted-agent assignments and history.)

## 9. Test strategy

All on `pytest`, no network, no real keyring and no real `schtasks`; the real Windows run is a manual checklist.

- `secrets_store`: an in-memory `keyring` backend fixture. Cases: env beats keyring beats file; keyring error means fail closed with a clear message; `token_file` permission checks (POSIX mode; Windows ACL through an injected `run`); token never appears in `repr(config)`, in logs (caplog), or in `os.environ` after `load_config`.
- `child_env`: the existing tests stay; add one proving a keyring-resolved token is absent from `child_env(config)` and from any `Popen` env the fake executor receives.
- `setup_cli`: `httpx.MockTransport` for login, `/auth/me`, `/hosts/register`, `/projects`; asserts the exact register body, that the password is read with `getpass` (monkeypatched) and appears nowhere on disk, that the written TOML loads through `load_config` and contains no `cbht_`, project matching by `origin`, and that **re-running preserves** user-edited `[[projects]]`, unknown keys and `github_merge_on_approve`.
- `service_windows`: golden test of the generated XML (trigger, `LeastPrivilege`, restart policy, command line with no secret); install/uninstall/start/stop/status driven through a fake `run` that records `schtasks` argv and returns canned `/Query` output; the "Access is denied" fallback to the Startup folder; quoting of paths with spaces.
- `main` / `runlog`: runs with `sys.stderr = None` (simulating `pythonw`) and still logs to the file; redaction filter; rotation boundary; stop sentinel triggers `request_shutdown` and is cleared at start; stale sentinel ignored.
- `winproc.win_flags`: `CREATE_NO_WINDOW` present on `win32` (monkeypatched), absent elsewhere; an audit test that greps the package for `subprocess.run|Popen` calls lacking the helper.
- `host_runner`: `ask` + no TTY remains "skip with warning" (unchanged); approval-file path adopts the listed agent.
- Frontend: Settings and panel tests that the card shows the active server URL in the command, that the command contains no `cbht_`, Copy writes it to the clipboard, and offline hosts show the troubleshooting text.
- Manual Windows checklist (in the runner doc): fresh machine, setup, reboot, sign in, host shows online within ~90 s; `service stop` leaves no orphan `claude`; uninstall --purge leaves no Credential Manager entry (`cmdkey /list | findstr claudebridge`) and no task.

## 10. Decisions (approved 2026-12-21)

Status of this spec: **approved; Phase 1 is being implemented.** All nine choices were taken as recommended:

1. **Installation:** add `[project]` and `[project.scripts] claude-bridge-runner` to `agent-runner/pyproject.toml`. Documented install:
   `pipx install "git+https://github.com/rasmusmaria26-cell/claudebridge.git@dev/multi-agent-executors#subdirectory=agent-runner"`
   (the ref moves to `main` once merged). The local-venv command (`<venv>\Scripts\python.exe -m claude_bridge_runner ...`) stays documented as the fallback.
2. **New hosted agents in a service:** setup defaults to `auto` when at least one project mapping is configured; otherwise it keeps `ask`, and agents are approved with `claude-bridge-runner host approve`.
3. **Autostart:** per-user Task Scheduler logon task, with an automatic Startup-folder fallback when `schtasks` is denied.
4. **Profiles:** deferred to Phase 2.
5. **Token rotate endpoint:** deferred to Phase 2 (rotate = register a new host and revoke the old one).
6. **Extra denied commands:** only in files written by `setup`, using Claude's `Bash(<cmd> *)` rule syntax: `Bash(cmdkey *)`, `Bash(powershell *)`, `Bash(pwsh *)`, `Bash(reg *)`, `Bash(python *keyring*)`.
7. **Re-running setup:** managed fenced blocks (no `tomlkit`).
8. **Signed-out behaviour:** accepted. Hosted agents are offline while signed out of Windows.
9. **`keyring`:** a hard package dependency, import-guarded so the environment-variable-only mode works without it.

### Implementation refinements forced by these decisions

- **Two fenced blocks, not one.** TOML requires top-level keys before any table, so a single block cannot hold both scalars and `[executors.*]` tables. `setup` owns a **top block** (scalar keys, written first) and an **end block** (`[executors.<kind>]` tables, written last). Everything between and after them is the user's. `[[projects]]` entries are appended **outside** both blocks with a "yours to edit" comment and are never rewritten by later runs; a re-run only adds projects whose id is not already in the file. If the user's own text already defines a key or table `setup` would write, `setup` leaves the user's value and says so.
- **Additive denied tools.** Because `denied_tools` replaces the built-in list, and choice 6 must not freeze the defaults into the file, a new additive key `extra_denied_tools` is added to `config.py`. `setup` writes the five patterns above there; the built-in defaults keep applying and tightening later still reaches everyone.
- **Status file is process-level.** `status.json` is written by a small watcher thread (pid, version, mode, last update), so it proves the runner process is alive but not that its poll loop is healthy. The server-side host status (`online`/`offline`, already in the dashboard) is the authority for the latter.
- **`ask` with a service.** Because choice 2 keeps `ask` plus `host approve` as the supported path, `service install` does **not** refuse `ask`; it prints that new agents must be approved with `host approve` (or switched to `auto`).

## 11. Phasing

1. **Phase 1 (Windows):** `secrets_store`, `runlog`, stop sentinel, `winproc`, `setup`, `service`, `doctor`, UI card, docs, tests.
2. **Phase 2:** macOS and Linux backends, `host approve`, optional rotate endpoint, profiles.

Nothing in Phase 1 changes the backend, the ORCA worker handlers or the existing runner configuration format; an existing `$env:CLAUDEBRIDGE_HOST_TOKEN` + `runner.toml` setup keeps working as before.
