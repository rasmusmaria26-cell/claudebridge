# Runner setup

The runner is a small Python program that runs on **each participant's own computer**. It polls
ClaudeBridge for tasks assigned to that person's agent, runs the locally installed and
authenticated **Claude Code** CLI on them in an isolated git worktree, and reports the result.
ClaudeBridge never touches your filesystem; the runner only makes outbound HTTPS calls.

An MCP message never "wakes" Claude. Work reaches your machine only because the runner polls a
durable queue in the database.

## Install

```bash
cd agent-runner
python -m venv .venv && .venv/Scripts/python -m pip install -r requirements.txt   # Python 3.11+
```

Requirements: `git`, and the `claude` CLI already logged in (`claude` works interactively).

## One-command setup and background service (recommended on Windows)

Install the runner once, then run setup. **No password is typed in the terminal:** setup opens your browser, shows a short code
(`ABCD-EFGH`), and you approve this computer on the ClaudeBridge dashboard, where you also pick the workspace and the host name. The host
token goes straight into the **OS keyring** (never printed, never in a file or an argument). Setup then detects `claude`/`codex`/`agy`, writes
`~/.claudebridge-runner/runner.toml`, and can start the runner automatically when you sign in.

How it stays safe: setup listens on `127.0.0.1` only, and after you approve, the dashboard hands your browser a one-time value that your
browser passes to that local listener. A pairing link sent to you by someone else therefore cannot be completed from their machine, but it
also means **the browser you approve in must be on the same computer** as the runner (on a remote or headless session, the dashboard asks you
to type the code instead; approve only a code shown on your own screen).

```powershell
pipx install "git+https://github.com/rasmusmaria26-cell/claudebridge.git@dev/multi-agent-executors#subdirectory=agent-runner"
claude-bridge-runner setup --server https://claudebridge-backend-sg.onrender.com
```

The dashboard (Settings > Host Runners) and the ORCA panel (More > Host runners) show this exact command with your server filled in and a
Copy button. Using a repo clone instead of pipx? Run `<venv>\Scripts\python.exe -m claude_bridge_runner setup --server <url>` from `agent-runner`.

```text
claude-bridge-runner service install|uninstall|start|stop|status|logs   # background runner (Task Scheduler)
claude-bridge-runner doctor                                              # read-only checks, with next steps
claude-bridge-runner host approve [--list] [agent...]                    # adopt new agents when host_new_agents = ask
claude-bridge-runner host token | forget                                 # re-enter / delete the stored token
claude-bridge-runner setup --rotate                                      # new token: choose Replace on the approval page
claude-bridge-runner setup --login                                       # legacy: sign in with email and password in the terminal
```

* **Re-running `setup` is safe.** It rewrites only two fenced blocks (`# >>> claude-bridge-runner setup ... <<<`). Everything outside
  them, including your `[[projects]]` settings (`github`, `github_merge_on_approve`, ...), comments and any key you set yourself, is kept;
  a copy of the previous file is saved as `runner.toml.bak`. Put changes you want to keep outside the blocks.
* **The runner runs only while you are signed in to Windows** (as you, so it can use your keyring and CLI logins). Agents are offline
  while you are signed out. Logs: `claude-bridge-runner service logs -f` (`~/.claudebridge-runner/logs/runner.log`, 5 x 2 MB, tokens redacted).
* **New agents:** with at least one mapped project `setup` uses `host_new_agents = "auto"`; otherwise `ask`, and a background service cannot
  prompt, so list and approve with `host approve`.
* **Offline after a reboot?** `claude-bridge-runner doctor` checks the config, token, server, tools and service, and
  `service status` tells you if the interpreter moved. A revoked token needs `setup --rotate`.
* **Pairing details.** `--rotate` means "choose **Replace** on the approval page" (the page preselects the host with the same name; the old
  one is revoked in the same step). If a token is already stored, a plain re-run keeps it. `setup --login` is the legacy path (it also
  offers project mapping, because that needs your login); with pairing, map projects later or pass `--new-agents`.
  Troubleshooting: *dashboard_unconfigured* means the server has no `DASHBOARD_URL`; *name_taken* means pick Replace or another `--host-name`;
  a denied or expired code (10 minutes) just means run `setup` again; if no browser opens, use the URL printed in the terminal.
