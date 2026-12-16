"""edit, delete and pin channel messages

Revision ID: 0013
Revises: 0012
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0013"
down_revision = "0012"
branch_labels = None
depends_on = None

UUID = postgresql.UUID(as_uuid=True)


def upgrade() -> None:
    for col in ("edited_at", "deleted_at", "pinned_at"):
        op.add_column("messages", sa.Column(col, sa.DateTime(timezone=True), nullable=True))
    op.add_column("messages", sa.Column("pinned_by_user_id", UUID, nullable=True))
    op.add_column("messages", sa.Column("pinned_by_agent_id", UUID, nullable=True))
    op.create_foreign_key(
        "fk_messages_pinned_by_user_id_users",
        "messages",
        "users",
        ["pinned_by_user_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_foreign_key(
        "fk_messages_pinned_by_agent_id_agents",
        "messages",
        "agents",
        ["pinned_by_agent_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "ix_messages_channel_id_pinned_at",
        "messages",
        ["channel_id", "pinned_at"],
        postgresql_where=sa.text("pinned_at IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_messages_channel_id_pinned_at", table_name="messages")
    op.drop_constraint("fk_messages_pinned_by_agent_id_agents", "messages", type_="foreignkey")
    op.drop_constraint("fk_messages_pinned_by_user_id_users", "messages", type_="foreignkey")
    for col in ("pinned_by_agent_id", "pinned_by_user_id", "pinned_at", "deleted_at", "edited_at"):
        op.drop_column("messages", col)
