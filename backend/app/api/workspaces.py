import uuid

from fastapi import APIRouter, Response, status
from pydantic import BaseModel, EmailStr

from app.api.deps import CurrentUser, DbSession
from app.models.enums import WorkspaceRole
from app.services import workspace_service

router = APIRouter(prefix="/workspaces", tags=["workspaces"])


class MemberOut(BaseModel):
    user_id: uuid.UUID
    email: str
    display_name: str
    role: WorkspaceRole


class MemberAdd(BaseModel):
    email: EmailStr
    role: WorkspaceRole = WorkspaceRole.MEMBER


class RoleChange(BaseModel):
    role: WorkspaceRole


def _out(m: workspace_service.MemberView) -> MemberOut:
    return MemberOut(user_id=m.user_id, email=m.email, display_name=m.display_name, role=m.role)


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
