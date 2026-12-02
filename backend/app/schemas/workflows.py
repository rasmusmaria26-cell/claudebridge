import re
import uuid
from datetime import datetime
from decimal import Decimal
from typing import Any

from pydantic import BaseModel, Field, field_validator

from app.models.enums import (
    ApprovalStatus,
    FailurePolicy,
    RiskLevel,
    StepStatus,
    TaskStatus,
    WorkflowStatus,
)

_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_\-]{0,63}$")


class StepDef(BaseModel):
    key: str = Field(description="Unique within the workflow: lowercase letters, digits, - and _")
    title: str = Field(min_length=1, max_length=300)
    description: str = Field(default="", max_length=50_000)
    acceptance_criteria: list[str | dict[str, Any]] = Field(default_factory=list, max_length=50)
    depends_on: list[str] = Field(default_factory=list, max_length=50)
    assigned_agent_id: uuid.UUID | None = None
    requires_approval: bool = False
    timeout_seconds: int = Field(default=1800, ge=10, le=86_400)
    max_turns: int = Field(default=20, ge=1, le=200)
    max_budget_usd: Decimal | None = Field(default=None, ge=0, le=10_000, decimal_places=2)
    max_retries: int = Field(default=0, ge=0, le=10)

    @field_validator("key")
    @classmethod
    def _key(cls, v: str) -> str:
        if not _KEY_RE.match(v):
            raise ValueError("key must match [a-z0-9][a-z0-9_-]{0,63}")
        return v


class WorkflowCreateRequest(BaseModel):
    project_id: uuid.UUID
    name: str = Field(min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=5000)
    steps: list[StepDef] = Field(min_length=1, max_length=50)
    sequential: bool = Field(
        default=False, description="Each step additionally depends on the step before it"
    )
    on_failure: FailurePolicy = FailurePolicy.FAIL_FAST
    auto_approve: bool = False
    budget_usd: Decimal | None = Field(default=None, ge=0, le=100_000, decimal_places=2)
    execute: bool = Field(default=False, description="Start immediately after creating")


class WorkflowCancelRequest(BaseModel):
    reason: str | None = Field(default=None, max_length=2000)


class WorkflowResumeRequest(BaseModel):
    budget_usd: Decimal | None = Field(default=None, ge=0, le=100_000, decimal_places=2)


class StepOut(BaseModel):
    id: uuid.UUID
    key: str
    position: int
    title: str
    depends_on: list[str]
    assigned_agent_id: uuid.UUID | None
    requires_approval: bool
    status: StepStatus
    status_reason: str | None
    task_id: uuid.UUID | None
    task_status: TaskStatus | None = None
    approval_id: uuid.UUID | None
    approval_status: ApprovalStatus | None = None
    max_retries: int
    max_budget_usd: Decimal | None


class WorkflowOut(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    project_id: uuid.UUID
    name: str
    description: str | None
    status: WorkflowStatus
    status_reason: str | None
    on_failure: FailurePolicy
    auto_approve: bool
    budget_usd: Decimal | None
    spent_usd: Decimal
    created_by_agent_id: uuid.UUID | None
    created_by_user_id: uuid.UUID | None
    created_at: datetime
    started_at: datetime | None
    completed_at: datetime | None

    model_config = {"from_attributes": True}


class WorkflowDetail(WorkflowOut):
    steps: list[StepOut]
    progress: dict[str, int]


class WorkflowList(BaseModel):
    items: list[WorkflowOut]


class ApprovalRequest(BaseModel):
    action_type: str = Field(min_length=1, max_length=100)
    action_details: dict[str, Any] = Field(default_factory=dict)
    risk_level: RiskLevel = RiskLevel.MEDIUM
    task_id: uuid.UUID | None = None
    workspace_id: uuid.UUID | None = None  # users only; agents are pinned to their workspace


class ApprovalOut(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    task_id: uuid.UUID | None
    requested_by_agent_id: uuid.UUID | None
    action_type: str
    action_details: dict[str, Any]
    risk_level: RiskLevel
    status: ApprovalStatus
    reviewed_by_user_id: uuid.UUID | None
    created_at: datetime
    reviewed_at: datetime | None

    model_config = {"from_attributes": True}
