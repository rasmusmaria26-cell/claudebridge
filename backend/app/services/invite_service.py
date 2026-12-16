"""Shareable workspace invite links (create, list, revoke, preview, redeem)."""

import re
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import User, Workspace, WorkspaceInvite, WorkspaceMember
from app.models.enums import ActorType, WorkspaceRole
from app.services import access, audit_service, workspace_service
from app.utils.errors import AppError, NotFoundError, PermissionDenied
from app.utils.security import generate_opaque_token, hash_token

INVITE_TOKEN_PREFIX = "cbwi"
_DOMAIN_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")


@dataclass
class InviteView:
    id: uuid.UUID
    workspace_id: uuid.UUID
    label: str | None
    role: WorkspaceRole
    allowed_domain: str | None
    token_prefix: str
    max_uses: int | None
    uses_count: int
    expires_at: datetime
    last_used_at: datetime | None
    revoked_at: datetime | None
    created_at: datetime
    created_by_name: str | None


@dataclass
class InvitePreview:
    workspace_name: str
    role: WorkspaceRole
    inviter_name: str | None
    allowed_domain: str | None
    expires_at: datetime


def _now() -> datetime:
    return datetime.now(UTC)


def _normalize_domain(raw: str | None) -> str | None:
    if raw is None:
        return None
    dom = raw.strip().lstrip("@").lower()
    if not dom:
        return None
    if len(dom) > 253 or not _DOMAIN_RE.match(dom):
        raise AppError("Enter a valid domain such as company.com", code="invalid_domain")
    return dom


def _normalize_label(raw: str | None) -> str | None:
    if raw is None:
        return None
    val = raw.strip()
    return val or None


def _view(inv: WorkspaceInvite, creator_name: str | None) -> InviteView:
    return InviteView(
        id=inv.id,
        workspace_id=inv.workspace_id,
        label=inv.label,
        role=inv.role,
        allowed_domain=inv.allowed_domain,
        token_prefix=inv.token_prefix,
        max_uses=inv.max_uses,
        uses_count=inv.uses_count,
        expires_at=inv.expires_at,
        last_used_at=inv.last_used_at,
        revoked_at=inv.revoked_at,
        created_at=inv.created_at,
        created_by_name=creator_name,
    )


def _is_active(inv: WorkspaceInvite | None, now: datetime) -> bool:
    if inv is None or inv.revoked_at is not None or inv.expires_at <= now:
        return False
    return inv.max_uses is None or inv.uses_count < inv.max_uses


def create_invite(
    db: Session,
    actor: User,
    workspace_id: uuid.UUID,
    *,
    role: WorkspaceRole,
    expires_in_hours: int,
    max_uses: int | None,
    label: str | None = None,
    allowed_domain: str | None = None,
) -> tuple[InviteView, str]:
    actor_role = access.require_workspace_role(db, actor, workspace_id, WorkspaceRole.ADMIN)
    workspace_service.check_can_grant(actor_role, role)
    dom = _normalize_domain(allowed_domain)
    clean_label = _normalize_label(label)
    token = generate_opaque_token(INVITE_TOKEN_PREFIX)
    inv = WorkspaceInvite(
        workspace_id=workspace_id,
        created_by_id=actor.id,
        label=clean_label,
        role=role,
        allowed_domain=dom,
        token_prefix=token[:12],
        token_hash=hash_token(token),
        max_uses=max_uses,
        expires_at=_now() + timedelta(hours=expires_in_hours),
    )
    db.add(inv)
    db.flush()
    audit_service.record(
        db,
        action="workspace.invite_created",
        actor_type=ActorType.USER,
        actor_id=actor.id,
        workspace_id=workspace_id,
        resource_type="workspace_invite",
        resource_id=inv.id,
        meta={"role": role.value, "max_uses": max_uses, "has_domain_lock": dom is not None},
    )
    db.commit()
    db.refresh(inv)
    return _view(inv, actor.display_name), token


