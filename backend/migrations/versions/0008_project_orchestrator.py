"""Add project orchestrator_agent_id column

Revision ID: 0008
Revises: 0007
Create Date: 2026-12-15
"""

import sqlalchemy as sa
from alembic import op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "projects",
        sa.Column("orchestrator_agent_id", sa.UUID(), nullable=True),
    )
    op.create_foreign_key(
        "fk_projects_orchestrator_agent_id",
        "projects",
        "agents",
        ["orchestrator_agent_id"],
        ["id"],
        ondelete="SET NULL",
    )


def downgrade() -> None:
    op.drop_constraint("fk_projects_orchestrator_agent_id", "projects", type_="foreignkey")
    op.drop_column("projects", "orchestrator_agent_id")
