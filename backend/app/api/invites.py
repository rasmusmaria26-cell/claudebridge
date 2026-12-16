"""Public preview and authenticated acceptance for shareable workspace invite links."""

from datetime import datetime

from fastapi import APIRouter
from pydantic import BaseModel

from app.api.deps import CurrentUser, DbSession
from app.models.enums import WorkspaceRole
from app.schemas.auth import WorkspaceOut
from app.services import invite_service

router = APIRouter(prefix="/invites", tags=["invites"])


class InvitePreviewOut(BaseModel):
    workspace_name: str
    role: WorkspaceRole
    inviter_name: str | None
    allowed_domain: str | None
    expires_at: datetime


@router.get("/{token}", response_model=InvitePreviewOut)
def preview_invite(token: str, db: DbSession) -> InvitePreviewOut:
    p = invite_service.preview_invite(db, token)
    return InvitePreviewOut(
        workspace_name=p.workspace_name,
        role=p.role,
        inviter_name=p.inviter_name,
        allowed_domain=p.allowed_domain,
        expires_at=p.expires_at,
    )


@router.post("/{token}/accept", response_model=WorkspaceOut)
def accept_invite(token: str, user: CurrentUser, db: DbSession) -> WorkspaceOut:
    ws, role = invite_service.accept_invite(db, token=token, user=user)
    return WorkspaceOut(id=ws.id, name=ws.name, role=role.value)
