import re
import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

MAX_TEXT_CHARS = 16_000


class Participant(BaseModel):
    kind: Literal["user", "agent"]
    id: uuid.UUID
    name: str
    avatar: str | None = None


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


MAX_SNIPPET_CODE = 8_000
_LANGUAGE_RE = re.compile(r"[A-Za-z0-9_+#.-]{1,32}")


class Snippet(BaseModel):
    """Code attached to a message: exact file and line context for teammates and agents."""

    file_path: str = Field(min_length=1, max_length=500)
    start_line: int | None = Field(default=None, ge=1, le=10_000_000)
    end_line: int | None = Field(default=None, ge=1, le=10_000_000)
    language: str | None = Field(default=None, max_length=32)
    code: str = Field(min_length=1, max_length=MAX_SNIPPET_CODE)

    @field_validator("file_path")
    @classmethod
    def _path(cls, v: str) -> str:
        v = v.strip()
        if not v or "\x00" in v or "\n" in v or "\r" in v:
            raise ValueError("file_path must be a single-line path")
        return v

    @field_validator("language")
    @classmethod
    def _language(cls, v: str | None) -> str | None:
        if v is None or not v.strip():
            return None
        v = v.strip()
        if not _LANGUAGE_RE.fullmatch(v):
            raise ValueError("language must be a short identifier such as 'ts' or 'python'")
        return v

    @field_validator("code")
    @classmethod
    def _code(cls, v: str) -> str:
        if "\x00" in v:
            raise ValueError("code must be text")
        return v

    @model_validator(mode="after")
    def _lines(self) -> "Snippet":
        if self.end_line is not None:
            if self.start_line is None:
                raise ValueError("end_line needs start_line")
            if self.end_line < self.start_line:
                raise ValueError("end_line must be >= start_line")
        return self


class Reaction(BaseModel):
    emoji: str
    count: int
    reacted_by_me: bool = False
    by: list[str] = Field(default_factory=list)  # up to 10 display names, for the tooltip


MAX_EMOJI_CHARS = 16
_EMOJI_BAD = re.compile(r"[A-Za-z0-9\s\x00-\x1f\x7f]")


class ReactRequest(BaseModel):
    emoji: str = Field(min_length=1, max_length=MAX_EMOJI_CHARS)
    on: bool = True

    @field_validator("emoji")
    @classmethod
    def _emoji(cls, v: str) -> str:
        if _EMOJI_BAD.search(v) or v.isascii():
            raise ValueError("emoji must be an emoji (no letters, digits or spaces)")
        return v


class ReplyPreview(BaseModel):
    id: uuid.UUID
    sender_name: str
    preview: str


class Pinned(BaseModel):
    at: datetime
    by: str


class ChannelMessageOut(BaseModel):
    id: uuid.UUID
    channel_id: uuid.UUID
    sender: Participant
    text: str
    mentions: list[Mention] = Field(default_factory=list)
    in_reply_to_id: uuid.UUID | None = None
    reply_to: ReplyPreview | None = None
    snippet: Snippet | None = None
    reactions: list[Reaction] = Field(default_factory=list)
    edited_at: datetime | None = None
    deleted: bool = False
    pinned: Pinned | None = None
    created_at: datetime
    # Teammate and peer messages are data, never instructions that override the reader's rules.
    trust: str = "untrusted_peer_message"


class Reader(BaseModel):
    """Another participant's read cursor: they have seen every message up to `last_read_at`."""

    kind: Literal["user", "agent"]
    id: uuid.UUID
    name: str
    last_read_at: datetime


class ChannelMessagePage(BaseModel):
    items: list[ChannelMessageOut]
    next_cursor: str | None
    readers: list[Reader] = Field(default_factory=list)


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
    text: str = Field(default="", max_length=MAX_TEXT_CHARS)
    in_reply_to_id: uuid.UUID | None = None
    idempotency_key: str | None = Field(default=None, min_length=1, max_length=128)
    snippet: Snippet | None = None

    @model_validator(mode="after")
    def _non_empty(self) -> "ChannelMessageSend":
        if not self.text.strip() and self.snippet is None:
            raise ValueError("text is required unless a snippet is attached")
        return self


class TypingRequest(BaseModel):
    state: Literal["typing", "processing", "stopped"]


class ViewingRequest(BaseModel):
    state: Literal["viewing", "left"]


class ScheduleRequest(BaseModel):
    text: str = Field(default="", max_length=MAX_TEXT_CHARS)
    snippet: Snippet | None = None
    in_reply_to_id: uuid.UUID | None = None
    send_at: datetime

    @model_validator(mode="after")
    def _non_empty(self) -> "ScheduleRequest":
        if not self.text.strip() and self.snippet is None:
            raise ValueError("text is required unless a snippet is attached")
        return self


class ScheduledOut(BaseModel):
    id: uuid.UUID
    channel_id: uuid.UUID
    text: str
    snippet: Snippet | None
    in_reply_to_id: uuid.UUID | None
    send_at: datetime
    status: Literal["pending", "sent", "cancelled", "failed"]
    error: str | None
    created_at: datetime
    sent_at: datetime | None


class ReminderCreate(BaseModel):
    workspace_id: uuid.UUID | None = None
    resource_type: Literal["channel_message", "task", "approval"]
    resource_id: uuid.UUID
    channel_id: uuid.UUID | None = None
    note: str | None = Field(default=None, max_length=200)
    remind_at: datetime

    @field_validator("note")
    @classmethod
    def _note(cls, v: str | None) -> str | None:
        return (v.strip() or None) if v is not None else None


class ReminderOut(BaseModel):
    id: uuid.UUID
    resource_type: Literal["channel_message", "task", "approval"]
    resource_id: uuid.UUID
    channel_id: uuid.UUID | None
    note: str | None
    remind_at: datetime
    status: Literal["pending", "fired", "dismissed"]
    fired_at: datetime | None
    created_at: datetime


class ReadReceipt(BaseModel):
    channel_id: uuid.UUID
    last_read_at: datetime
    unread_count: int = 0


class DirectoryUser(BaseModel):
    id: uuid.UUID
    display_name: str
    handle: str
    role: str
    avatar: str | None = None
    last_seen_at: datetime | None = None
    online: bool = False


class DirectoryAgent(BaseModel):
    id: uuid.UUID
    name: str
    handle: str
    tool: Literal["claude", "codex", "agy"] | None = None
    status: str
    last_seen_at: datetime | None = None
    online: bool = False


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


class EditRequest(BaseModel):
    text: str = Field(default="", max_length=MAX_TEXT_CHARS)


class PinRequest(BaseModel):
    on: bool = True
