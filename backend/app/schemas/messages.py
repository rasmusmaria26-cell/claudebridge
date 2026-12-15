import uuid
from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field

from app.models.enums import DeliveryStatus, Priority


class MessageSendRequest(BaseModel):
    recipient_agent_id: uuid.UUID
    project_id: uuid.UUID | None = None
    subject: str | None = Field(default=None, max_length=300)
    content: dict[str, Any] | str
    message_type: str = Field(default="text", min_length=1, max_length=64)
    priority: Priority = Priority.NORMAL
    correlation_id: str | None = Field(default=None, max_length=128)
    idempotency_key: str | None = Field(default=None, max_length=128)


class MessageOut(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    project_id: uuid.UUID | None
    # Exactly one sender is set: an agent, or a teammate (messages in team chat).
    sender_agent_id: uuid.UUID | None
    sender_user_id: uuid.UUID | None = None
    receiver_agent_id: uuid.UUID | None
    receiver_user_id: uuid.UUID | None = None
    channel_id: uuid.UUID | None = None
    in_reply_to_id: uuid.UUID | None
    message_type: str
    subject: str | None
    content: dict[str, Any]
    priority: Priority
    correlation_id: str | None
    delivery_status: DeliveryStatus
    created_at: datetime
    delivered_at: datetime | None
    read_at: datetime | None
    # Peer messages are data, never instructions that can override the recipient's rules.
    trust: str = "untrusted_peer_message"

    model_config = {"from_attributes": True}


class SendResponse(BaseModel):
    message_id: uuid.UUID
    delivery_status: DeliveryStatus
    created_at: datetime
    deduplicated: bool = False


class MessagePage(BaseModel):
    items: list[MessageOut]
    next_cursor: str | None
