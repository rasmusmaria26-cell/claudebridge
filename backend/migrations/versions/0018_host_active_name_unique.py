"""hosts: unique name only among active hosts, so a revoked host's name can be reused

The original UniqueConstraint(workspace_id, owner_id, name) kept blocking re-registration
(and `setup --rotate`) after DELETE /hosts/{id} set revoked_at. Replace it with a partial
unique index over non-revoked rows. Revoked rows stay for audit history.

Revision ID: 0018
Revises: 0017
"""

import sqlalchemy as sa
from alembic import op

revision = "0018"
down_revision = "0017"
branch_labels = None
depends_on = None

_COLS = ["workspace_id", "owner_id", "name"]


def upgrade() -> None:
    insp = sa.inspect(op.get_bind())
    for uc in insp.get_unique_constraints("hosts"):
        if uc["column_names"] == _COLS:  # the name differs by how the DB was created
            op.drop_constraint(uc["name"], "hosts", type_="unique")
    op.create_index(
        "uq_hosts_active_name",
        "hosts",
        _COLS,
        unique=True,
        postgresql_where=sa.text("revoked_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("uq_hosts_active_name", table_name="hosts")
    # Revoked rows may now share a name; make them distinct so the full constraint can return.
    op.execute(
        "UPDATE hosts SET name = left(name, 70) || ' (revoked ' || id::text || ')' "
        "WHERE revoked_at IS NOT NULL"
    )
    op.create_unique_constraint("hosts_workspace_id_owner_id_name_key", "hosts", _COLS)
