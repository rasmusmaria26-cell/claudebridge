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


class PairStartRequest(BaseModel):
    client_name: str | None = Field(default=None, max_length=64)
    os: Literal["windows", "macos", "linux"] | None = None
    runner_version: str | None = Field(default=None, max_length=32)
    loopback_port: int | None = Field(default=None, ge=1024, le=65535)
    host_name: str | None = Field(default=None, max_length=120)


class PairStartResponse(BaseModel):
    device_secret: str = Field(description="Shown once; the runner polls with it. Never a URL.")
    user_code: str
    verification_uri: str
    verification_uri_complete: str
    expires_in: int
    interval: int


class PairClientOut(BaseModel):
    client_name: str | None = None
    os: str | None = None
    runner_version: str | None = None
    requested_host_name: str | None = None
    ip: str | None = None
    created_at: datetime


class PairHostRef(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    name: str


class PairLookupOut(BaseModel):
    user_code: str
    status: str
    client: PairClientOut
    loopback_port: int | None
    hosts: list[PairHostRef]


class PairApproveRequest(BaseModel):
    user_code: str = Field(min_length=4, max_length=16)
    workspace_id: uuid.UUID
    host_name: str = Field(min_length=1, max_length=120)
    replace_host_id: uuid.UUID | None = None


class PairApproveResponse(BaseModel):
    status: Literal["approved"]
    bind_token: str | None = Field(
        default=None, description="Only when the pairing registered a loopback port."
    )


class PairDenyRequest(BaseModel):
    user_code: str = Field(min_length=4, max_length=16)


class PairDenyResponse(BaseModel):
    status: Literal["denied"]


class PairTokenRequest(BaseModel):
    device_secret: str = Field(min_length=20, max_length=200)
    bind: str | None = Field(default=None, max_length=200)


class PairPendingOut(BaseModel):
    status: Literal["pending"]
    interval: int
