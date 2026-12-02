import uuid
from datetime import datetime

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Computed,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, TSVECTOR, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.database.base import Base, created_ts, enum_col, tstz, updated_ts, uuid_pk
from app.models.enums import DecisionStatus, MemoryCategory


class Memory(Base):
    """Project memory. Updates create a new version row (supersedes_id) rather than overwriting."""

    __tablename__ = "memory"
    __table_args__ = (
        CheckConstraint(
            "created_by_agent_id IS NOT NULL OR created_by_user_id IS NOT NULL",
            name="has_creator",
        ),
        Index("ix_memory_project_id_category_current", "project_id", "category", "is_current"),
        Index("ix_memory_search_vector", "search_vector", postgresql_using="gin"),
    )

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE"), index=True
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE")
    )
    created_by_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )
    created_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )
    category: Mapped[MemoryCategory] = enum_col(MemoryCategory, "memory_category")
    title: Mapped[str] = mapped_column(String(300))
    content: Mapped[str] = mapped_column(Text)
    meta: Mapped[dict] = mapped_column("metadata", JSONB, default=dict, server_default="{}")
    version: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    is_current: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("true"))
    supersedes_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("memory.id", ondelete="SET NULL")
    )
    search_vector: Mapped[str | None] = mapped_column(
        TSVECTOR,
        Computed(
            "to_tsvector('english', translate(coalesce(title, '') || ' ' || "
            "coalesce(content, ''), '/\\:@.', '     '))",
            persisted=True,
        ),
    )
    created_at: Mapped[created_ts]
    updated_at: Mapped[updated_ts]


class Decision(Base):
    __tablename__ = "decisions"

    id: Mapped[uuid_pk]
    project_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    proposed_by_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL")
    )
    approved_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )
    title: Mapped[str] = mapped_column(String(300))
    description: Mapped[str] = mapped_column(Text)
    rationale: Mapped[str | None] = mapped_column(Text)
    status: Mapped[DecisionStatus] = enum_col(
        DecisionStatus, "decision_status", DecisionStatus.PROPOSED
    )
    supersedes_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("decisions.id", ondelete="SET NULL")
    )
    created_at: Mapped[created_ts]
    decided_at: Mapped[datetime | None] = tstz()
