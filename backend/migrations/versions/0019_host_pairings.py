"""host_pairings: browser device-code pairing for host runners

Revision ID: 0019
Revises: 0018
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0019"
down_revision = "0018"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "host_pairings",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            server_default=sa.text("gen_random_uuid()"),
            nullable=False,
        ),
        sa.Column("device_secret_hash", sa.String(64), nullable=False),
        sa.Column("user_code_hash", sa.String(64), nullable=False),
        sa.Column("status", sa.String(16), server_default="pending", nullable=False),
        sa.Column("client_info", postgresql.JSONB(), server_default="{}", nullable=False),
        sa.Column("loopback_port", sa.Integer(), nullable=True),
        sa.Column("requested_host_name", sa.String(120), nullable=True),
        sa.Column("start_ip", sa.String(45), nullable=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_polled_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("poll_count", sa.Integer(), server_default="0", nullable=False),
        sa.Column("approved_by_user_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("workspace_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("host_name", sa.String(120), nullable=True),
        sa.Column("replace_host_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("bind_hash", sa.String(64), nullable=True),
        sa.Column("host_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("approved_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("consumed_at", sa.DateTime(timezone=True), nullable=True),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_host_pairings")),
        sa.ForeignKeyConstraint(
            ["approved_by_user_id"],
            ["users.id"],
            name=op.f("fk_host_pairings_approved_by_user_id_users"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["workspace_id"],
            ["workspaces.id"],
            name=op.f("fk_host_pairings_workspace_id_workspaces"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["replace_host_id"],
            ["hosts.id"],
            name=op.f("fk_host_pairings_replace_host_id_hosts"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["host_id"],
            ["hosts.id"],
            name=op.f("fk_host_pairings_host_id_hosts"),
            ondelete="SET NULL",
        ),
        sa.UniqueConstraint("device_secret_hash", name=op.f("uq_host_pairings_device_secret_hash")),
    )
    op.create_index("ix_host_pairings_user_code_hash", "host_pairings", ["user_code_hash"])
    op.create_index("ix_host_pairings_status_expires_at", "host_pairings", ["status", "expires_at"])


def downgrade() -> None:
    op.drop_table("host_pairings")