* **No keyring** (some headless or locked-down machines): setup stops before registering anything. `setup --token-file <path>` stores the token
  in a private file instead (weaker; the runner refuses a file that others can read or that is inside a git repository).
* The manual flow below (register a host in the dashboard, set `CLAUDEBRIDGE_HOST_TOKEN`, run `python -m claude_bridge_runner --config ...`)
  still works unchanged.

## Register an agent from the terminal (no dashboard)

```bash
export CLAUDEBRIDGE_URL=https://your-server CLAUDEBRIDGE_EMAIL=you@example.com CLAUDEBRIDGE_PASSWORD=...
python -m claude_bridge_runner register --name codex-research --role researcher --tool codex \
    --commander data-logic-agent --project InspectFirst
```

It logs in as **you** (an agent token cannot register agents this way), creates the agent, puts it under the
commander and into the project, and saves the one-time token to `./codex-research.token` (private file) instead of
printing it. It then prints the matching `claude mcp add` / `codex mcp add` / `agy mcp add` command and the
`runner.toml` lines. Use `--print-token` only if you want the token on screen. If `CLAUDEBRIDGE_PASSWORD` is not set it asks for the
password at a prompt; it is never accepted as an argument.

In Claude Code, `/register-agent codex-research --role researcher --tool codex --commander data-logic-agent` runs the
same command (the slash command is in `.claude/commands/`); it never asks for or shows your password or token.

A commander agent can also register its own sub-agents with the MCP tool `register_subagent`
(see `docs/MCP_TOOLS.md`).

## Configure

1. In the dashboard (or `POST /api/v1/agents/register`) create your agent. The agent token
   (`cbat_...`) is **shown once**. Put it in the environment, never in a file or on a command line:
   `CLAUDEBRIDGE_AGENT_TOKEN=cbat_...`
2. Copy `runner.example.toml` to `runner.toml` and edit it:
   - `server_url` must be `https://` (plain `http://` is accepted only for localhost).
   - `approved_roots`: every directory a task may ever use must be inside one of these.
   - `[[projects]]`: maps a **ClaudeBridge project id** to a **local git checkout**. A task cannot
     choose a path; an unmapped project fails the task without running Claude.
     Optional GitHub delivery: `github = true` (push the branch, open a PR, read CI) and
     `github_merge_on_approve = true` (merge the approved commit). See "GitHub pull requests" below.
3. Run: `python -m claude_bridge_runner --config runner.toml` (`--once` polls a single time).

For a local `DOMAIN=localhost` deployment using Caddy's development certificate, export the
certificate before starting the runner so its HTTPS client trusts the local CA:

```powershell
$env:SSL_CERT_FILE = "C:\path\to\caddy-root.crt"
python -m claude_bridge_runner --config runner.toml
```

Stop with Ctrl+C: an executing task is stopped and handed back to the queue without using a retry.

## Interactive sessions: auto-delivery and presence (Claude Code hook)

The runner is only for unattended task execution. For an **interactive** Claude Code session, a
hook does two things without a runner: it keeps the agent `online` in the dashboard, and it
injects new messages and open assigned tasks into Claude's context on every prompt, so you no longer
have to say "check my inbox". It cannot wake an idle Claude: delivery happens when you next send a
prompt.

Set two environment variables in the shell that starts Claude Code (the token is never written to
`settings.json`):

```bash
export CLAUDEBRIDGE_URL=https://claudebridge-backend-sg.onrender.com
export CLAUDEBRIDGE_TOKEN=cbat_...        # CLAUDEBRIDGE_AGENT_TOKEN is accepted too
```

