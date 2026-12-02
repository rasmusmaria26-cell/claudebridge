"""Index path-like text as words in memory full-text search.

Postgres' default parser treats "/employees" or "auth.py" as a single file/host token, so the
word itself was never searchable. The generated column now turns slash, backslash, colon, at-sign and dot into spaces first.

Revision ID: 0004
Revises: 0003
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None

NEW_EXPR = (
    "to_tsvector('english', translate(coalesce(title, '') || ' ' || coalesce(content, ''), "
    "'/\\:@.', '     '))"
)
OLD_EXPR = "to_tsvector('english', coalesce(title, '') || ' ' || coalesce(content, ''))"


def _replace(expr: str) -> None:
    op.drop_index("ix_memory_search_vector", table_name="memory", postgresql_using="gin")
    op.drop_column("memory", "search_vector")
    op.add_column(
        "memory",
        sa.Column("search_vector", postgresql.TSVECTOR(), sa.Computed(expr, persisted=True)),
    )
    op.create_index(
        "ix_memory_search_vector", "memory", ["search_vector"], unique=False, postgresql_using="gin"
    )


def upgrade() -> None:
    _replace(NEW_EXPR)


def downgrade() -> None:
    _replace(OLD_EXPR)
