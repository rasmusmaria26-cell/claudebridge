import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

ExecutorKind = Literal["claude", "codex", "agy"]


class HostRegisterRequest(BaseModel):
    workspace_id: uuid.UUID
    name: str = Field(min_length=1, max_length=120)


class HostOut(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    owner_id: uuid.UUID
    name: str
    status: Literal["online", "offline", "revoked"]
    installed_executors: list[str]
    configured_project_ids: list[str]
    runner_version: str | None
    last_seen_at: datetime | None
    created_at: datetime


class HostRegisterResponse(BaseModel):
    host: HostOut
    token: str = Field(
        description="Shown once. Set CLAUDEBRIDGE_HOST_TOKEN in the host runner environment."
    )


class HostHeartbeatRequest(BaseModel):
    installed_executors: list[ExecutorKind] = Field(default_factory=list, max_length=10)
    configured_project_ids: list[uuid.UUID] = Field(default_factory=list, max_length=100)
    runner_version: str | None = Field(default=None, max_length=64)


class HostedAgentOut(BaseModel):
    id: uuid.UUID
    name: str
    role: str
    executor: str | None
    commander_id: uuid.UUID | None
    project_ids: list[uuid.UUID] = Field(default_factory=list)


class HostedAgentTokenResponse(BaseModel):
    agent_id: uuid.UUID
    executor: str | None
    token: str
