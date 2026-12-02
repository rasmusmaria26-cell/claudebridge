import uuid
from datetime import datetime

from sqlalchemy import CheckConstraint, ForeignKey, Index, String, text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.database.base import Base, created_ts, enum_col, tstz, uuid_pk
from app.models.enums import DeliveryStatus, Priority


class Message(Base):
    __tablename__ = "messages"
    __table_args__ = (
        CheckConstraint(
            "receiver_agent_id IS NULL OR sender_agent_id <> receiver_agent_id", name="no_self_send"
        ),
        # Duplicate-send protection: one idempotency key per sender.
        Index(
            "uq_messages_sender_agent_id_idempotency_key",
            "sender_agent_id",
            "idempotency_key",
            unique=True,
            postgresql_where=text("idempotency_key IS NOT NULL"),
        ),
        # Inbox lookup.
        Index(
            "ix_messages_receiver_status_created",
            "receiver_agent_id",
            "delivery_status",
            "created_at",
        ),
        Index("ix_messages_workspace_id_correlation_id", "workspace_id", "correlation_id"),
        Index("ix_messages_sender_agent_id_created_at", "sender_agent_id", "created_at"),
    )

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE")
    )
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), index=True
    )
    sender_agent_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="CASCADE")
    )
    receiver_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="CASCADE")
    )
    in_reply_to_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("messages.id", ondelete="SET NULL")
    )
    message_type: Mapped[str] = mapped_column(String(64), default="text", server_default="text")
    subject: Mapped[str | None] = mapped_column(String(300))
    content: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    priority: Mapped[Priority] = enum_col(Priority, "message_priority", Priority.NORMAL)
    correlation_id: Mapped[str | None] = mapped_column(String(128))
    idempotency_key: Mapped[str | None] = mapped_column(String(128))
    delivery_status: Mapped[DeliveryStatus] = enum_col(
        DeliveryStatus, "delivery_status", DeliveryStatus.QUEUED
    )
    created_at: Mapped[created_ts]
    delivered_at: Mapped[datetime | None] = tstz()
    read_at: Mapped[datetime | None] = tstz()
