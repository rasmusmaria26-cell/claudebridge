import re
import uuid
from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field, field_validator

from app.models.enums import ProjectStatus

_REPO_URL = re.compile(
    r"^(https?://[^\s<>\"']+|ssh://[^\s<>\"']+|git@[A-Za-z0-9.\-]+:[^\s<>\"']+)$"
)


class ProjectCreateRequest(BaseModel):
    workspace_id: uuid.UUID
    name: str = Field(min_length=1, max_length=160)
    description: str | None = Field(default=None, max_length=5000)
    repository_url: str | None = Field(default=None, max_length=500)

    @field_validator("repository_url")
    @classmethod
    def _safe_repo_url(cls, v: str | None) -> str | None:
        if v is None or v == "":
            return None
        if not _REPO_URL.match(v):
            raise ValueError("repository_url must be an http(s), ssh or git@host:path URL")
        return v


class ProjectOut(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    name: str
    description: str | None
    repository_url: str | None
    status: ProjectStatus
    created_at: datetime

    model_config = {"from_attributes": True}


class ProjectAgentAddRequest(BaseModel):
    agent_id: uuid.UUID
    permissions: dict[str, Any] = Field(default_factory=dict)
