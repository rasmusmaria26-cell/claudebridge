import uuid
from datetime import datetime

from sqlalchemy import CheckConstraint, ForeignKey, Index, String, Text, text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.database.base import Base, created_ts, enum_col, tstz, uuid_pk
from app.models.enums import DeliveryStatus, Priority

CHANNEL_KINDS = ("channel", "group", "dm")


class Channel(Base):
    """A team conversation: a public channel, a private group, or a 1:1 direct message."""

    __tablename__ = "channels"
    __table_args__ = (
        CheckConstraint("kind IN ('channel', 'group', 'dm')", name="kind"),
        CheckConstraint(
            "(kind = 'dm' AND name IS NULL AND dm_key IS NOT NULL)"
            " OR (kind <> 'dm' AND name IS NOT NULL AND dm_key IS NULL)",
            name="shape",
        ),
        # One channel/group per name in a workspace (DMs have no name).
        Index(
            "uq_channels_workspace_id_name",
            "workspace_id",
            "name",
            unique=True,
            postgresql_where=text("kind <> 'dm'"),
        ),
        # One DM per pair, even under concurrent "open DM" calls.
        Index(
            "uq_channels_workspace_id_dm_key",
            "workspace_id",
            "dm_key",
            unique=True,
            postgresql_where=text("kind = 'dm'"),
        ),
    )

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE"), index=True
    )
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), index=True
    )
    name: Mapped[str | None] = mapped_column(String(40))
    kind: Mapped[str] = mapped_column(String(16))
    description: Mapped[str | None] = mapped_column(Text)
    dm_key: Mapped[str | None] = mapped_column(String(100))
    created_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )
    created_by_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )
    created_at: Mapped[created_ts]


class ChannelMember(Base):
    """A participant (user or agent) of a channel, group or DM, with their read cursor.

    Membership defines who may see a group or DM. For public channels a row only holds the reader's
    cursor (created on first read) or marks an invitation; it never restricts access.
    """

    __tablename__ = "channel_members"
    __table_args__ = (
        CheckConstraint("num_nonnulls(user_id, agent_id) = 1", name="one_participant"),
        Index(
            "uq_channel_members_channel_id_user_id",
            "channel_id",
            "user_id",
            unique=True,
            postgresql_where=text("user_id IS NOT NULL"),
        ),
        Index(
            "uq_channel_members_channel_id_agent_id",
            "channel_id",
            "agent_id",
            unique=True,
            postgresql_where=text("agent_id IS NOT NULL"),
        ),
        Index("ix_channel_members_user_id", "user_id"),
        Index("ix_channel_members_agent_id", "agent_id"),
    )

    id: Mapped[uuid_pk]
    channel_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("channels.id", ondelete="CASCADE")
    )
    user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE")
    )
    agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="CASCADE")
    )
    last_read_at: Mapped[datetime | None] = tstz()
    created_at: Mapped[created_ts]


class Message(Base):
    __tablename__ = "messages"
    __table_args__ = (
        CheckConstraint(
            "receiver_agent_id IS NULL OR sender_agent_id <> receiver_agent_id", name="no_self_send"
        ),
        # Exactly one sender: a teammate or an agent.
        CheckConstraint("num_nonnulls(sender_user_id, sender_agent_id) = 1", name="one_sender"),
        # Duplicate-send protection: one idempotency key per sender.
        Index(
            "uq_messages_sender_agent_id_idempotency_key",
            "sender_agent_id",
            "idempotency_key",
            unique=True,
            postgresql_where=text("idempotency_key IS NOT NULL"),
        ),
        Index(
            "uq_messages_sender_user_id_idempotency_key",
            "sender_user_id",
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
        # Channel history and unread counts.
        Index("ix_messages_channel_id_created_at", "channel_id", "created_at"),
    )

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE")
    )
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), index=True
    )
    channel_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("channels.id", ondelete="CASCADE")
    )
    sender_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="CASCADE")
    )
    sender_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE")
    )
    receiver_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="CASCADE")
    )
    receiver_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE")
    )
    in_reply_to_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("messages.id", ondelete="SET NULL")
    )
    message_type: Mapped[str] = mapped_column(String(64), default="text", server_default="text")
    subject: Mapped[str | None] = mapped_column(String(300))
    content: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    # Resolved @mentions: [{"kind": "user"|"agent"|"all", "id": uuid|null, "name": str}].
    mentions: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    priority: Mapped[Priority] = enum_col(Priority, "message_priority", Priority.NORMAL)
    correlation_id: Mapped[str | None] = mapped_column(String(128))
    idempotency_key: Mapped[str | None] = mapped_column(String(128))
    delivery_status: Mapped[DeliveryStatus] = enum_col(
        DeliveryStatus, "delivery_status", DeliveryStatus.QUEUED
    )
    created_at: Mapped[created_ts]
    delivered_at: Mapped[datetime | None] = tstz()
    read_at: Mapped[datetime | None] = tstz()


__all__ = ["CHANNEL_KINDS", "Channel", "ChannelMember", "Message"]
