# Low-friction ship flow ("Model B, revised") — design

Status: approved by the team 2026-12-10. Nothing here is built. Date: 2026-12-10.
Branch context: `dev/multi-agent-executors`. Baseline `32f2d51`; the working tree holds an
uncommitted "PR-first" GitHub/CI integration that this design reshapes.

## 1. Intent and why

The team is two humans plus Claude orchestrator/worker agents. Their real workflow is:
**finish work → AI tests/verifies it → if good, push it to `dev`**; `dev → main` is a later,
manual human decision. Most repos have no GitHub Actions.

The uncommitted PR-first version fights that workflow: it publishes a PR before anything is
verified, blocks Approve whenever a repo has no CI (forcing a typed override on every task),
splits config between the web UI and `runner.toml`, and polls every ~30 s. This design keeps
ClaudeBridge's safety guarantees (`docs/SECURITY.md`) but moves verification **before** review
and publication **after** approval.

## 2. Goals / non-goals / anti-goals

Goals
- One human click (or one reviewer-agent approval under strict conditions) takes a verified task to `dev`.
- Real, runner-produced test evidence is waiting when a human opens the task.
- A teammate's own branch can enter the same pipeline ("Submit a branch").
- No CI is a normal state, never a block.

Non-goals
- Automating `dev → main` (stays 100% manual, outside ClaudeBridge).
- A GitHub webhook, server-side GitHub credentials, or server-side `gh`.
- Required-checks awareness; the gate counts all CI checks that exist.
- MCP/CLI intake and a Reviewer-AI auto-trigger in the first cut (steps 5–6 are optional).

Anti-goals (a failure even if it "works")
- Any path that lets a prompt, task, server or agent push to `main`/`master`, force-push, or reach tokens.
- "Approved" being mistaken for "on `dev`".
- Unverified agent-authored code reaching `dev` without a human click.

## 3. Constraints

- The server holds no GitHub credentials; only the trusted runner runs `git push` / `gh`.
- Claude keeps `Bash(git push *)` and `Bash(gh *)` denied.
- `tests/test_authorization_matrix.py` needs a `PROBES` entry for every route; `tests/test_migrations.py` requires models and migrations to match; mutating actions write `AuditLog` rows.
- Task states stay as they are (no new Postgres enum values). `COMPLETED` is terminal.
- Windows dev host; runner is single-threaded.

## 4. Approaches considered

- **A. Ultra-light (approve → direct push to `dev`)**: 1 click, but no PR trail and no place for CI to plug in. Rejected.
- **B. Balanced (approve → PR into `dev` → squash-merge)**: chosen. Same click count, audit trail, merge pinned to the approved commit, CI honoured if the repo has any.
- **C. Strict CI gate, opt-in per project**: today's behaviour. Kept only as the behaviour of "CI exists and fails/pends", not as a separate mode.

Chosen by the team: B, with `verify_command` run **before** review, plus an intake path for
human branches. Sub-decision on ship tracking: a **`ship_state` column** rather than new
task-status enum values (the multi-agent review disagreed; the column gives visibility and
retry without touching `TRANSITIONS` — my call, to be confirmed).

## 5. Target flow

AI task
1. Worker commits locally. Nothing is pushed.
2. Runner runs `verify_command` (if configured in `runner.toml`) on a clean checkout of that exact commit and submits the result with the task: `{command, exit_code, status, duration, output_tail, commit, runner_id}`. Stored separately from the agent's self-reported tests; UI label: "verified by runner".
3. Reviewer AI (if the project has one with `can_review`) may review. Optional in first cut.
4. Approval: human click, or reviewer agent under §6.
5. Runner ships: push to a runner-named branch, open PR into `target_branch`, wait for CI if any exists, squash-merge with `--match-head-commit <approved sha>`.
6. Runner reports every outcome. Task shows `ship_state`: `pending → shipping → shipped | failed(reason)`.

Human branch ("Submit a branch")
1. Dashboard form: project, branch name, optional note.
2. Server creates an **intake task** assigned to the runner's own agent identity, flagged `intake`, not launching Claude.
3. Runner fetches the branch from its own `origin`, checks it out in a throwaway worktree, runs `verify_command`, submits commit/diff/verification, then continues exactly as steps 3–6 above.
4. If the branch is not on `origin`, the task fails fast with "push the branch first".

