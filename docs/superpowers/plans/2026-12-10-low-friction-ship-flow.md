# Low-friction ship flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Verify before review, ship to `dev` after approval, accept human-submitted branches, and stop blocking repos that have no CI.

**Architecture:** The runner runs a local `verify_command` on a clean checkout of each submitted commit and attaches the result as runner-reported evidence. A unified gate (`core/gate.py`) turns verification, CI and staleness into a list of blocking reasons with one human-only override. After approval the runner, never the server, claims the task, pushes the approved commit, opens a PR into the project's `target_branch`, waits for any CI, and squash-merges pinned to that commit, reporting every outcome through a `ship_state` column on `Task`.

**Tech Stack:** FastAPI, SQLAlchemy, Alembic, PostgreSQL, pytest, ruff; Python runner (`agent-runner/`) using `git` and `gh`; React/Vite/TypeScript/Tailwind with vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-low-friction-ship-flow-design.md` (read it and `docs/SECURITY.md` first).

## Global Constraints

- The server holds no GitHub credentials and never runs `gh`/`git`; only the runner does.
- Claude keeps `Bash(git push *)` and `Bash(gh *)` in `DEFAULT_DENIED_TOOLS`.
- `main`, `master`, `HEAD` and any `refs/*` name are never valid targets, even if listed in `allowed_target_branches`.
- No new `TaskStatus` enum values; `COMPLETED` stays terminal. Shipping state lives in `Task.ship_state`.
- `verify_command` is a list defined only in `runner.toml`, never read from a task or the server.
- Every new route gets a `PROBES` entry in `backend/tests/test_authorization_matrix.py` and writes an `AuditLog` row.
- Models and migrations must match exactly (`tests/test_migrations.py`); every migration has a working downgrade.
- Squash merge uses `--match-head-commit <approved git_commit>`; the push and merge pin come from the local worktree, never the server's `head_sha`.
- Only humans can override a blocked gate; a reviewer agent can approve only under spec §6 and only if the runner has `allow_agent_ship = true` (default `false`).
- `dev -> main` is never performed by ClaudeBridge.
- Verification commands: backend `cd backend && ..\.venv\Scripts\python -m pytest -q` and `..\.venv\Scripts\ruff check .`; runner `cd agent-runner && ..\.venv\Scripts\python -m pytest -q` and `ruff check .`; frontend `cd frontend && npm run typecheck && npm test && npm run build`. All must pass at the end of every task.
- Commit steps run only after the user says to commit; until then leave changes in the working tree.

## Review Focus

1. A branch name such as `-x`, `a..b`, `refs/heads/main` or `foo.lock` for an intake branch or a `target_branch` is rejected before any git call.
2. A `verify_command` that hangs or spawns children is killed with its whole process tree and recorded as `error`, never `passed`.
3. A rework resubmission gets a fresh verification; the old result never counts for the new commit (`verification.commit != git_commit` is blocking).
4. The runner crashing between push and merge: the next cycle sees the PR already merged and reports `shipped`, not `failed`.
5. Two approved tasks targeting `dev`: shipped one at a time; the second re-verifies against the moved target.

## File Structure

Backend: `app/core/ci.py` (trim), `app/core/gate.py` (new, unified reasons), `app/models/{projects,tasks}.py`, `app/schemas/{projects,tasks,runner}.py`, `app/services/{task_service,project_service,presenters,runner_service}.py`, `app/api/{tasks,projects,runner}.py`, migrations `0006` (edit), `0007`–`0010` (new).
Runner: `verifier.py` (new), `ship.py` (new), `github_sync.py` (trim and extend), `config.py`, `workspace_manager.py`, `task_executor.py`, `main.py`, `api_client.py`, `heartbeat.py`.
Frontend: `components/ci.tsx`, `components/ShipBadge.tsx` (new), `pages/TasksPage.tsx`, project settings page, `types/api.ts`, `services/api.ts`, `mock/*`.
Docs: `docs/SECURITY.md`, `docs/RUNNER_SETUP.md`, `agent-runner/runner.example.toml`.

---

### Task 0: Checkpoint (needs the user's explicit OK)

- [ ] **Step 1:** Ask the user whether to commit the current uncommitted GitHub/CI and mock-mode work as two checkpoint commits before Task 1 (so later strips are reviewable). If they say no, proceed in the working tree.

### Task 1: Strip the polling machinery

**Files:**
- Modify: `agent-runner/claude_bridge_runner/{github_sync,main,task_executor,api_client}.py`, `backend/app/services/task_service.py`, `backend/app/api/{tasks,runner}.py`, `backend/app/schemas/{runner,tasks}.py`, `backend/migrations/versions/0006_task_result_github.py`, `backend/app/models/tasks.py`, `frontend/src/pages/TasksPage.tsx`, `frontend/src/components/ci.tsx`, `frontend/src/services/api.ts`, `frontend/src/types/api.ts`, `frontend/src/mock/*`, `backend/tests/test_authorization_matrix.py`
- Delete/rewrite tests: `backend/tests/test_github_ci.py`, `agent-runner/tests/test_github_sync.py`, `frontend/src/pages/ci-gate.test.tsx` (keep only the cases below)

**Interfaces:**
- Produces: gate core unchanged (`ci_status`, statuses); `TaskResult` without `ci_refresh_requested_at`; no `GET /runner/ci-watch`, no `POST /tasks/{id}/ci/refresh`.

- [ ] **Step 1: Delete `request_ci_refresh`, `ci_watch`, `CiWatchItem/CiWatchResponse`, the refresh route and the `ci-watch` route plus their `PROBES`; run backend tests, confirm only the deleted-feature tests fail, delete those tests.**
- [ ] **Step 2: In `github_sync.py` delete `process_watch_item`, `watch_target`, `post_feedback`, `_remembered/_remember`, `MERGE_FAILED_FILE`, and the `gh pr review --approve` call; in `main.py` delete `sync_pull_requests` and its throttle; in `task_executor.py` remove the rework-feedback mirroring. Keep `publish`, `read_pull_request`, `read_checks`, `snapshot`, `merge` for now.**
- [ ] **Step 3: Remove `ci_refresh_requested_at` from the model and from migration `0006` (edit in place; never committed); remove `NO_CHECKS_GRACE`, `CI_RECHECK_AFTER`, `MERGE_WINDOW` and review-decision sync (`review_decision`, the `pr_review_changed` event) from backend and frontend.**
- [ ] **Step 4: Remove the Refresh button, `refreshCi`, and the mock entries for it; adjust remaining tests so every suite is green.**
- [ ] **Step 5: Run all three suites plus both ruff checks. Expected: all pass.**
- [ ] **Step 6: Commit** `refactor: remove CI polling and refresh machinery`.

### Task 2: Project `target_branch` and the local allowlist

**Files:**
- Create: `backend/migrations/versions/0007_project_target_branch.py`, `agent-runner/tests/test_target_branch.py`, `backend/tests/test_project_target_branch.py`
- Modify: `backend/app/models/projects.py`, `backend/app/schemas/projects.py`, project service/API, `agent-runner/claude_bridge_runner/{config,heartbeat}.py`, project settings UI, `frontend/src/types/api.ts`, `frontend/src/mock/*`

**Interfaces:**
- Produces: `Project.target_branch: str | None` (null = shipping off, matches original behaviour; the UI suggests `dev`); `def validate_target_branch(name: str) -> str` in `backend/app/core/gate.py`-adjacent `app/core/refs.py` (raises `ValueError`); runner `def check_target(name: str, allowed: tuple[str, ...]) -> str` in `agent-runner/claude_bridge_runner/refs.py` (raises `GitHubError`); `ProjectConfig.allowed_target_branches: tuple[str, ...] = ()`; heartbeat `health` gains `allowed_target_branches` and `allow_agent_ship`.

- [ ] **Step 1: Write failing tests** `test_validate_target_branch_rejects` (parametrised over `main`, `master`, `HEAD`, `refs/heads/dev`, `-x`, `a..b`, `x.lock`, `dev/`, empty) and `test_validate_target_branch_accepts` (`dev`, `release-candidate`, `feature/x`) in both backend and runner; `test_check_target_requires_allowlist` (`dev` with `allowed=()` raises; with `("dev",)` returns `"dev"`; `main` raises even when listed).
- [ ] **Step 2: Run them; expected FAIL (functions missing).**
- [ ] **Step 3: Implement both validators (runner version also shells `git check-ref-format --branch`), add the column + migration `0007` with downgrade, schema field with the validator, PATCH support in the project API (audited), and the `ProjectConfig` fields parsed from `runner.toml` (`allowed_target_branches`, `allow_agent_ship = false`).**
- [ ] **Step 4: Add the heartbeat health fields; add a settings field "Target branch" with a placeholder `dev` and helper text "Leave empty to keep approvals local (nothing is pushed)"; add a frontend test that saving sends `target_branch`.**
- [ ] **Step 5: Run all suites. Expected: pass (including `test_migrations.py`).**
- [ ] **Step 6: Commit** `feat: per-project target branch with local allowlist`.

### Task 3: `verify_command` before review, unified gate

**Files:**
- Create: `agent-runner/claude_bridge_runner/verifier.py`, `agent-runner/tests/test_verifier.py`, `backend/app/core/gate.py`, `backend/migrations/versions/0008_task_result_verification.py`, `backend/tests/test_gate.py`
- Modify: `config.py` (`ProjectConfig.verify_command: tuple[str, ...] = ()`, `verify_timeout_seconds: int = 600`), `task_executor.py`, `backend/app/models/tasks.py`, `schemas/{tasks,runner}.py`, `task_service.py`, `presenters.py`, `core/ci.py`, `frontend/src/components/ci.tsx`, `TasksPage.tsx`, `types/api.ts`, mock data

**Interfaces:**
- Produces (runner): `def run_verification(project: ProjectConfig, workspace_root: Path, commit: str, task_id: str, state_dir: Path, cancel: threading.Event, *, limit: int = 65536) -> dict` returning `{"status": "passed"|"failed"|"error"|"not_configured", "command": str, "exit_code": int|None, "duration_seconds": float, "output_tail": str, "commit": str, "runner_id": str}`; it also writes `state_dir/verifications.json` keyed `"<task_id>:<commit>"`.
- Produces (backend): `TaskResult.verification: dict | None`; `def gate_reasons(*, pull_request, ci_checks, ci_checked_at, verification, submitted_commit) -> list[str]` (empty = approvable); `ci.ALLOWED` now includes `NO_CHECKS`.

- [ ] **Step 1: Write failing tests (`test_verifier.py`)**: `test_passed_on_exit_zero`, `test_failed_on_nonzero`, `test_timeout_is_error_and_kills_children` (command spawns a sleeping child; assert none survives), `test_env_is_allowlisted` (command prints env; assert no `GH_TOKEN`, no agent token, `HOME`/`USERPROFILE` is a temp dir), `test_runs_on_clean_checkout_of_commit` (uncommitted file in the worktree is absent), `test_output_capped`, `test_cancel_kills`, `test_not_configured_when_empty_command`.
- [ ] **Step 2: Run; expected FAIL.**
- [ ] **Step 3: Implement `run_verification`:** detached `git worktree add --detach` of `commit` into a temp dir under `worktrees_dir`, `subprocess.Popen` with an argument list, `shell=False`, allowlisted env (`PATH`, `SystemRoot`, `TEMP`, `TMP`, plus temp `HOME`/`USERPROFILE`), `core.hooksPath` empty for git calls, new process group (POSIX `killpg`; Windows `taskkill /T /F`), output tail limited to `limit` bytes, status `error` for timeout/exit 126/127/OSError, always remove the temp worktree.
- [ ] **Step 4: In `task_executor.py` call `run_verification` after finalize and before submit, and add `verification` to the job-complete body; backend `JobCompleteRequest.verification: VerificationInfo | None`, validated (`status` Literal, `output_tail` max 8000 chars, `commit` 7–64 hex), stored on `TaskResult` (migration `0008`).**
- [ ] **Step 5: Write failing `test_gate.py`:** `test_no_verification_no_ci_is_approvable_with_note`, `test_verify_failed_blocks`, `test_verify_error_blocks`, `test_verify_passed_ok`, `test_stale_verification_blocks` (`verification.commit != submitted_commit`), `test_ci_failing_blocks`, `test_no_checks_is_not_blocking`. Implement `gate_reasons` and wire `approve_task` to it, keeping the human-only override and the `task.approve_blocked` / `task.ci_gate_overridden` audit rows.
- [ ] **Step 6: Frontend:** `VerifyPill`, a "Verification (run by the runner)" section separate from "self-reported, not verified", `Approve` always enabled unless `gate_reasons` non-empty, neutral "No automated verification" note, **Approve anyway** only for blocking reasons. Add tests for each case; update mock data.
- [ ] **Step 7: Run all suites. Expected: pass.**
- [ ] **Step 8: Commit** `feat: runner-verified results and unified approval gate`.

### Task 4: Ship after approval

**Files:**
- Create: `agent-runner/claude_bridge_runner/ship.py`, `agent-runner/tests/test_ship.py`, `backend/migrations/versions/0009_task_ship_state.py`, `backend/tests/test_ship.py`, `frontend/src/components/ShipBadge.tsx`
- Modify: `github_sync.py`, `main.py`, `task_executor.py` (stop calling `publish` at submit), `workspace_manager.py` (`push_commit`), `api_client.py`, `config.py`, `backend/app/models/tasks.py`, `schemas/tasks.py`, `task_service.py`, `api/{tasks,runner}.py`, `presenters.py`, `test_authorization_matrix.py`, `TasksPage.tsx`, `docs/SECURITY.md`, `docs/RUNNER_SETUP.md`, `runner.example.toml`

**Interfaces:**
- Produces (backend): `Task.ship_state: str` (`none|pending|shipping|shipped|failed`, default `none`), `ship_reason: str|None`, `ship_attempted_at`, `shipped_sha: str|None`, `ship_runner_id: str|None`, `approved_by_kind: str|None` (`human|agent`). Routes: `GET /runner/ship-queue -> list[ShipItem]` (agent-only; items `{task_id, project_id, repository_url, target_branch, branch, git_commit, approved_by_kind}` filtered to tasks assigned to the calling agent whose `verification.runner_id` matches), `POST /tasks/{id}/ship/claim` (assignee; atomic `pending→shipping`, 409 otherwise), `POST /tasks/{id}/ship` (assignee; body `{outcome: "shipped"|"failed", reason?, pull_request?, shipped_sha?}`), `POST /tasks/{id}/ship/retry` (human with review rights; `failed→pending`), `POST /tasks/{id}/ship/cancel` (human; only while `pending`, back to `none`; refused with 409 once `shipping`).
- Produces (runner): `def ship_task(item: dict) -> dict` in `ship.py`; `ProjectConfig.allow_agent_ship` already added in Task 2; `GitHubSync.merge(repo, number, expected_head, cwd)` unchanged signature.

- [ ] **Step 1: Failing backend tests (`test_ship.py`):** human approve sets `ship_state=pending` when `project.target_branch` is set and `none` when null; `test_agent_approve_requires_passed_verification_on_commit` (agent approve with failed, error, `not_configured`, missing or stale verification raises `PermissionDenied`); `test_agent_cannot_override`; `test_agent_approve_target_main_refused`; `test_approved_by_kind_recorded`; `test_claim_is_atomic` (second claim 409); `test_cancel_only_while_pending`; `test_retry_only_from_failed`; `test_dependents_released_on_shipped_not_on_approve` (for projects with a target branch; unchanged for `none`); every new route in `PROBES`, audit rows `task.ship_claimed`, `task.shipped`, `task.ship_failed`, `task.ship_retried`, `task.ship_cancelled`.
- [ ] **Step 2: Run; expected FAIL.**
- [ ] **Step 3: Implement migration `0009`, model fields, service functions and routes above; `approve_task` sets `approved_by_kind` and `ship_state`; agent approval additionally requires `gate_reasons == []` and `verification.status == "passed"` and `verification.commit == git_commit`.**
- [ ] **Step 4: Failing runner tests (`test_ship.py`, using the bare-repo + `FakeGh` harness):** `test_refuses_main_even_if_allowed`; `test_refuses_target_not_in_allowlist`; `test_pushes_approved_commit_not_branch_tip` (branch moved after approval); `test_pr_base_is_explicit`; `test_rereads_base_and_head_before_merge` (mismatch aborts); `test_only_merges_pr_it_created`; `test_merge_pinned_to_approved_commit`; `test_already_merged_reports_shipped` (Review Focus 4); `test_ci_failing_reports_failed`; `test_ci_pending_waits_then_times_out_to_failed`; `test_no_checks_merges_immediately`; `test_transient_error_retries_with_backoff_definite_refusal_does_not`; `test_agent_approved_requires_local_verification_record_and_allow_agent_ship`; `test_target_moved_reverifies_merge_result` (Review Focus 5); `test_pr_body_strips_mentions`; `test_gh_output_byte_capped`; `test_subprocess_env_is_allowlisted`.
- [ ] **Step 5: Implement `ship_task` and `Runner.ship_approved()`:** called at the start of every `run_once` before claiming work (throttled 5 s, one task at a time per target branch); claims via the API, validates target (`check_target`), runs steps in order push `<commit>:refs/heads/cb/<task12>` (explicit refspec, never force, `--no-verify`), `pr create --base=<target>`, CI wait (poll `read_checks`, configurable `ship_ci_wait_seconds`, default 600), merge, report. Always report the outcome through `POST /tasks/{id}/ship`; use `ship_attempted_at` heartbeat so a crashed runner shows as stuck. Replace the allow-copy of `os.environ` in `_gh`/`_git` with an allowlist.
- [ ] **Step 6: Frontend:** `ShipBadge` states "Approved — waiting for runner", "Shipping…", "Shipped to `<target>` (PR link, merged sha)", "Ship failed: reason", "Runner offline"; **Retry ship** and **Cancel ship** buttons; warning when the target is not in the runner's reported `allowed_target_branches`; tests for each state.
- [ ] **Step 7: Docs:** update `docs/SECURITY.md` (humans-only approval statement, runner now executes repo code via `verify_command`, `allow_agent_ship`, residual risks from spec §12), `docs/RUNNER_SETUP.md`, and `runner.example.toml` (`verify_command`, `allowed_target_branches`, `allow_agent_ship`).
- [ ] **Step 8: Run all suites. Expected: pass.**
- [ ] **Step 9: Commit** `feat: ship approved tasks to the target branch`.

### Task 5: Submit a branch (intake)

**Files:**
- Create: `backend/migrations/versions/0010_task_intake_branch.py`, `backend/tests/test_intake.py`, `agent-runner/tests/test_intake.py`, a "Submit a branch" dialog component
- Modify: `models/tasks.py`, `schemas/{tasks,runner}.py`, `api/projects.py` (or `tasks.py`), `task_service.py`, `runner_service.py`, `test_authorization_matrix.py`, `workspace_manager.py`, `task_executor.py`, `TasksPage.tsx`, mock data

**Interfaces:**
- Produces: `Task.intake_branch: str | None`; `POST /projects/{project_id}/intake` body `{branch: str, agent_id: UUID, note: str = ""}` -> `TaskOut` (human workspace member only; assignee = `agent_id`, which must be an agent in the project; max 5 open intake tasks per project, 409 beyond); job payload gains `intake_branch`; runner `def checkout_intake(self, project: ProjectConfig, task_id: str, branch: str) -> Workspace` in `workspace_manager.py` (fetches `refs/heads/<branch>:refs/remotes/cb-intake/<task12>` from the checkout's own `origin` using `--` and an explicit refspec, creates a throwaway worktree on local branch `intake/<task12>`).

- [ ] **Step 1: Failing backend tests:** `test_intake_rejects_bad_branch_names` (Review Focus 1), `test_intake_requires_human_member`, `test_intake_agent_must_be_in_project`, `test_intake_cap_5`, `test_intake_task_assigned_to_runner_agent_and_created_by_human`, `test_reviewer_must_differ_from_runner_agent`, route in `PROBES`, audit row `task.intake_created`.
- [ ] **Step 2: Failing runner tests:** `test_intake_branch_not_on_origin_fails_fast_with_push_first`, `test_intake_never_pushes_under_submitted_name`, `test_intake_skips_claude_and_runs_verification_then_submits`, `test_intake_branch_collision_uses_generated_local_name`, `test_intake_already_merged_or_empty_diff_fails_with_clear_message`, `test_intake_fetches_only_from_origin_of_checkout`.
- [ ] **Step 3: Implement migration, validation (`git check-ref-format`-equivalent in the schema), service, route, runner path (branch in `TaskExecutor._run` after workspace preparation: skip the coding executor, record `git_commit`/diff, run verification, submit), and the dashboard dialog.**
- [ ] **Step 4: Run all suites. Expected: pass.**
- [ ] **Step 5: Commit** `feat: submit an existing branch for verification and review`.

### Task 6 (optional, only if the team still wants it): auto-reviewer and MCP/CLI intake

- [ ] **Step 1:** Confirm with the user before starting. If yes: notify the project's reviewer agent from `submit_result` (reuse `_notify`), add a project "reviewer agent" setting, and expose intake through an MCP tool and a runner CLI command, each with probes and audit rows, in the same TDD pattern as Task 5.
- [ ] **Step 2:** Run all suites; expected pass; commit `feat: auto-reviewer trigger and intake tools`.

---

## Self-Review

- **Spec coverage:** §5 flows (Tasks 3–5), §5 gate rules (Task 3), §6 reviewer conditions plus `allow_agent_ship` (Tasks 2, 4), §7 security items (target validation Task 2; verify sandbox Task 3; merge pinning, base/head re-read, runner-created PRs only, env allowlist, no `pr review --approve`, mention stripping, output cap Task 4; intake validation and caps Task 5), §8 ship state, retries, queueing, dependents, UI (Task 4), §9 config split (Tasks 2–4), §10 order (Tasks 1–6), §13 calls (Tasks 3–5), docs (Task 4).
- **Deviations from the spec, to confirm:**
  - `target_branch` is nullable with null meaning "shipping off" instead of defaulting to `dev`, so existing projects keep today's local-only approval; the UI suggests `dev`.
  - Approval moves a task to `COMPLETED` (terminal), so "reject while pending" in spec §13 becomes a human **Cancel ship** action (only while `pending`), not a reject.
  - The server cannot see whether a runner opted in, so approved tasks in a project with a target branch show "waiting for runner" until claimed; Cancel ship is the exit.
  - `github_merge_on_approve` is kept in `ProjectConfig` as a local ship switch: a runner ships only when `github = true`, `github_merge_on_approve = true`, and the target is allowlisted.
- **Type consistency:** `verification` dict keys, `ship_state` values and route names are used identically in Tasks 3–5; `allow_agent_ship` and `allowed_target_branches` are defined in Task 2 and consumed in Task 4.
- **Proportion:** the plan lists signatures, tests and spec values only; bodies are left to the implementer.
