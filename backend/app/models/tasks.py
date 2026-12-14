import uuid
from datetime import datetime
from decimal import Decimal

from sqlalchemy import (
    CheckConstraint,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.database.base import Base, created_ts, enum_col, tstz, updated_ts, uuid_pk
from app.models.enums import Priority, RunnerJobStatus, TaskStatus


class Task(Base):
    __tablename__ = "tasks"
    __table_args__ = (
        CheckConstraint("retry_count >= 0 AND max_retries >= 0", name="retries_non_negative"),
        CheckConstraint("timeout_seconds > 0", name="timeout_positive"),
        CheckConstraint("max_turns > 0", name="max_turns_positive"),
        CheckConstraint(
            "max_budget_usd IS NULL OR max_budget_usd >= 0", name="budget_non_negative"
        ),
        Index("ix_tasks_project_id_status", "project_id", "status"),
        Index("ix_tasks_assigned_agent_id_status", "assigned_agent_id", "status"),
        # Idempotent creation: one key per creating agent.
        Index(
            "uq_tasks_created_by_agent_id_idempotency_key",
            "created_by_agent_id",
            "idempotency_key",
            unique=True,
            postgresql_where=text("idempotency_key IS NOT NULL"),
        ),
    )

    id: Mapped[uuid_pk]
    project_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE")
    )
    created_by_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )
    created_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )
    assigned_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )
    parent_task_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tasks.id", ondelete="SET NULL"), index=True
    )
    title: Mapped[str] = mapped_column(String(300))
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    acceptance_criteria: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    priority: Mapped[Priority] = enum_col(Priority, "task_priority", Priority.NORMAL)
    status: Mapped[TaskStatus] = enum_col(TaskStatus, "task_status", TaskStatus.PENDING)
    retry_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    max_retries: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=1800, server_default="1800")
    max_turns: Mapped[int] = mapped_column(Integer, default=20, server_default="20")
    max_budget_usd: Mapped[Decimal | None] = mapped_column(Numeric(10, 2))
    idempotency_key: Mapped[str | None] = mapped_column(String(128))
    created_at: Mapped[created_ts]
    updated_at: Mapped[updated_ts]
    started_at: Mapped[datetime | None] = tstz()
    completed_at: Mapped[datetime | None] = tstz()


class TaskDependency(Base):
    __tablename__ = "task_dependencies"
    __table_args__ = (
        UniqueConstraint("task_id", "depends_on_task_id"),
        CheckConstraint("task_id <> depends_on_task_id", name="no_self_dependency"),
    )

    id: Mapped[uuid_pk]
    task_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tasks.id", ondelete="CASCADE")
    )
    depends_on_task_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tasks.id", ondelete="CASCADE"), index=True
    )


class TaskEvent(Base):
    __tablename__ = "task_events"
    __table_args__ = (Index("ix_task_events_task_id_created_at", "task_id", "created_at"),)

    id: Mapped[uuid_pk]
    task_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tasks.id", ondelete="CASCADE")
    )
    agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )
    event_type: Mapped[str] = mapped_column(String(64))
    event_data: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    created_at: Mapped[created_ts]


class TaskResult(Base):
    __tablename__ = "task_results"

    id: Mapped[uuid_pk]
    task_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tasks.id", ondelete="CASCADE"), index=True
    )
    agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )
    result_summary: Mapped[str] = mapped_column(Text)
    artifacts: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    git_branch: Mapped[str | None] = mapped_column(String(255))
    git_commit: Mapped[str | None] = mapped_column(String(64))
    test_results: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    execution_metadata: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    # GitHub delivery, reported by the trusted runner (never by the agent's own submit call).
    # `ci_checks` is what CI says; `test_results` stays the agent's own claim.
    pull_request: Mapped[dict | None] = mapped_column(JSONB)
    ci_checks: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    ci_checked_at: Mapped[datetime | None] = tstz()
    ci_refresh_requested_at: Mapped[datetime | None] = tstz()
    submitted_at: Mapped[created_ts]


class RunnerJob(Base):
    __tablename__ = "runner_jobs"
    __table_args__ = (
        UniqueConstraint("task_id", "attempt_number"),
        # Prevents duplicate concurrent claims of one task at the database level.
        Index(
            "uq_runner_jobs_task_id_active",
            "task_id",
            unique=True,
            postgresql_where=text("status IN ('claimed', 'running')"),
        ),
        Index("ix_runner_jobs_agent_id_status", "agent_id", "status"),
    )

    id: Mapped[uuid_pk]
    agent_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="CASCADE")
    )
    task_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tasks.id", ondelete="CASCADE")
    )
    status: Mapped[RunnerJobStatus] = enum_col(
        RunnerJobStatus, "runner_job_status", RunnerJobStatus.CLAIMED
    )
    attempt_number: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    started_at: Mapped[created_ts]
    last_heartbeat_at: Mapped[datetime | None] = tstz()
    finished_at: Mapped[datetime | None] = tstz()
    exit_code: Mapped[int | None] = mapped_column(Integer)
    result_metadata: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