def list_invites(db: Session, actor: User, workspace_id: uuid.UUID) -> list[InviteView]:
    access.require_workspace_role(db, actor, workspace_id, WorkspaceRole.ADMIN)
    rows = db.execute(
        select(WorkspaceInvite, User.display_name)
        .outerjoin(User, User.id == WorkspaceInvite.created_by_id)
        .where(WorkspaceInvite.workspace_id == workspace_id)
        .order_by(WorkspaceInvite.created_at.desc())
    ).all()
    return [_view(inv, creator_name) for inv, creator_name in rows]


def revoke_invite(
    db: Session, actor: User, workspace_id: uuid.UUID, invite_id: uuid.UUID
) -> None:
    access.require_workspace_role(db, actor, workspace_id, WorkspaceRole.ADMIN)
    inv = db.scalar(
        select(WorkspaceInvite).where(
            WorkspaceInvite.id == invite_id, WorkspaceInvite.workspace_id == workspace_id
        )
    )
    if inv is None:
        raise NotFoundError("Invite not found")
    if inv.revoked_at is None:
        inv.revoked_at = _now()
        audit_service.record(
            db,
            action="workspace.invite_revoked",
            actor_type=ActorType.USER,
            actor_id=actor.id,
            workspace_id=workspace_id,
            resource_type="workspace_invite",
            resource_id=inv.id,
        )
        db.commit()


def preview_invite(db: Session, token: str) -> InvitePreview:
    row = db.execute(
        select(WorkspaceInvite, Workspace.name, User.display_name)
        .join(Workspace, Workspace.id == WorkspaceInvite.workspace_id)
        .outerjoin(User, User.id == WorkspaceInvite.created_by_id)
        .where(WorkspaceInvite.token_hash == hash_token(token))
    ).one_or_none()
    if row is None or not _is_active(row[0], _now()):
        raise NotFoundError("This invite link is invalid or has expired", code="invite_invalid")
    inv, ws_name, inviter_name = row
    return InvitePreview(
        workspace_name=ws_name,
        role=inv.role,
        inviter_name=inviter_name,
        allowed_domain=inv.allowed_domain,
        expires_at=inv.expires_at,
    )


def redeem_for_user(
    db: Session, *, token: str, user: User
) -> tuple[Workspace, WorkspaceRole, bool]:
    """Validates and consumes an invite for `user` inside the caller's transaction."""
    now = _now()
    inv = db.scalar(
        select(WorkspaceInvite)
        .where(WorkspaceInvite.token_hash == hash_token(token))
        .with_for_update()
    )
    if not _is_active(inv, now):
        raise NotFoundError("This invite link is invalid or has expired", code="invite_invalid")
    if inv.allowed_domain:
        user_domain = user.email.rsplit("@", 1)[-1].lower()
        if user_domain != inv.allowed_domain:
            raise PermissionDenied(
                f"This invite requires a @{inv.allowed_domain} email address",
                code="invite_domain_mismatch",
            )
    ws = db.get(Workspace, inv.workspace_id)
    if ws is None:
        raise NotFoundError("This invite link is invalid or has expired", code="invite_invalid")
    existing = db.scalar(
        select(WorkspaceMember).where(
            WorkspaceMember.workspace_id == ws.id, WorkspaceMember.user_id == user.id
        )
    )
    if existing is not None:
        # Already a member: preserve their existing role (never downgrade) and don't burn a use.
        return ws, existing.role, False
    db.add(WorkspaceMember(workspace_id=ws.id, user_id=user.id, role=inv.role))
    inv.uses_count += 1
    inv.last_used_at = now
    audit_service.record(
        db,
        action="workspace.member_joined",
        actor_type=ActorType.USER,
        actor_id=user.id,
        workspace_id=ws.id,
        resource_type="user",
        resource_id=user.id,
        meta={"role": inv.role.value, "invite_id": str(inv.id)},
    )
    return ws, inv.role, True


def accept_invite(
    db: Session, *, token: str, user: User
) -> tuple[Workspace, WorkspaceRole]:
    ws, role, _ = redeem_for_user(db, token=token, user=user)
    db.commit()
    return ws, role
