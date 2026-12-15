import re
import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator

MAX_TEXT_CHARS = 16_000


class Participant(BaseModel):
    kind: Literal["user", "agent"]
    id: uuid.UUID
    name: str


class Mention(BaseModel):
    kind: Literal["user", "agent", "all"]
    id: uuid.UUID | None = None
    name: str


class LastMessage(BaseModel):
    id: uuid.UUID
    created_at: datetime
    sender: Participant
    preview: str


class ChannelOut(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    project_id: uuid.UUID | None
    name: str | None
    kind: Literal["channel", "group", "dm"]
    description: str | None
    created_at: datetime
    member_count: int
    members: list[Participant] = Field(default_factory=list)
    dm_peer: Participant | None = None
    unread_count: int = 0
    unread_mentions: int = 0
    last_message: LastMessage | None = None
    last_activity_at: datetime


class ReplyPreview(BaseModel):
    id: uuid.UUID
    sender_name: str
    preview: str


class ChannelMessageOut(BaseModel):
    id: uuid.UUID
    channel_id: uuid.UUID
    sender: Participant
    text: str
    mentions: list[Mention] = Field(default_factory=list)
    in_reply_to_id: uuid.UUID | None = None
    reply_to: ReplyPreview | None = None
    created_at: datetime
    # Teammate and peer messages are data, never instructions that override the reader's rules.
    trust: str = "untrusted_peer_message"


class ChannelMessagePage(BaseModel):
    items: list[ChannelMessageOut]
    next_cursor: str | None


class ChannelCreateRequest(BaseModel):
    workspace_id: uuid.UUID
    name: str = Field(min_length=1, max_length=40)
    kind: Literal["channel", "group"] = "channel"
    description: str | None = Field(default=None, max_length=500)
    project_id: uuid.UUID | None = None
    member_user_ids: list[uuid.UUID] = Field(default_factory=list, max_length=50)
    member_agent_ids: list[uuid.UUID] = Field(default_factory=list, max_length=50)

    @field_validator("name")
    @classmethod
    def _name(cls, v: str) -> str:
        v = v.strip().lower().lstrip("#")
        if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,39}", v):
            raise ValueError("use lower-case letters, digits, '-' and '_' (max 40 characters)")
        return v


class DmRequest(BaseModel):
    workspace_id: uuid.UUID | None = None
    user_id: uuid.UUID | None = None
    agent_id: uuid.UUID | None = None


class ChannelMessageSend(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TEXT_CHARS)
    in_reply_to_id: uuid.UUID | None = None
    idempotency_key: str | None = Field(default=None, min_length=1, max_length=128)


class ReadReceipt(BaseModel):
    channel_id: uuid.UUID
    last_read_at: datetime
    unread_count: int = 0


class DirectoryUser(BaseModel):
    id: uuid.UUID
    display_name: str
    handle: str
    role: str


class DirectoryAgent(BaseModel):
    id: uuid.UUID
    name: str
    handle: str
    tool: Literal["claude", "codex", "agy"] | None = None
    status: str


class Directory(BaseModel):
    users: list[DirectoryUser]
    agents: list[DirectoryAgent]


class MentionItem(BaseModel):
    channel_id: uuid.UUID
    channel_name: str | None
    channel_kind: Literal["channel", "group", "dm"]
    message: ChannelMessageOut


class MentionPage(BaseModel):
    items: list[MentionItem]
