import uuid
from typing import Annotated

from fastapi import APIRouter, Query, status

from app.api.deps import AnyPrincipal, DbSession, resolve_workspace_id
from app.models.enums import ApprovalStatus
from app.schemas.workflows import ApprovalOut, ApprovalRequest
from app.services import approval_service

router = APIRouter(prefix="/approvals", tags=["approvals"])


@router.post("", response_model=ApprovalOut, status_code=status.HTTP_201_CREATED)
def request_approval(body: ApprovalRequest, principal: AnyPrincipal, db: DbSession) -> ApprovalOut:
    approval = approval_service.request_approval(
        db,
        principal,
        action_type=body.action_type,
        action_details=body.action_details,
        risk_level=body.risk_level,
        task_id=body.task_id,
        workspace_id=body.workspace_id,
    )
    return ApprovalOut.model_validate(approval)


@router.get("", response_model=list[ApprovalOut])
def list_approvals(
    principal: AnyPrincipal,
    db: DbSession,
    workspace_id: uuid.UUID | None = None,
    status_filter: Annotated[list[ApprovalStatus] | None, Query(alias="status")] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> list[ApprovalOut]:
    ws = resolve_workspace_id(db, principal, workspace_id)
    rows = approval_service.list_approvals(
        db, principal, workspace_id=ws, statuses=status_filter, limit=limit
    )
    return [ApprovalOut.model_validate(a) for a in rows]


@router.get("/{approval_id}", response_model=ApprovalOut)
def get_approval(approval_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> ApprovalOut:
    return ApprovalOut.model_validate(approval_service.get_approval(db, principal, approval_id))


@router.post("/{approval_id}/approve", response_model=ApprovalOut)
def approve(approval_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> ApprovalOut:
    return ApprovalOut.model_validate(approval_service.decide(db, principal, approval_id, True))


@router.post("/{approval_id}/reject", response_model=ApprovalOut)
def reject(approval_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> ApprovalOut:
    return ApprovalOut.model_validate(approval_service.decide(db, principal, approval_id, False))
