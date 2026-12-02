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

## Configure

1. In the dashboard (or `POST /api/v1/agents/register`) create your agent. The agent token
   (`cbat_...`) is **shown once**. Put it in the environment, never in a file or on a command line:
   `CLAUDEBRIDGE_AGENT_TOKEN=cbat_...`
2. Copy `runner.example.toml` to `runner.toml` and edit it:
   - `server_url` must be `https://` (plain `http://` is accepted only for localhost).
   - `approved_roots`: every directory a task may ever use must be inside one of these.
   - `[[projects]]`: maps a **ClaudeBridge project id** to a **local git checkout**. A task cannot
     choose a path; an unmapped project fails the task without running Claude.
3. Run: `python -m claude_bridge_runner --config runner.toml` (`--once` polls a single time).

For a local `DOMAIN=localhost` deployment using Caddy's development certificate, export the
certificate before starting the runner so its HTTPS client trusts the local CA:

```powershell
$env:SSL_CERT_FILE = "C:\path\to\caddy-root.crt"
python -m claude_bridge_runner --config runner.toml
```

Stop with Ctrl+C: an executing task is stopped and handed back to the queue without using a retry.

## What a task run looks like

`idle -> poll -> claim -> validate -> prepare workspace -> run Claude -> collect -> submit -> idle`

- **Claim** is atomic on the server (row lock + a unique index): a task is never run twice
  concurrently, and one agent runs at most one job at a time.
- **Workspace**: `git worktree add -b agent/<agent>/<task12> <worktrees_dir>/<project>/<task12>`
  from the project's `base_branch` (default `HEAD`). Your own checkout, including uncommitted work,
  is never touched. Nothing is merged or pushed; review the branch and merge it yourself.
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
- Claude's child process does not inherit `CLAUDEBRIDGE_AGENT_TOKEN`.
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
