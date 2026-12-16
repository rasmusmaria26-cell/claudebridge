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
        Index(
            "ix_messages_channel_id_pinned_at",
            "channel_id",
            "pinned_at",
            postgresql_where=text("pinned_at IS NOT NULL"),
        ),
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
    # Edit / delete (soft: the row stays as a tombstone) / pin, for channel messages.
    edited_at: Mapped[datetime | None] = tstz()
    deleted_at: Mapped[datetime | None] = tstz()
    pinned_at: Mapped[datetime | None] = tstz()
    pinned_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )
    pinned_by_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )


__all__ = ["CHANNEL_KINDS", "Channel", "ChannelMember", "Message"]


class Reminder(Base):
    """A personal "remind me" on a message, task or approval. Only its owner ever sees it."""

    __tablename__ = "reminders"
    __table_args__ = (
        CheckConstraint(
            "resource_type IN ('channel_message', 'task', 'approval')", name="resource_type"
        ),
        CheckConstraint("status IN ('pending', 'fired', 'dismissed')", name="status"),
        # The dispatcher scans only pending rows, in due order.
        Index(
            "ix_reminders_remind_at_pending",
            "remind_at",
            postgresql_where=text("status = 'pending'"),
        ),
        Index("ix_reminders_user_id_workspace_id", "user_id", "workspace_id"),
    )

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE")
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE")
    )
    resource_type: Mapped[str] = mapped_column(String(24))
    resource_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    channel_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("channels.id", ondelete="CASCADE")
    )
    note: Mapped[str | None] = mapped_column(String(200))
    remind_at: Mapped[datetime] = tstz(nullable=False)
    status: Mapped[str] = mapped_column(String(12), server_default="pending")
    fired_at: Mapped[datetime | None] = tstz()
    created_at: Mapped[created_ts]


class ScheduledMessage(Base):
    """A channel message queued to be posted later, by its author, through the normal send path."""

    __tablename__ = "scheduled_messages"
    __table_args__ = (
        CheckConstraint("status IN ('pending', 'sent', 'cancelled', 'failed')", name="status"),
        Index(
            "ix_scheduled_messages_send_at_pending",
            "send_at",
            postgresql_where=text("status = 'pending'"),
        ),
        Index("ix_scheduled_messages_channel_id_sender_user_id", "channel_id", "sender_user_id"),
    )

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE")
    )
    channel_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("channels.id", ondelete="CASCADE")
    )
    sender_user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE")
    )
    text: Mapped[str] = mapped_column(Text)
    snippet: Mapped[dict | None] = mapped_column(JSONB)
    in_reply_to_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("messages.id", ondelete="SET NULL")
    )
    send_at: Mapped[datetime] = tstz(nullable=False)
    status: Mapped[str] = mapped_column(String(12), server_default="pending")
    error: Mapped[str | None] = mapped_column(String(300))
    created_at: Mapped[created_ts]
    sent_at: Mapped[datetime | None] = tstz()


class MessageReaction(Base):
    """One participant's emoji reaction on a channel message (at most one per emoji)."""

    __tablename__ = "message_reactions"
    __table_args__ = (
        CheckConstraint("num_nonnulls(user_id, agent_id) = 1", name="one_reactor"),
        Index(
            "uq_message_reactions_message_id_user_id_emoji",
            "message_id",
            "user_id",
            "emoji",
            unique=True,
            postgresql_where=text("user_id IS NOT NULL"),
        ),
        Index(
            "uq_message_reactions_message_id_agent_id_emoji",
            "message_id",
            "agent_id",
            "emoji",
            unique=True,
            postgresql_where=text("agent_id IS NOT NULL"),
        ),
        Index("ix_message_reactions_message_id", "message_id"),
    )

    id: Mapped[uuid_pk]
    message_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("messages.id", ondelete="CASCADE")
    )
    user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE")
    )
    agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="CASCADE")
    )
    emoji: Mapped[str] = mapped_column(String(16))
    created_at: Mapped[created_ts]
