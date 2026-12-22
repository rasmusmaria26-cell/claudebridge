import uuid
from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field

from app.models.enums import AgentStatus
from app.schemas.hosts import ExecutorKind


class AgentRegisterRequest(BaseModel):
    workspace_id: uuid.UUID
    name: str = Field(min_length=1, max_length=120)
    role: str = Field(default="developer", min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=2000)
    capabilities: dict[str, Any] = Field(default_factory=dict)
    commander_id: uuid.UUID | None = Field(
        default=None, description="The agent that directs this one; omit for the lead of a unit."
    )
    executor: ExecutorKind | None = None
    host_id: uuid.UUID | None = None


class CommanderUpdateRequest(BaseModel):
    commander_id: uuid.UUID | None = Field(
        description="The new commander, or null to make the agent its own commander."
    )


class CurrentTaskOut(BaseModel):
    id: uuid.UUID
    title: str
    status: str


class AgentOut(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    name: str
    role: str
    description: str | None
    capabilities: dict[str, Any]
    commander_id: uuid.UUID | None = None
    host_id: uuid.UUID | None = None
    executor: str | None = None
    owner_id: uuid.UUID | None = None
    owner_name: str | None = (
        None  # the owner's display name (never their email); list endpoints fill it
    )
    status: AgentStatus  # effective: 'offline' once heartbeats stop
    last_seen_at: datetime | None
    runner_version: str | None
    runner_health: dict[str, Any]
    current_task: CurrentTaskOut | None = None


class AgentRegisterResponse(BaseModel):
    agent: AgentOut
    token: str = Field(
        description="Shown once. Store it in the runner config; it cannot be retrieved."
    )


class HeartbeatRequest(BaseModel):
    status: AgentStatus = AgentStatus.ONLINE
    runner_version: str | None = Field(default=None, max_length=64)
    health: dict[str, Any] = Field(default_factory=dict)


class StatusUpdateRequest(BaseModel):
    status: AgentStatus


class RevokeResponse(BaseModel):
    revoked: int


class SyncRequest(BaseModel):
    """One round-trip for an interactive Claude Code hook: presence plus pending work."""

    status: AgentStatus = AgentStatus.ONLINE
    runner_version: str | None = Field(default=None, max_length=64)
    health: dict[str, Any] = Field(default_factory=lambda: {"mode": "interactive_hook"})
    # False -> presence only (throttled PostToolUse calls): nothing is fetched or delivered.
    include_pending: bool = True
    # True -> new_messages carries every unread message, not only the newly queued ones.
    all_unread: bool = False
    limit: int = Field(default=20, ge=1, le=50)


class TaskBriefOut(BaseModel):
    id: uuid.UUID
    title: str
    status: str
    priority: str
    project_id: uuid.UUID
    # Assigned work is an instruction from an authorized delegator.
    trust: str = "authorized_task_instruction"


class SyncResponse(BaseModel):
    status: AgentStatus
    heartbeat_at: datetime | None
    # None when include_pending=false (not computed).
    unread_count: int | None = None
    new_messages: list["MessageOut"] = Field(default_factory=list)
    tasks: list[TaskBriefOut] = Field(default_factory=list)
    # Team-chat @mentions and DMs, each shown once (per-agent cursor).
    new_mentions: list["MentionItem"] = Field(default_factory=list)


from app.schemas.channels import MentionItem  # noqa: E402
from app.schemas.messages import MessageOut  # noqa: E402

SyncResponse.model_rebuild()