Gate rules (single list of blocking reasons, one override)
- `verify_command` configured and **passed on the submitted commit**: green.
- Verification **failed** or **errored**: Approve blocked; human override with reason; reviewer agents can never override.
- `verify_command` not configured and no CI: neutral note "no automated verification"; human 1-click Approve allowed.
- `verify_command` configured but no result for the commit: blocked (fail closed).
- Verification bound to the commit: `verified_commit == git_commit == branch tip`, else stale/blocked.
- CI is evaluated at ship time. `no_checks` and `passing` ship; `pending` waits; `failing`/`closed` → `ship_state = failed`.

## 6. Reviewer-agent approval (user decision)

A reviewer agent with `can_review` may approve **and trigger shipping** only when ALL hold:
1. `target_branch` is in the runner's local `allowed_target_branches`, and is never `main`/`master` (hard-blocked in server validation and in the runner, even if listed).
2. `verify_command` is configured and **passed on that exact commit**.
3. CI is not failing or pending (see §5: enforced at ship time).
4. The reviewer is not the assignee (existing rule).

Reviewer-agent approval-to-ship additionally requires the runner's local `allow_agent_ship = true` (default `false`); with it off, a reviewer agent can only recommend and a human click triggers shipping.

Otherwise the reviewer may only **recommend**; a human must click, and only humans can override.
`dev → main` is never triggered by ClaudeBridge.

Defence in depth (my call, derived from the security review): the runner independently checks
its **own local record** of the verification (task id + sha) before shipping an agent-approved
task, so forged server-side evidence cannot make the runner ship code it did not verify.
Approvals record `approved_by_kind` (human/agent) and the reviewing agent, audited.

## 7. Security requirements (from the multi-agent review)

- `target_branch`: server-validated (`git check-ref-format`, strict charset, deny `main`, `master`, `HEAD`, `refs/*`); runner uses `allowed_target_branches` (local, per project) and refuses anything outside it. PR base passed explicitly via `--base=`.
- Re-read the PR's `baseRefName`/`headRefName` from GitHub immediately before merge; refuse if they differ from local expectation. Only merge PRs the runner itself created (runner-namespace head ref).
- Merge pin and push use the **approved `git_commit`** from the local worktree, never the server's `head_sha`, and never the branch tip.
- `verify_command`: list-form, `runner.toml` only, never taken from task/server. Runs from a fresh checkout of the committed tree (not the agent-writable worktree) with an **allowlisted environment** (no `GH_TOKEN`, no agent token, no SSH agent, temp `HOME`), hooks disabled, hard timeout killing the process tree, output capped (~64 KB), cancel honoured. Distinguish `verify_failed` from `verify_error` (timeout, exit 126/127, environment). Documented residual risk: repo-controlled test code runs at runner-user privilege; container isolation is a later hardening.
- Intake: branch name validated with `git check-ref-format`, `--` and an explicit refspec into a runner-generated local ref; never push an intake branch under its submitted name; fetch only from the checkout's own `origin`; require `repository_url` to match `origin`.
- Intake creators must be human workspace members; intake tasks are marked `source=intake`, rate-limited per project.
- Runner `gh`/`git` subprocesses use an allowlisted environment, not a copy of `os.environ`; use a GitHub identity that can only write `dev`/PRs, with `main` protected on GitHub.
- Remove `gh pr review --approve` from the runner (would add a GitHub-side approval); strip `@mentions` from PR bodies; byte-cap `gh` output.
- Update `docs/SECURITY.md`, which currently says approvals are humans-only and that the runner never executes repository code; both statements change.

## 8. Ship state and failure handling

