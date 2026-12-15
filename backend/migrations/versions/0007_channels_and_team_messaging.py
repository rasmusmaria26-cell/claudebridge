"""channels, groups, direct messages and teammate-sent messages

Adds `channels` and `channel_members` (read cursors), lets a message be sent by a teammate
(`sender_user_id`) or an agent, and records channel, receiver and resolved @mentions on it.
Every workspace gets a `#general` channel. Agents get a `mentions_seen_at` cursor so the hook sync
shows each mention once.

Revision ID: 0007
Revises: 0006
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None

UUID = postgresql.UUID(as_uuid=True)


def upgrade() -> None:
    op.create_table(
        "channels",
        sa.Column("id", UUID, server_default=sa.text("gen_random_uuid()"), nullable=False),
        sa.Column("workspace_id", UUID, nullable=False),
        sa.Column("project_id", UUID, nullable=True),
        sa.Column("name", sa.String(length=40), nullable=True),
        sa.Column("kind", sa.String(length=16), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("dm_key", sa.String(length=100), nullable=True),
        sa.Column("created_by_user_id", UUID, nullable=True),
        sa.Column("created_by_agent_id", UUID, nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint("kind IN ('channel', 'group', 'dm')", name=op.f("ck_channels_kind")),
        sa.CheckConstraint(
            "(kind = 'dm' AND name IS NULL AND dm_key IS NOT NULL)"
            " OR (kind <> 'dm' AND name IS NOT NULL AND dm_key IS NULL)",
            name=op.f("ck_channels_shape"),
        ),
        sa.ForeignKeyConstraint(
            ["workspace_id"],
            ["workspaces.id"],
            name=op.f("fk_channels_workspace_id_workspaces"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name=op.f("fk_channels_project_id_projects"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["created_by_user_id"],
            ["users.id"],
            name=op.f("fk_channels_created_by_user_id_users"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["created_by_agent_id"],
            ["agents.id"],
            name=op.f("fk_channels_created_by_agent_id_agents"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_channels")),
    )
    op.create_index(op.f("ix_channels_workspace_id"), "channels", ["workspace_id"])
    op.create_index(op.f("ix_channels_project_id"), "channels", ["project_id"])
    op.create_index(
        op.f("uq_channels_workspace_id_name"),
        "channels",
        ["workspace_id", "name"],
        unique=True,
        postgresql_where=sa.text("kind <> 'dm'"),
    )
    op.create_index(
        op.f("uq_channels_workspace_id_dm_key"),
        "channels",
        ["workspace_id", "dm_key"],
        unique=True,
        postgresql_where=sa.text("kind = 'dm'"),
    )

    op.create_table(
        "channel_members",
        sa.Column("id", UUID, server_default=sa.text("gen_random_uuid()"), nullable=False),
        sa.Column("channel_id", UUID, nullable=False),
        sa.Column("user_id", UUID, nullable=True),
        sa.Column("agent_id", UUID, nullable=True),
        sa.Column("last_read_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "num_nonnulls(user_id, agent_id) = 1", name=op.f("ck_channel_members_one_participant")
        ),
        sa.ForeignKeyConstraint(
            ["channel_id"],
            ["channels.id"],
            name=op.f("fk_channel_members_channel_id_channels"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_channel_members_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["agent_id"],
            ["agents.id"],
            name=op.f("fk_channel_members_agent_id_agents"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_channel_members")),
    )
    op.create_index(
        op.f("uq_channel_members_channel_id_user_id"),
        "channel_members",
        ["channel_id", "user_id"],
        unique=True,
        postgresql_where=sa.text("user_id IS NOT NULL"),
    )
    op.create_index(
        op.f("uq_channel_members_channel_id_agent_id"),
        "channel_members",
        ["channel_id", "agent_id"],
        unique=True,
        postgresql_where=sa.text("agent_id IS NOT NULL"),
    )
    op.create_index(op.f("ix_channel_members_user_id"), "channel_members", ["user_id"])
    op.create_index(op.f("ix_channel_members_agent_id"), "channel_members", ["agent_id"])

    # messages: a teammate or an agent sends; channel/DM messages carry channel_id and mentions.
    op.alter_column("messages", "sender_agent_id", existing_type=UUID, nullable=True)
    op.add_column("messages", sa.Column("sender_user_id", UUID, nullable=True))
    op.add_column("messages", sa.Column("receiver_user_id", UUID, nullable=True))
    op.add_column("messages", sa.Column("channel_id", UUID, nullable=True))
    op.add_column(
        "messages",
        sa.Column("mentions", postgresql.JSONB(), server_default="[]", nullable=False),
    )
    op.create_foreign_key(
        op.f("fk_messages_sender_user_id_users"),
        "messages",
        "users",
        ["sender_user_id"],
        ["id"],
        ondelete="CASCADE",
    )
    op.create_foreign_key(
        op.f("fk_messages_receiver_user_id_users"),
        "messages",
        "users",
        ["receiver_user_id"],
        ["id"],
        ondelete="CASCADE",
    )
    op.create_foreign_key(
        op.f("fk_messages_channel_id_channels"),
        "messages",
        "channels",
        ["channel_id"],
        ["id"],
        ondelete="CASCADE",
    )
    op.create_check_constraint(
        op.f("ck_messages_one_sender"),
        "messages",
        "num_nonnulls(sender_user_id, sender_agent_id) = 1",
    )
    op.create_index(
        op.f("uq_messages_sender_user_id_idempotency_key"),
        "messages",
        ["sender_user_id", "idempotency_key"],
        unique=True,
        postgresql_where=sa.text("idempotency_key IS NOT NULL"),
    )
    op.create_index(
        op.f("ix_messages_channel_id_created_at"), "messages", ["channel_id", "created_at"]
    )

    op.add_column(
        "agents", sa.Column("mentions_seen_at", sa.DateTime(timezone=True), nullable=True)
    )

    # Every existing workspace gets #general.
    op.execute(
        """
        INSERT INTO channels (workspace_id, name, kind, description)
        SELECT id, 'general', 'channel', 'Workspace-wide chat for everyone and every agent'
        FROM workspaces
        """
    )


def downgrade() -> None:
    op.drop_column("agents", "mentions_seen_at")
    # Teammate-sent and channel messages cannot exist without the new columns.
    op.execute("DELETE FROM messages WHERE sender_agent_id IS NULL OR channel_id IS NOT NULL")
    op.drop_index(op.f("ix_messages_channel_id_created_at"), table_name="messages")
    op.drop_index(op.f("uq_messages_sender_user_id_idempotency_key"), table_name="messages")
    op.drop_constraint(op.f("ck_messages_one_sender"), "messages", type_="check")
    op.drop_constraint(op.f("fk_messages_channel_id_channels"), "messages", type_="foreignkey")
    op.drop_constraint(op.f("fk_messages_receiver_user_id_users"), "messages", type_="foreignkey")
    op.drop_constraint(op.f("fk_messages_sender_user_id_users"), "messages", type_="foreignkey")
    op.drop_column("messages", "mentions")
    op.drop_column("messages", "channel_id")
    op.drop_column("messages", "receiver_user_id")
    op.drop_column("messages", "sender_user_id")
    op.alter_column("messages", "sender_agent_id", existing_type=UUID, nullable=False)
    op.drop_table("channel_members")
    op.drop_table("channels")
