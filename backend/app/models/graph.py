import uuid
from datetime import datetime

from sqlalchemy import Boolean, CheckConstraint, ForeignKey, Index, String, text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.database.base import Base, created_ts, tstz, uuid_pk

NODE_TYPES = ("task", "memory", "decision", "agent")
RELS = ("depends_on", "supersedes", "derived_from", "implements", "relates_to")


def _in(values: tuple[str, ...]) -> str:
    return ", ".join(f"'{v}'" for v in values)


class GraphEdge(Base):
    """A directed, project-scoped link between two nodes ("src REL dst").

    The endpoints point at four different tables, so they cannot be foreign keys: graph_service
    checks existence and project membership on write, and ends edges when a node is deleted."""

    __tablename__ = "graph_edges"
    __table_args__ = (
        CheckConstraint(
            "created_by_agent_id IS NOT NULL OR created_by_user_id IS NOT NULL",
            name="has_creator",
        ),
        CheckConstraint(f"src_type IN ({_in(NODE_TYPES)})", name="src_type_valid"),
        CheckConstraint(f"dst_type IN ({_in(NODE_TYPES)})", name="dst_type_valid"),
        CheckConstraint(f"rel IN ({_in(RELS)})", name="rel_valid"),
        CheckConstraint("NOT (src_type = dst_type AND src_id = dst_id)", name="no_self_edge"),
        Index(
            "uq_graph_edges_current",
            "src_type",
            "src_id",
            "rel",
            "dst_type",
            "dst_id",
            unique=True,
            postgresql_where=text("is_current"),
        ),
        Index(
            "ix_graph_edges_out",
            "workspace_id",
            "src_type",
            "src_id",
            postgresql_where=text("is_current"),
        ),
        Index(
            "ix_graph_edges_in",
            "workspace_id",
            "dst_type",
            "dst_id",
            postgresql_where=text("is_current"),
        ),
        Index("ix_graph_edges_project_id", "project_id"),
    )

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE")
    )
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE")
    )
    src_type: Mapped[str] = mapped_column(String(16))
    src_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    dst_type: Mapped[str] = mapped_column(String(16))
    dst_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    rel: Mapped[str] = mapped_column(String(32))
    created_by_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )
    created_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )
    meta: Mapped[dict] = mapped_column("metadata", JSONB, default=dict, server_default="{}")
    is_current: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("true"))
    created_at: Mapped[created_ts]
    ended_at: Mapped[datetime | None] = tstz()