- New columns (no enum change): `ship_state` (`none|pending|shipping|shipped|failed`), `ship_reason`, `ship_attempted_at`, `shipped_sha`, on the task result or task (builder's choice).
- The runner **always reports** ship outcomes, including failures, with a reason. If the PR already merged, report merged instead of treating the repeat `merge` error as a failure.
- Transient errors retry with backoff; only definite refusals stop retries. A dashboard **Retry ship** clears it. Replace the permanent per-sha suppression file.
- Shipping runs **before claiming new work** and is serialised per target branch. Before shipping, fetch `origin/<target>`; if it moved since verification, re-run `verify_command` on the merge result and require re-approval if the commit changes.
- Dependents are released only when `ship_state = shipped` and branch from `origin/<target>` after a fetch.
- Reject during `shipping` cancels the runner before it pushes (defined in the plan).
- UI states: "Approved — waiting for runner", "Shipping…", "Shipped to `dev` (PR link, merged sha)", "Ship failed: reason [Retry]", "Runner offline".
- Rework resubmission always creates a new result with fresh verification; old evidence is never carried over.

## 9. Config split

- Web UI (project settings, server): `target_branch` (default `dev`), optional reviewer agent.
- `runner.toml` (local, ceiling): `github = true`, `allowed_target_branches`, `verify_command`, `allow_agent_ship` (default `false`), `github_merge_on_approve` (superseded by approval-time ship but kept as the local on/off switch).
- The runner heartbeat reports "verify_command configured: yes/no" so the UI can show it read-only.

## 10. Build order (each step shippable and green)

1. Strip polling/refresh/feedback code (`ci-watch` reasons, refresh button and `ci_refresh_requested_at`, review-decision sync, `post_feedback`, 24 h merge window, permanent merge-failed file); edit uncommitted migration `0006` in place; keep the gate core.
2. `projects.target_branch` (migration `0007`) + project-settings UI + server validation + local `allowed_target_branches`.
3. `verify_command` sandboxed step on submit; store verification; unified gate (§5); `no_checks` non-blocking.
4. Ship after approval: `ship_state` columns, runner ship step, merge pinning, reviewer-agent conditions (§6), Retry ship, UI states, `SECURITY.md` update.
5. Intake: "Submit a branch" form, intake task flag, runner intake path.
6. Optional: Reviewer-AI auto-trigger on submit; MCP/CLI intake.

## 11. Left to the builder

Column placement (`TaskResult` vs `Task`), intake flag carrier (`execution_metadata` marker vs column), the exact sandbox mechanism for `verify_command` on Windows, backoff constants, queue implementation, test layout, and wording of UI copy.

## 12. Known residual risks

- Verification/CI evidence is reported with the assignee agent's token, so a compromised token could forge it; the runner-local verification record (§6) limits what a forged record can ship.
- `verify_command` executes repo code at runner privilege until containerised.
- CI exists only after the PR is opened at ship time, so a repo with CI can have an approved task that then fails to ship.
- A reviewer agent that is itself compromised can ship verified-passing but malicious code to `dev`; `main` protection is the backstop.

## 13. Builder-check resolutions (my calls, to be confirmed)

- **Moved target branch (re-verify).** The approved unit is the task's `git_commit`; it is never rewritten or rebased. If `origin/<target>` moved since verification, the runner builds the would-be merge result in a temp ref, runs `verify_command` on it, and ships only if it passes (otherwise `ship_state=failed`, reason "verification failed on updated target"). Re-approval is required only if the task's own commit changes. Squash-merge still pins `--match-head-commit` to the approved commit.
- **Reject during shipping.** The server's `ship_state` claim (`pending → shipping`) is atomic. Reject is allowed while `pending` (runner must see `ship_state != pending` before pushing). Once `shipping` has started or a PR exists, reject is refused with "already shipping; wait for failure or revert on GitHub". The runner's local record is authoritative for what was pushed.
- **Intake identity.** The intake task is assigned to the agent the runner authenticates as (existing runner token). One runner per project is assumed in the first cut. `runner_id` is stored on the verification result and ship claims are filtered by it, so the runner that verified is the one that ships. The human submitter is recorded as `created_by`; reviewer agents must differ from the runner agent as well as from the assignee.
- **Target not allowed / disagreement.** Heartbeat also reports the runner's `allowed_target_branches`; the UI warns before Approve. If it still happens, the runner refuses and reports `ship_state=failed` with the reason.
- **`github_merge_on_approve = false` or no opted-in runner.** `ship_state = none`, approval means "done, nothing pushed" (original behaviour), and the UI says so. No Ship-later button in the first cut.
- **Cutover.** `ship_state` null/`none` on existing tasks means "not applicable". Migration `0006` is untracked (never committed), so it is edited in place; any local dev database that already applied it needs a downgrade/upgrade.
- **Intake limits.** Server-side cap of 5 open intake tasks per project; no per-minute limiter.
- **Decided by the team:** plain isolation for `verify_command` in the first cut (fresh checkout, scrubbed environment, timeout, process-tree kill, output cap; no container). Reviewer-agent shipping is OFF by default: `allow_agent_ship = false` in `runner.toml`, enabled per runner later. Humans can ship from day one. Any Reviewer AI must use an agent identity separate from the runner agent, otherwise intake tasks are approved manually by humans.
