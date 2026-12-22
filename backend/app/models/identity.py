import uuid
from datetime import datetime

from sqlalchemy import ForeignKey, Index, Integer, String, Text, UniqueConstraint, text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database.base import Base, created_ts, enum_col, tstz, updated_ts, uuid_pk
from app.models.enums import AgentStatus, WorkspaceRole


class User(Base):
    __tablename__ = "users"

    id: Mapped[uuid_pk]
    email: Mapped[str] = mapped_column(String(320), unique=True)  # stored lower-cased
    password_hash: Mapped[str] = mapped_column(String(255))
    display_name: Mapped[str] = mapped_column(String(120))
    avatar: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Access tokens carry this value; bumping it revokes every outstanding access token at once.
    token_version: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    last_seen_at: Mapped[datetime | None] = tstz()
    created_at: Mapped[created_ts]
    updated_at: Mapped[updated_ts]


class Workspace(Base):
    __tablename__ = "workspaces"

    id: Mapped[uuid_pk]
    name: Mapped[str] = mapped_column(String(120))
    owner_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="RESTRICT"), index=True
    )
    created_at: Mapped[created_ts]

    members: Mapped[list["WorkspaceMember"]] = relationship(back_populates="workspace")


class WorkspaceMember(Base):
    __tablename__ = "workspace_members"
    __table_args__ = (UniqueConstraint("workspace_id", "user_id"),)

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE")
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    role: Mapped[WorkspaceRole] = enum_col(WorkspaceRole, "workspace_role")
    created_at: Mapped[created_ts]

    workspace: Mapped[Workspace] = relationship(back_populates="members")


class Agent(Base):
    __tablename__ = "agents"
    __table_args__ = (
        UniqueConstraint("workspace_id", "name"),
        Index("ix_agents_workspace_id_status", "workspace_id", "status"),
    )

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE")
    )
    owner_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="RESTRICT"), index=True
    )
    name: Mapped[str] = mapped_column(String(120))
    role: Mapped[str] = mapped_column(String(120), default="developer", server_default="developer")
    description: Mapped[str | None] = mapped_column(Text)
    capabilities: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    # The agent that directs this one. Null = the agent is its own commander (the lead of a unit).
    # Two levels only: a commander is never itself commanded. Deleting a commander frees its agents.
    commander_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="SET NULL"), index=True
    )
    host_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("hosts.id", ondelete="SET NULL"), index=True
    )
    executor: Mapped[str | None] = mapped_column(String(32))
    status: Mapped[AgentStatus] = enum_col(AgentStatus, "agent_status", AgentStatus.OFFLINE)
    last_seen_at: Mapped[datetime | None] = tstz()
    runner_version: Mapped[str | None] = mapped_column(String(64))
    # Last self-reported runner state (e.g. {"runner_state": "executing", "claude_active": true}).
    runner_health: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    # Cursor for team-chat mentions already shown to this agent (see channel_service.new_mentions).
    mentions_seen_at: Mapped[datetime | None] = tstz()
    created_at: Mapped[created_ts]
    updated_at: Mapped[updated_ts]


class AgentCredential(Base):
    """Per-agent API credential. Only a SHA-256 hash of the token is stored."""

    __tablename__ = "agent_credentials"

    id: Mapped[uuid_pk]
    agent_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("agents.id", ondelete="CASCADE"), index=True
    )
    token_prefix: Mapped[str] = mapped_column(String(16))  # display only
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    created_at: Mapped[created_ts]
    last_used_at: Mapped[datetime | None] = tstz()
    expires_at: Mapped[datetime | None] = tstz()
    revoked_at: Mapped[datetime | None] = tstz()


class Host(Base):
    """A developer's local multi-executor runner host that adopts and drives sub-agents."""

    __tablename__ = "hosts"
    __table_args__ = (
        # Unique among active hosts only: a revoked host's name can be registered again.
        Index(
            "uq_hosts_active_name",
            "workspace_id",
            "owner_id",
            "name",
            unique=True,
            postgresql_where=text("revoked_at IS NULL"),
        ),
    )

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE"), index=True
    )
    owner_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="RESTRICT"), index=True
    )
    name: Mapped[str] = mapped_column(String(120))
    token_prefix: Mapped[str] = mapped_column(String(16))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    installed_executors: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    configured_project_ids: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    runner_version: Mapped[str | None] = mapped_column(String(64))
    last_seen_at: Mapped[datetime | None] = tstz()
    revoked_at: Mapped[datetime | None] = tstz()
    created_at: Mapped[created_ts]
    updated_at: Mapped[updated_ts]


class RefreshToken(Base):
    """Opaque rotating refresh token. `family_id` groups a rotation chain for reuse detection."""

    __tablename__ = "refresh_tokens"

    id: Mapped[uuid_pk]
    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    family_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    created_at: Mapped[created_ts]
    expires_at: Mapped[datetime] = tstz(nullable=False)
    revoked_at: Mapped[datetime | None] = tstz()


class WorkspaceInvite(Base):
    """Shareable workspace invite link. Only a SHA-256 hash of the token is stored."""

    __tablename__ = "workspace_invites"

    id: Mapped[uuid_pk]
    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE"), index=True
    )
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )
    label: Mapped[str | None] = mapped_column(String(80))
    role: Mapped[WorkspaceRole] = enum_col(WorkspaceRole, "workspace_role")
    allowed_domain: Mapped[str | None] = mapped_column(String(253))
    token_prefix: Mapped[str] = mapped_column(String(16))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    max_uses: Mapped[int | None] = mapped_column(Integer)
    uses_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    expires_at: Mapped[datetime] = tstz(nullable=False)
    last_used_at: Mapped[datetime | None] = tstz()
    revoked_at: Mapped[datetime | None] = tstz()
    created_at: Mapped[created_ts]


class HostPairing(Base):
    """A short-lived browser pairing between a runner and a signed-in user (device-code flow).

    Only hashes of the device secret, the human code and the bind token are stored. The host token
    (cbht_) is minted at exchange time and never rests here.
    """

    __tablename__ = "host_pairings"
    __table_args__ = (Index("ix_host_pairings_status_expires_at", "status", "expires_at"),)

    id: Mapped[uuid_pk]
    device_secret_hash: Mapped[str] = mapped_column(String(64), unique=True)
    user_code_hash: Mapped[str] = mapped_column(String(64), index=True)
    status: Mapped[str] = mapped_column(String(16), default="pending", server_default="pending")
    client_info: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    loopback_port: Mapped[int | None] = mapped_column(Integer)
    requested_host_name: Mapped[str | None] = mapped_column(String(120))
    start_ip: Mapped[str | None] = mapped_column(String(45))
    expires_at: Mapped[datetime] = tstz(nullable=False)
    last_polled_at: Mapped[datetime | None] = tstz()
    poll_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    approved_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )
    workspace_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("workspaces.id", ondelete="CASCADE")
    )
    host_name: Mapped[str | None] = mapped_column(String(120))
    replace_host_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("hosts.id", ondelete="SET NULL")
    )
    bind_hash: Mapped[str | None] = mapped_column(String(64))
    host_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("hosts.id", ondelete="SET NULL")
    )
    created_at: Mapped[created_ts]
    approved_at: Mapped[datetime | None] = tstz()
    consumed_at: Mapped[datetime | None] = tstz()
