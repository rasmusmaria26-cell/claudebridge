"""task result GitHub pull request and CI evidence

Adds the linked pull request and the CI checks the runner reported for it, kept apart from the
agent's own `test_results` so reviewers can tell evidence from claims.

Revision ID: 0006
Revises: 0005
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0006"
down_revision = "0005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("task_results", sa.Column("pull_request", postgresql.JSONB(), nullable=True))
    op.add_column(
        "task_results",
        sa.Column("ci_checks", postgresql.JSONB(), server_default="[]", nullable=False),
    )
    op.add_column(
        "task_results", sa.Column("ci_checked_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.add_column(
        "task_results",
        sa.Column("ci_refresh_requested_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("task_results", "ci_refresh_requested_at")
    op.drop_column("task_results", "ci_checked_at")
    op.drop_column("task_results", "ci_checks")
    op.drop_column("task_results", "pull_request")