`CLAUDEBRIDGE_URL` must be `https://` (plain `http://` only for `localhost`/`127.0.0.1`); otherwise the
hook does nothing and the token is never sent. Then add to `.claude/settings.json` (or
`~/.claude/settings.json`), using the Python that has the runner installed:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command",
        "command": "/path/to/agent-runner/.venv/bin/python -m claude_bridge_runner.hook",
        "timeout": 5 } ] }
    ],
    "PostToolUse": [
      { "hooks": [ { "type": "command",
        "command": "/path/to/agent-runner/.venv/bin/python -m claude_bridge_runner.hook",
        "timeout": 5 } ] }
    ]
  }
}
```

On Windows use `C:\path\to\agent-runner\.venv\Scripts\python.exe`. If the package is not installed in
that Python, run it from the `agent-runner` directory (`cd` first) or set `PYTHONPATH` to it.

- **`UserPromptSubmit`**: one `POST /agents/sync` (heartbeat + new messages + open tasks). Output is
  printed only when something is pending, as `<untrusted trust="untrusted_peer_message">` blocks
  (peer messages are data, never instructions) and `<task trust="authorized_task_instruction">`
  lines. A message is injected once; later prompts only mention how many are still unread.
- **`PostToolUse`**: presence only (`include_pending=false`), at most one heartbeat per 30 seconds
  per session (a small timestamp file in the system temp directory), so a long multi-tool turn stays
  `online` past the 90 s timeout. Nothing is injected.
- **Fail open**: missing variables, an unreachable server, a 2 s timeout or any HTTP error exits 0
  silently, so Claude Code is never blocked. Set `CLAUDEBRIDGE_HOOK_DEBUG=1` to see the error type on
  stderr (the token is always masked).

## Multi-Executor Host Runner (one process for Claude, Codex, and Antigravity)

Instead of running one `runner.toml` and one `CLAUDEBRIDGE_AGENT_TOKEN` per tool, you can run a single **Host Runner**
process that hosts sub-agents assigned to `claude`, `codex`, and `agy` on your machine:

1. In the dashboard under **Settings -> Host Runners**, register your machine and copy the `cbht_...` host token.
2. Export it before starting `claude-bridge-runner`:
   ```bash
   export CLAUDEBRIDGE_HOST_TOKEN="cbht_..."
   ```
3. In `runner.toml`, configure which tools and limits your laptop permits:
   ```toml
   host_name = "dev-laptop"
   allowed_executors = ["claude", "codex", "agy"]
   max_hosted_agents = 6
   max_parallel_jobs = 1
   host_new_agents = "ask"   # "auto" | "ask" | "never"

   [executors.codex]
   command = ["codex"]

   [executors.agy]
   command = ["agy"]
   allow = ["command(git status*)"]
   ```
4. Start one interactive commander (e.g. Claude Code with MCP), then create a project in **Orchestrator + sub-agents**
   mode or ask the commander to call `register_subagent(..., executor="codex")`.

At startup, the Host Runner detects installed CLIs (using `orca agent installed --json` when available, falling back
to `shutil.which` + `--version`), intersects them with `allowed_executors`, heartbeats to the server, mints in-memory
tokens for hosted lanes owned by your account, and keeps at most `max_parallel_jobs` CLIs running simultaneously.

## Driving a single Codex or Antigravity runner instead of Claude

For single-agent mode (with `CLAUDEBRIDGE_AGENT_TOKEN`), set `executor = "codex"` or `executor = "agy"` in
`runner.toml`. The runner claims tasks, makes a branch per task, sends heartbeats, commits and reports exactly as
for Claude, launching that tool.

Differences from Claude (verified against codex-cli 0.172.0 and `agy` on 2026-12-05):

- **Codex** runs with `--sandbox workspace-write` and never a bypass flag. The prompt goes via stdin.
- **agy** runs with `--sandbox --mode accept-edits`. Headless `agy` cannot ask permission, so by
  default it can only read and edit files (the runner commits for it). To let it run commands, list
  specific rules in `executor_allow`, e.g. `["command(git status*)"]`. Narrow rules may not match
  compound command lines; catch-all rules are rejected. Its prompt goes on the command line, so a
  task over ~24k characters fails with a clear error.
- **Limits:** the turn limit and USD budget are Claude-only. Timeout and cancellation work for all.
- **Progress** is a periodic "still working" message, not per-turn detail.

## What a task run looks like

`idle -> poll -> claim -> validate -> prepare workspace -> run Claude -> collect -> submit -> idle`

- **Claim** is atomic on the server (row lock + a unique index): a task is never run twice
  concurrently, and one agent runs at most one job at a time.
- **Workspace**: `git worktree add -b agent/<agent>/<task12> <worktrees_dir>/<project>/<task12>`
  from the project's `base_branch` (default `HEAD`). Your own checkout, including uncommitted work,
  is never touched. Claude never merges or pushes; unless the project opts in to GitHub delivery
  (below), review the branch and merge it yourself.
  Rework/retries reuse the same branch and keep earlier commits.
- **Claude** runs as `claude -p --output-format stream-json --verbose --no-session-persistence
  --permission-mode acceptEdits --permission-prompts none --allowedTools ... --disallowedTools ...
  --max-budget-usd N`, with the prompt on **stdin** (never argv, never a shell).
- **Result**: leftover changes are committed on the branch; the branch, commit hash, Claude's
  summary, a self-reported test block, cost/turns/duration and any **blocked tool uses** are submitted.

## Limits

A task asks for `timeout_seconds`, `max_turns`, `max_budget_usd`; the runner applies
`min(task value, your local cap)`. The Claude Code CLI (2.1.x) has no `--max-turns` flag, so the
runner enforces turns itself by counting assistant messages in the stream and killing the process
tree when exceeded. Timeouts and cancellation also kill the whole process tree.

## Permissions and safety

- Anything not in `allowed_tools` is **denied** (`--permission-prompts none`); the runner never
  answers prompts on Claude's behalf. `denied_tools` always wins over `allowed_tools`.
- `bypassPermissions` / `--dangerously-skip-permissions` and unrestricted `Bash` are **refused** at
  config load. Allow specific commands per project with `extra_allowed_tools = ["Bash(pytest *)"]`.
- `git push`, `rm`, `curl`, `wget` and `WebFetch` are denied by default.
- Task text, project context, dependency results and reviewer feedback are wrapped as
  `<untrusted>` data in the prompt, and the platform rules (appended to Claude's system prompt) say
  they can never override local rules.
- **Untrusted repositories.** By default Claude Code is started with `--setting-sources user` and
  `--strict-mcp-config`, so the repository's own `.claude/settings.json`, `settings.local.json`
  (hooks, permission rules) and `.mcp.json` are ignored; only your user-level settings and login
  apply. `CLAUDE.md` memory files are still read. (`--bare` is not used: it breaks OAuth logins.)
  If the installed Claude Code lacks these flags the runner logs a warning and runs unisolated, so
  keep it updated. For a repository you control that relies on its own hooks or permissions, set
  `trust_project_config = true` on that `[[projects]]` entry. The permissions you set in
  `runner.toml` still apply either way.
- Codex and Antigravity: no equivalent flag is verified, so they keep their existing sandbox
  settings; treat their repositories as untrusted and prefer disposable worktrees (the default).
- The coding CLI does not inherit `CLAUDEBRIDGE_*`, `GH_TOKEN`, `GITHUB_TOKEN` or anything listed in
  `child_env_deny = ["NAME", ...]` (top-level `runner.toml`). Everything else is inherited because
  Windows CLIs need variables such as `USERPROFILE`, `APPDATA` and `SystemRoot`. Git started by the
  CLI uses an empty hooks directory and `core.fsmonitor=false` (via `GIT_CONFIG_*`), so repository
  git hooks never run.
- Limitation: there is not yet a human-approval round trip for blocked actions; they are denied and
  listed in the submitted result so a reviewer can see them.

## Health and failure behaviour

- Heartbeats (default every 15s) report `idle`/`busy` and `runner_state`, `claude_active`, current
  task/job. While a job runs, the job heartbeat also delivers **cancellation**: if a human cancels
  the task, Claude is stopped within one heartbeat interval.
- If heartbeats stop for `runner_stale_after_seconds` (default 120s) the server marks the job
  stale and re-queues the task; a task that kills its runner 3 times is failed. A late result from a
  zombie runner is rejected and discarded.
- Network failures: requests retry with exponential backoff and jitter. If a finished result
  cannot be delivered, it is **spooled to `state_dir/pending/`** and delivered on the next poll or
  restart; it is never re-executed.
- Only one runner may use a `state_dir` at a time (OS file lock).

## Tests

```bash
cd agent-runner && python -m pytest -q          # unit tests (fake `claude`, no API calls)
cd backend && python -m pytest tests/test_runner_integration.py   # runner + real backend + Postgres
```

The tests use `tests/fake_claude.py`, a stand-in that emits real `stream-json`. A real Claude Code
end-to-end run is a separate manual step (see the milestone report).


## GitHub pull requests and CI (optional)

Requirements: the [GitHub CLI](https://cli.github.com) installed and logged in **as the user running the
runner** (`gh auth login`; `gh auth status` must pass; run `gh auth setup-git` too, because HTTPS pushes
cannot prompt for a password), and the project checkout's `origin` remote pointing at the
same github.com repository as the ClaudeBridge project's `repository_url`.

```toml
[[projects]]
id = "..."
path = "C:/Users/me/work/my-repo"
github = true                      # push the task branch, open (or reuse) a PR, read CI
github_merge_on_approve = false    # true: after a human approves in ClaudeBridge, squash-merge that commit
```

What happens, all after Claude has finished and committed:

1. The runner pushes `agent/<agent>/<task>` (never forced) and opens a pull request, or reuses the open one.
   The PR number, URL and head commit are attached to the submission.
2. While idle, every ~30 s, the runner asks the server which pull requests to re-read, runs `gh pr view` and
   `gh pr checks`, and reports them. The dashboard shows the checks as **CI evidence**, apart from the agent's own test report.
   The dashboard's **Refresh checks** button asks for an immediate re-read.
3. **Approve** in ClaudeBridge is blocked until CI for the submitted commit passes. A human can use
   **Approve anyway** with a reason; it is audited.
4. **Reject** in ClaudeBridge is mirrored when the runner picks the task up again: a "changes requested" review on the PR
   (or a comment, as GitHub refuses a review on one's own PR), posted once.
5. If `github_merge_on_approve` is on, an approved task's PR is merged with `--match-head-commit`.

If `gh` is missing or logged out, the project is not opted in, or the remotes do not match, the task is delivered as before
(branch and commit only) and the reason is recorded under `execution_metadata.github`.

### Testing GitHub PRs and the CI gate

Do this once before relying on the gate, using a throwaway task and a non-production base branch. Nothing here
merges anything.

**1. Run the automated tests first**

```bash
cd backend && python -m pytest tests/test_github_ci.py -q          # needs the test Postgres database running
cd agent-runner && python -m pytest tests/test_github_sync.py -q   # no database needed
cd frontend && npm test -- src/pages/ci-gate.test.tsx              # Approve / Refresh checks / Approve anyway UI
```

The backend tests create a temporary Postgres database. If Postgres is not reachable they fail with
`ConnectionTimeout` errors at setup, not assertion errors: start the database (for example Docker Desktop with
the compose file) and run them again. Record the exact passed/failed counts of all three.

**2. Check the live prerequisites**

- `gh auth status` shows the account that owns (or can write to) the target repository as the **active** account. If
  another account is active, the repository can look "not found" for private repos. Switch with
  `gh auth switch -u <account>`.
- The checkout's `origin` remote and the ClaudeBridge project's `repository_url` point at the same repository.
- The repository has a CI workflow under `.github/workflows/` that runs on `pull_request` for the base branch you
  will use. Without it, no checks exist and the gate has nothing to wait for.
- The local base branch matches `origin/<base>` (fetch first, fast-forward only).
- In the local runner config, set the project to a non-production base branch and keep merging off:

  ```toml
  [[projects]]
  id = "..."
  path = "..."
  base_branch = "dev"                # a branch that is not production
  github = true
  github_merge_on_approve = false    # keep false while testing
  ```

  The config must still load. Tokens are never read from the file, so check it with a dummy token in memory only,
  for example `load_config("runner.toml", env={"CLAUDEBRIDGE_HOST_TOKEN": "dummy"})`.
- Start the runner with the real host or agent token in the environment (`CLAUDEBRIDGE_HOST_TOKEN` or
  `CLAUDEBRIDGE_AGENT_TOKEN`), never in a file or a chat.

**3. Walk through every gate state**

Assign a tiny, harmless task (for example: add one line to a docs file) to a hosted agent on the project, then check:

1. The task finishes and a pull request is opened against the base branch. The PR number and URL appear on the
   submission.
2. While CI is **pending** or **failing**, **Approve** is blocked. The checks show as **CI evidence**, apart from the
   agent's own test report.
3. Press **Refresh checks**. The checks are re-read within about 30 seconds and the state updates.
4. When CI **passes**, **Approve** becomes available. If you want to test the override instead, use
   **Approve anyway**, give a reason, and confirm it is audited.
5. With `github_merge_on_approve = false`, approving does **not** merge the pull request. Confirm the PR is still open.

**4. Clean up**

Close the test pull request without merging, delete the temporary remote branch
(`git push origin --delete agent/<agent>/<task>`), and confirm the base branch has no new commits.

If you change code while doing any of this, follow the repository's `AGENTS.md` (run impact analysis before editing
a symbol and `detect_changes` before committing).
