"""graph_edges: project-scoped links between tasks, memory, decisions and agents

Revision ID: 0015
Revises: 0014

Backfills the edges that existing rows already imply (task dependencies, decision supersession,
current memory notes that name a decision). Backfilled rows are attributed to the row's own
creator, falling back to the workspace owner, and are marked meta.source = "auto".
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0015"
down_revision = "0014"
branch_labels = None
depends_on = None

_NODE_TYPES = "'task', 'memory', 'decision', 'agent'"
_RELS = "'depends_on', 'supersedes', 'derived_from', 'implements', 'relates_to'"

_COLS = (
    "workspace_id, project_id, src_type, src_id, dst_type, dst_id, rel, "
    "created_by_agent_id, created_by_user_id, metadata"
)

_BACKFILL_DEPENDS_ON = f"""
INSERT INTO graph_edges ({_COLS})
SELECT p.workspace_id, t.project_id, 'task', td.task_id, 'task', td.depends_on_task_id,
       'depends_on', t.created_by_agent_id,
       CASE WHEN t.created_by_agent_id IS NULL
            THEN COALESCE(t.created_by_user_id, w.owner_id) ELSE t.created_by_user_id END,
       '{{"source": "auto"}}'::jsonb
FROM task_dependencies td
JOIN tasks t ON t.id = td.task_id
JOIN tasks d ON d.id = td.depends_on_task_id AND d.project_id = t.project_id
JOIN projects p ON p.id = t.project_id
JOIN workspaces w ON w.id = p.workspace_id
ON CONFLICT DO NOTHING
"""

_BACKFILL_SUPERSEDES = f"""
INSERT INTO graph_edges ({_COLS})
SELECT p.workspace_id, d.project_id, 'decision', d.id, 'decision', d.supersedes_id,
       'supersedes', d.proposed_by_agent_id,
       CASE WHEN d.proposed_by_agent_id IS NULL THEN w.owner_id END,
       '{{"source": "auto"}}'::jsonb
FROM decisions d
JOIN decisions old ON old.id = d.supersedes_id AND old.project_id = d.project_id
JOIN projects p ON p.id = d.project_id
JOIN workspaces w ON w.id = p.workspace_id
ON CONFLICT DO NOTHING
"""

_UUID_RE = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
_BACKFILL_IMPLEMENTS = f"""
INSERT INTO graph_edges ({_COLS})
SELECT m.workspace_id, m.project_id, 'memory', m.id, 'decision', d.id,
       'implements', m.created_by_agent_id,
       CASE WHEN m.created_by_agent_id IS NULL
            THEN COALESCE(m.created_by_user_id, w.owner_id) ELSE m.created_by_user_id END,
       '{{"source": "auto"}}'::jsonb
FROM memory m
JOIN decisions d ON d.project_id = m.project_id
 AND d.id = CASE WHEN (m.metadata->>'decision_id') ~ '{_UUID_RE}'
                 THEN (m.metadata->>'decision_id')::uuid END
JOIN workspaces w ON w.id = m.workspace_id
WHERE m.is_current
ON CONFLICT DO NOTHING
"""


def upgrade() -> None:
    op.create_table(
        "graph_edges",
        sa.Column("id", sa.UUID(), server_default=sa.text("gen_random_uuid()"), nullable=False),
        sa.Column("workspace_id", sa.UUID(), nullable=False),
        sa.Column("project_id", sa.UUID(), nullable=True),
        sa.Column("src_type", sa.String(length=16), nullable=False),
        sa.Column("src_id", sa.UUID(), nullable=False),
        sa.Column("dst_type", sa.String(length=16), nullable=False),
        sa.Column("dst_id", sa.UUID(), nullable=False),
        sa.Column("rel", sa.String(length=32), nullable=False),
        sa.Column("created_by_agent_id", sa.UUID(), nullable=True),
        sa.Column("created_by_user_id", sa.UUID(), nullable=True),
        sa.Column(
            "metadata",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default="{}",
            nullable=False,
        ),
        sa.Column("is_current", sa.Boolean(), server_default=sa.text("true"), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "created_by_agent_id IS NOT NULL OR created_by_user_id IS NOT NULL",
            name=op.f("ck_graph_edges_has_creator"),
        ),
        sa.CheckConstraint(
            f"src_type IN ({_NODE_TYPES})", name=op.f("ck_graph_edges_src_type_valid")
        ),
        sa.CheckConstraint(
            f"dst_type IN ({_NODE_TYPES})", name=op.f("ck_graph_edges_dst_type_valid")
        ),
        sa.CheckConstraint(f"rel IN ({_RELS})", name=op.f("ck_graph_edges_rel_valid")),
        sa.CheckConstraint(
            "NOT (src_type = dst_type AND src_id = dst_id)",
            name=op.f("ck_graph_edges_no_self_edge"),
        ),
        sa.ForeignKeyConstraint(
            ["workspace_id"],
            ["workspaces.id"],
            name=op.f("fk_graph_edges_workspace_id_workspaces"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name=op.f("fk_graph_edges_project_id_projects"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["created_by_agent_id"],
            ["agents.id"],
            name=op.f("fk_graph_edges_created_by_agent_id_agents"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["created_by_user_id"],
            ["users.id"],
            name=op.f("fk_graph_edges_created_by_user_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_graph_edges")),
    )
    op.create_index(
        "uq_graph_edges_current",
        "graph_edges",
        ["src_type", "src_id", "rel", "dst_type", "dst_id"],
        unique=True,
        postgresql_where=sa.text("is_current"),
    )
    op.create_index(
        "ix_graph_edges_out",
        "graph_edges",
        ["workspace_id", "src_type", "src_id"],
        unique=False,
        postgresql_where=sa.text("is_current"),
    )
    op.create_index(
        "ix_graph_edges_in",
        "graph_edges",
        ["workspace_id", "dst_type", "dst_id"],
        unique=False,
        postgresql_where=sa.text("is_current"),
    )
    op.create_index("ix_graph_edges_project_id", "graph_edges", ["project_id"], unique=False)

    op.execute(_BACKFILL_DEPENDS_ON)
    op.execute(_BACKFILL_SUPERSEDES)
    op.execute(_BACKFILL_IMPLEMENTS)


def downgrade() -> None:
    op.drop_index("ix_graph_edges_project_id", table_name="graph_edges")
    op.drop_index(
        "ix_graph_edges_in", table_name="graph_edges", postgresql_where=sa.text("is_current")
    )
    op.drop_index(
        "ix_graph_edges_out", table_name="graph_edges", postgresql_where=sa.text("is_current")
    )
    op.drop_index(
        "uq_graph_edges_current", table_name="graph_edges", postgresql_where=sa.text("is_current")
    )
    op.drop_table("graph_edges")
