import uuid
from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field

from app.models.enums import AgentStatus


class AgentRegisterRequest(BaseModel):
    workspace_id: uuid.UUID
    name: str = Field(min_length=1, max_length=120)
    role: str = Field(default="developer", min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=2000)
    capabilities: dict[str, Any] = Field(default_factory=dict)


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
