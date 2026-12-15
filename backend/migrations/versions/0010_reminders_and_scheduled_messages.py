"""reminders and scheduled messages

Adds personal `reminders` (a message, task or approval to look at again) and `scheduled_messages`
(a channel message posted later by its author). Partial indexes keep the dispatcher's due-scan
cheap: only pending rows are indexed.

Revision ID: 0010
Revises: 0009
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None

UUID = postgresql.UUID(as_uuid=True)


def _fk(col: str, target: str, name: str, ondelete: str) -> sa.ForeignKeyConstraint:
    table = target.split(".")[0]
    return sa.ForeignKeyConstraint(
        [col], [target], name=op.f(f"fk_{name}_{col}_{table}"), ondelete=ondelete
    )


def upgrade() -> None:
    op.create_table(
        "reminders",
        sa.Column("id", UUID, server_default=sa.text("gen_random_uuid()"), nullable=False),
        sa.Column("workspace_id", UUID, nullable=False),
        sa.Column("user_id", UUID, nullable=False),
        sa.Column("resource_type", sa.String(length=24), nullable=False),
        sa.Column("resource_id", UUID, nullable=False),
        sa.Column("channel_id", UUID, nullable=True),
        sa.Column("note", sa.String(length=200), nullable=True),
        sa.Column("remind_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("status", sa.String(length=12), server_default="pending", nullable=False),
        sa.Column("fired_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "resource_type IN ('channel_message', 'task', 'approval')",
            name=op.f("ck_reminders_resource_type"),
        ),
        sa.CheckConstraint(
            "status IN ('pending', 'fired', 'dismissed')", name=op.f("ck_reminders_status")
        ),
        _fk("workspace_id", "workspaces.id", "reminders", "CASCADE"),
        _fk("user_id", "users.id", "reminders", "CASCADE"),
        _fk("channel_id", "channels.id", "reminders", "CASCADE"),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_reminders")),
    )
    op.create_index(
        "ix_reminders_remind_at_pending",
        "reminders",
        ["remind_at"],
        postgresql_where=sa.text("status = 'pending'"),
    )
    op.create_index("ix_reminders_user_id_workspace_id", "reminders", ["user_id", "workspace_id"])

    op.create_table(
        "scheduled_messages",
        sa.Column("id", UUID, server_default=sa.text("gen_random_uuid()"), nullable=False),
        sa.Column("workspace_id", UUID, nullable=False),
        sa.Column("channel_id", UUID, nullable=False),
        sa.Column("sender_user_id", UUID, nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("snippet", postgresql.JSONB(), nullable=True),
        sa.Column("in_reply_to_id", UUID, nullable=True),
        sa.Column("send_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("status", sa.String(length=12), server_default="pending", nullable=False),
        sa.Column("error", sa.String(length=300), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("sent_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "status IN ('pending', 'sent', 'cancelled', 'failed')",
            name=op.f("ck_scheduled_messages_status"),
        ),
        _fk("workspace_id", "workspaces.id", "scheduled_messages", "CASCADE"),
        _fk("channel_id", "channels.id", "scheduled_messages", "CASCADE"),
        _fk("sender_user_id", "users.id", "scheduled_messages", "CASCADE"),
        _fk("in_reply_to_id", "messages.id", "scheduled_messages", "SET NULL"),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_scheduled_messages")),
    )
    op.create_index(
        "ix_scheduled_messages_send_at_pending",
        "scheduled_messages",
        ["send_at"],
        postgresql_where=sa.text("status = 'pending'"),
    )
    op.create_index(
        "ix_scheduled_messages_channel_id_sender_user_id",
        "scheduled_messages",
        ["channel_id", "sender_user_id"],
    )


def downgrade() -> None:
    op.drop_table("scheduled_messages")
    op.drop_table("reminders")
