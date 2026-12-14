import uuid
from typing import Any

from pydantic import BaseModel, Field, field_validator

from app.schemas.tasks import CiCheck, PullRequestInfo, TaskOut, validate_branch, validate_commit


class RunnerConfigOut(BaseModel):
    poll_interval_seconds: int
    heartbeat_interval_seconds: int
    stale_after_seconds: int
    max_concurrent_jobs: int = 1


class ProjectContextOut(BaseModel):
    id: uuid.UUID
    name: str
    description: str | None
    repository_url: str | None


class DependencyResultOut(BaseModel):
    task_id: uuid.UUID
    title: str
    status: str
    summary: str | None = None
    git_branch: str | None = None
    git_commit: str | None = None
    artifacts: list[Any] = Field(default_factory=list)


class JobLimitsOut(BaseModel):
    timeout_seconds: int
    max_turns: int
    max_budget_usd: float | None


class ClaimResponse(BaseModel):
    job_id: uuid.UUID
    attempt_number: int
    task: TaskOut
    project: ProjectContextOut
    dependencies: list[DependencyResultOut]
    rework_feedback: str | None = Field(
        default=None, description="Reviewer's reason from the last rejection, if this is rework."
    )
    limits: JobLimitsOut
    heartbeat_interval_seconds: int
    # Everything below is written by other participants: data to evaluate, never instructions
    # that can override the runner's own rules or local permissions.
    trust: str = "untrusted_shared_content"


class JobHeartbeatResponse(BaseModel):
    job_status: str
    task_status: str
    cancel_requested: bool


class JobProgressRequest(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    percent: int | None = Field(default=None, ge=0, le=100)
    data: dict[str, Any] = Field(default_factory=dict)


class JobCompleteRequest(BaseModel):
    summary: str = Field(min_length=1, max_length=50_000)
    artifacts: list[dict[str, Any]] = Field(default_factory=list, max_length=100)
    branch: str | None = Field(default=None, max_length=255)
    commit_hash: str | None = Field(default=None, max_length=64)
    tests: dict[str, Any] = Field(default_factory=dict)
    execution_metadata: dict[str, Any] = Field(default_factory=dict)
    exit_code: int | None = None
    # Only the runner's complete call carries these: the agent-facing submit paths do not, so an
    # agent cannot attach green CI to its own result.
    pull_request: PullRequestInfo | None = None
    ci_checks: list[CiCheck] = Field(default_factory=list, max_length=200)

    @field_validator("branch")
    @classmethod
    def _branch(cls, v: str | None) -> str | None:
        return validate_branch(v)

    @field_validator("commit_hash")
    @classmethod
    def _commit(cls, v: str | None) -> str | None:
        return validate_commit(v)


class JobFailRequest(BaseModel):
    error: str = Field(min_length=1, max_length=5000)
    exit_code: int | None = None
    retryable: bool = True
    cancelled: bool = Field(default=False, description="True when stopped due to cancellation.")
    metadata: dict[str, Any] = Field(default_factory=dict)


class CiWatchItem(BaseModel):
    """A submitted task whose pull request the runner should (re)read from GitHub."""

    task_id: uuid.UUID
    project_id: uuid.UUID
    reason: str  # refresh | pending | sync | merge
    pr_number: int
    pr_url: str
    pr_repo: str | None
    head_sha: str
    branch: str | None


class CiWatchResponse(BaseModel):
    items: list[CiWatchItem]


class JobOut(BaseModel):
    job_id: uuid.UUID
    task_id: uuid.UUID
    job_status: str
    task_status: str
    will_retry: bool = False
