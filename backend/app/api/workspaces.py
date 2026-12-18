import uuid
from datetime import datetime

from fastapi import APIRouter, Response, status
from pydantic import BaseModel, EmailStr, Field

from app.api.deps import CurrentUser, DbSession
from app.models.enums import WorkspaceRole
from app.services import invite_service, workspace_service

router = APIRouter(prefix="/workspaces", tags=["workspaces"])


class MemberOut(BaseModel):
    user_id: uuid.UUID
    email: str
    display_name: str
    role: WorkspaceRole
    avatar: str | None = None


class MemberAdd(BaseModel):
    email: EmailStr
    role: WorkspaceRole = WorkspaceRole.MEMBER


class RoleChange(BaseModel):
    role: WorkspaceRole


def _out(m: workspace_service.MemberView) -> MemberOut:
    return MemberOut(
        user_id=m.user_id,
        email=m.email,
        display_name=m.display_name,
        role=m.role,
        avatar=m.avatar,
    )


@router.get("/{workspace_id}/members", response_model=list[MemberOut])
def list_members(workspace_id: uuid.UUID, user: CurrentUser, db: DbSession) -> list[MemberOut]:
    return [_out(m) for m in workspace_service.list_members(db, user, workspace_id)]


@router.post(
    "/{workspace_id}/members", response_model=MemberOut, status_code=status.HTTP_201_CREATED
)
def add_member(
    workspace_id: uuid.UUID, body: MemberAdd, user: CurrentUser, db: DbSession
) -> MemberOut:
    return _out(
        workspace_service.add_member(db, user, workspace_id, email=body.email, role=body.role)
    )


@router.patch("/{workspace_id}/members/{user_id}", response_model=MemberOut)
def change_role(
    workspace_id: uuid.UUID, user_id: uuid.UUID, body: RoleChange, user: CurrentUser, db: DbSession
) -> MemberOut:
    return _out(workspace_service.change_role(db, user, workspace_id, user_id, body.role))


@router.delete("/{workspace_id}/members/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_member(
    workspace_id: uuid.UUID, user_id: uuid.UUID, user: CurrentUser, db: DbSession
) -> Response:
    workspace_service.remove_member(db, user, workspace_id, user_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


class InviteCreate(BaseModel):
    role: WorkspaceRole = WorkspaceRole.MEMBER
    expires_in_hours: int = Field(default=168, ge=1, le=2160)
    max_uses: int | None = Field(default=None, ge=1, le=1000)
    label: str | None = Field(default=None, max_length=80)
    allowed_domain: str | None = Field(default=None, max_length=253)


class InviteOut(BaseModel):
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


class InviteCreatedOut(BaseModel):
    invite: InviteOut
    token: str


def _invite_out(v: invite_service.InviteView) -> InviteOut:
    return InviteOut(
        id=v.id,
        workspace_id=v.workspace_id,
        label=v.label,
        role=v.role,
        allowed_domain=v.allowed_domain,
        token_prefix=v.token_prefix,
        max_uses=v.max_uses,
        uses_count=v.uses_count,
        expires_at=v.expires_at,
        last_used_at=v.last_used_at,
        revoked_at=v.revoked_at,
        created_at=v.created_at,
        created_by_name=v.created_by_name,
    )


@router.get("/{workspace_id}/invites", response_model=list[InviteOut])
def list_invites(workspace_id: uuid.UUID, user: CurrentUser, db: DbSession) -> list[InviteOut]:
    return [_invite_out(v) for v in invite_service.list_invites(db, user, workspace_id)]


@router.post(
    "/{workspace_id}/invites", response_model=InviteCreatedOut, status_code=status.HTTP_201_CREATED
)
def create_invite(
    workspace_id: uuid.UUID, body: InviteCreate, user: CurrentUser, db: DbSession
) -> InviteCreatedOut:
    view, token = invite_service.create_invite(
        db,
        user,
        workspace_id,
        role=body.role,
        expires_in_hours=body.expires_in_hours,
        max_uses=body.max_uses,
        label=body.label,
        allowed_domain=body.allowed_domain,
    )
    return InviteCreatedOut(invite=_invite_out(view), token=token)


@router.delete("/{workspace_id}/invites/{invite_id}", status_code=status.HTTP_204_NO_CONTENT)
def revoke_invite(
    workspace_id: uuid.UUID, invite_id: uuid.UUID, user: CurrentUser, db: DbSession
) -> Response:
    invite_service.revoke_invite(db, user, workspace_id, invite_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
