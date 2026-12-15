"""hosts table and hosted agent executor/host columns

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


def upgrade() -> None:
    op.create_table(
        "hosts",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("workspace_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("owner_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("token_prefix", sa.String(length=16), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column(
            "installed_executors",
            postgresql.JSONB(),
            server_default="[]",
            nullable=False,
        ),
        sa.Column(
            "configured_project_ids",
            postgresql.JSONB(),
            server_default="[]",
            nullable=False,
        ),
        sa.Column("runner_version", sa.String(length=64), nullable=True),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["owner_id"], ["users.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["workspace_id"], ["workspaces.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("token_hash"),
        sa.UniqueConstraint("workspace_id", "owner_id", "name"),
    )
    op.create_index("ix_hosts_workspace_id", "hosts", ["workspace_id"])
    op.create_index("ix_hosts_owner_id", "hosts", ["owner_id"])

    op.add_column("agents", sa.Column("host_id", postgresql.UUID(as_uuid=True), nullable=True))
    op.add_column("agents", sa.Column("executor", sa.String(length=32), nullable=True))
    op.create_index("ix_agents_host_id", "agents", ["host_id"])
    op.create_foreign_key(
        "fk_agents_host_id_hosts", "agents", "hosts", ["host_id"], ["id"], ondelete="SET NULL"
    )


def downgrade() -> None:
    op.drop_constraint("fk_agents_host_id_hosts", "agents", type_="foreignkey")
    op.drop_index("ix_agents_host_id", table_name="agents")
    op.drop_column("agents", "executor")
    op.drop_column("agents", "host_id")

    op.drop_index("ix_hosts_owner_id", table_name="hosts")
    op.drop_index("ix_hosts_workspace_id", table_name="hosts")
    op.drop_table("hosts")
