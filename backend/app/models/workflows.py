import uuid
from datetime import datetime
from decimal import Decimal

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.database.base import Base, created_ts, enum_col, tstz, updated_ts, uuid_pk
from app.models.enums import FailurePolicy, StepStatus, WorkflowStatus


class Workflow(Base):
    """A persisted multi-step plan. The orchestration engine advances it deterministically;
    all state lives here so it survives restarts."""

    __tablename__ = "workflows"
    __table_args__ = (
        CheckConstraint("budget_usd IS NULL OR budget_usd >= 0", name="budget_non_negative"),
        CheckConstraint("spent_usd >= 0", name="spent_non_negative"),
        Index("ix_workflows_workspace_id_status", "workspace_id", "status"),
        Index("ix_workflows_project_id_status", "project_id", "status"),
    )

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE")
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE")
    )
    name: Mapped[str] = mapped_column(String(200))
    description: Mapped[str | None] = mapped_column(Text)
    status: Mapped[WorkflowStatus] = enum_col(
        WorkflowStatus, "workflow_status", WorkflowStatus.DRAFT
    )
    on_failure: Mapped[FailurePolicy] = enum_col(
        FailurePolicy, "failure_policy", FailurePolicy.FAIL_FAST
    )
    # When true the engine approves submitted tasks itself; otherwise a reviewer must.
    auto_approve: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    budget_usd: Mapped[Decimal | None] = mapped_column(Numeric(10, 2))
    spent_usd: Mapped[Decimal] = mapped_column(Numeric(12, 4), default=0, server_default="0")
    status_reason: Mapped[str | None] = mapped_column(Text)
    created_by_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )
    created_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )
    created_at: Mapped[created_ts]
    updated_at: Mapped[updated_ts]
    started_at: Mapped[datetime | None] = tstz()
    completed_at: Mapped[datetime | None] = tstz()


class WorkflowStep(Base):
    __tablename__ = "workflow_steps"
    __table_args__ = (
        UniqueConstraint("workflow_id", "key"),
        CheckConstraint("position >= 0", name="position_non_negative"),
        Index("uq_workflow_steps_task_id", "task_id", unique=True),
    )

    id: Mapped[uuid_pk]
    workflow_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workflows.id", ondelete="CASCADE"), index=True
    )
    key: Mapped[str] = mapped_column(String(64))
    position: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    title: Mapped[str] = mapped_column(String(300))
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    acceptance_criteria: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    depends_on: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")  # step keys
    assigned_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )
    requires_approval: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    status: Mapped[StepStatus] = enum_col(StepStatus, "step_status", StepStatus.WAITING)
    status_reason: Mapped[str | None] = mapped_column(Text)
    task_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tasks.id", ondelete="SET NULL")
    )
    approval_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("approvals.id", ondelete="SET NULL")
    )
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=1800, server_default="1800")
    max_turns: Mapped[int] = mapped_column(Integer, default=20, server_default="20")
    max_budget_usd: Mapped[Decimal | None] = mapped_column(Numeric(10, 2))
    max_retries: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    created_at: Mapped[created_ts]
    updated_at: Mapped[updated_ts]
