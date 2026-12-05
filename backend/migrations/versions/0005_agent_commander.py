"""agent commander

Adds agents.commander_id (a unit's lead) and converts the earlier capabilities.commander convention.

Revision ID: 0005
Revises: 0004
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0005"
down_revision = "0004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "agents",
        sa.Column(
            "commander_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("agents.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.create_index("ix_agents_commander_id", "agents", ["commander_id"])
    # Earlier builds recorded the commander's name in capabilities. Keep that data, but only where the
    # name resolves to a different agent in the same workspace.
    op.execute(
        """
        UPDATE agents AS a
        SET commander_id = c.id
        FROM agents AS c
        WHERE c.workspace_id = a.workspace_id
          AND c.id <> a.id
          AND c.name = a.capabilities ->> 'commander'
        """
    )
    # Units are two levels deep: where a "commander" was itself commanded, drop the invalid link.
    op.execute(
        """
        UPDATE agents SET commander_id = NULL
        WHERE commander_id IN (SELECT id FROM agents WHERE commander_id IS NOT NULL)
        """
    )


def downgrade() -> None:
    op.drop_index("ix_agents_commander_id", table_name="agents")
    op.drop_column("agents", "commander_id")
