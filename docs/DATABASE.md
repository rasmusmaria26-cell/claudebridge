# Database

PostgreSQL, SQLAlchemy 2.x models in `backend/app/models/`, Alembic migrations in `backend/migrations/`.
Apply with `cd backend && alembic upgrade head`. Tests build a separate `<db>_test` database from the migrations.

## Conventions
- UUID primary keys (`gen_random_uuid()` server default); all timestamps `timestamptz` (UTC).
- Enums are `VARCHAR` + CHECK constraint (not native PG enums) so values can change via normal migrations.
- JSONB for flexible payloads. Constraint/index names follow a naming convention (see `database/base.py`).

## Tables (18)
`users`, `workspaces`, `workspace_members`, `agents`, `agent_credentials`, `refresh_tokens`, `projects`,
`project_agents`, `messages`, `reminders`, `scheduled_messages`, `channels`, `channel_members`, `tasks`, `task_dependencies`, `task_events`, `task_results`, `runner_jobs`,
`memory`, `decisions`, `approvals`, `audit_logs`.

## Additions beyond the original spec (and why)
- `agent_credentials` / `refresh_tokens`: only SHA-256 hashes of tokens are stored; refresh tokens carry a
  `family_id` so replay of a rotated token revokes the whole chain.
- `messages.in_reply_to_id` (reply_to_message); `tasks.idempotency_key`, `tasks.updated_at`,
  `tasks.created_by_user_id` (dashboard-created tasks); `task_results.execution_metadata`;
  `runner_jobs.last_heartbeat_at` (stale job recovery); `approvals.risk_level`; `decisions.supersedes_id/decided_at`;
  `memory.created_by_user_id`, `version`, `is_current`, `supersedes_id` (versioned updates) and a generated
  `search_vector` (tsvector + GIN) for full-text search.

## Integrity guarantees enforced by the database
- `uq_runner_jobs_task_id_active`: at most one active (`claimed`/`running`) job per task (duplicate-claim guard).
- `uq_messages_sender_agent_id_idempotency_key` / `uq_tasks_created_by_agent_id_idempotency_key`: partial unique
  indexes, so retried sends/creates are deduplicated while NULL keys never conflict.
- CHECKs: no self-messages, no self-dependencies, positive timeouts/turns, non-negative budgets/retries,
  memory must have a creator.
