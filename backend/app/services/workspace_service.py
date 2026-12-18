"""Workspace membership management (who may act inside a workspace, and with which role)."""

import uuid
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import User, Workspace, WorkspaceMember
from app.models.enums import ActorType, WorkspaceRole
from app.services import access, audit_service
from app.utils.errors import AppError, ConflictError, NotFoundError, PermissionDenied

_ASSIGNABLE = {WorkspaceRole.ADMIN, WorkspaceRole.MEMBER, WorkspaceRole.VIEWER}


@dataclass
class MemberView:
    user_id: uuid.UUID
    email: str
    display_name: str
    role: WorkspaceRole
    avatar: str | None = None


def list_members(db: Session, user: User, workspace_id: uuid.UUID) -> list[MemberView]:
    access.require_workspace_role(db, user, workspace_id, WorkspaceRole.VIEWER)
    rows = db.execute(
        select(User, WorkspaceMember.role)
        .join(WorkspaceMember, WorkspaceMember.user_id == User.id)
        .where(WorkspaceMember.workspace_id == workspace_id)
        .order_by(WorkspaceMember.created_at)
    ).all()
    return [MemberView(u.id, u.email, u.display_name, r, u.avatar) for u, r in rows]


def check_can_grant(actor_role: WorkspaceRole, target_role: WorkspaceRole) -> None:
    if target_role not in _ASSIGNABLE:
        raise AppError("Role must be admin, member or viewer", code="invalid_role")
    # Only an owner may create admins; admins manage members and viewers.
    if target_role == WorkspaceRole.ADMIN and actor_role != WorkspaceRole.OWNER:
        raise PermissionDenied("Only the workspace owner can grant the admin role")


def add_member(
    db: Session, actor: User, workspace_id: uuid.UUID, *, email: str, role: WorkspaceRole
) -> MemberView:
    actor_role = access.require_workspace_role(db, actor, workspace_id, WorkspaceRole.ADMIN)
    check_can_grant(actor_role, role)
    target = db.scalar(select(User).where(User.email == email.strip().lower()))
    if target is None:
        raise NotFoundError("No account with that email. Ask them to sign up first.")
    db.add(WorkspaceMember(workspace_id=workspace_id, user_id=target.id, role=role))
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise ConflictError("That user is already a member of this workspace") from None
    audit_service.record(
        db,
        action="workspace.member_added",
        actor_type=ActorType.USER,
        actor_id=actor.id,
        workspace_id=workspace_id,
        resource_type="user",
        resource_id=target.id,
        meta={"role": role.value},
    )
    db.commit()
    return MemberView(target.id, target.email, target.display_name, role, target.avatar)


def _member_row(db: Session, workspace_id: uuid.UUID, user_id: uuid.UUID) -> WorkspaceMember:
    row = db.scalar(
        select(WorkspaceMember).where(
            WorkspaceMember.workspace_id == workspace_id, WorkspaceMember.user_id == user_id
        )
    )
    if row is None:
        raise NotFoundError("Member not found")
    return row


def change_role(
    db: Session, actor: User, workspace_id: uuid.UUID, user_id: uuid.UUID, role: WorkspaceRole
) -> MemberView:
    actor_role = access.require_workspace_role(db, actor, workspace_id, WorkspaceRole.ADMIN)
    check_can_grant(actor_role, role)
    row = _member_row(db, workspace_id, user_id)
    if row.role == WorkspaceRole.OWNER:
        raise PermissionDenied("The owner's role cannot be changed")
    if row.role == WorkspaceRole.ADMIN and actor_role != WorkspaceRole.OWNER:
        raise PermissionDenied("Only the workspace owner can change an admin")
    row.role = role
    audit_service.record(
        db,
        action="workspace.member_role_changed",
        actor_type=ActorType.USER,
        actor_id=actor.id,
        workspace_id=workspace_id,
        resource_type="user",
        resource_id=user_id,
        meta={"role": role.value},
    )
    db.commit()
    target = db.get(User, user_id)
    return MemberView(target.id, target.email, target.display_name, role, target.avatar)


def remove_member(db: Session, actor: User, workspace_id: uuid.UUID, user_id: uuid.UUID) -> None:
    actor_role = access.require_workspace_role(db, actor, workspace_id, WorkspaceRole.ADMIN)
    row = _member_row(db, workspace_id, user_id)
    ws = db.get(Workspace, workspace_id)
    if row.role == WorkspaceRole.OWNER or ws.owner_id == user_id:
        raise PermissionDenied("The workspace owner cannot be removed")
    if row.role == WorkspaceRole.ADMIN and actor_role != WorkspaceRole.OWNER:
        raise PermissionDenied("Only the workspace owner can remove an admin")
    db.delete(row)
    audit_service.record(
        db,
        action="workspace.member_removed",
        actor_type=ActorType.USER,
        actor_id=actor.id,
        workspace_id=workspace_id,
        resource_type="user",
        resource_id=user_id,
    )
    db.commit()
