import uuid
from typing import Annotated

from fastapi import APIRouter, Query, status

from app.api.deps import AnyPrincipal, DbSession, resolve_workspace_id
from app.models.enums import WorkflowStatus
from app.schemas.workflows import (
    WorkflowCancelRequest,
    WorkflowCreateRequest,
    WorkflowDetail,
    WorkflowList,
    WorkflowOut,
    WorkflowResumeRequest,
)
from app.services import workflow_service
from app.services.presenters import workflow_detail

router = APIRouter(prefix="/workflows", tags=["workflows"])


@router.post("", response_model=WorkflowDetail, status_code=status.HTTP_201_CREATED)
def create_workflow(
    body: WorkflowCreateRequest, principal: AnyPrincipal, db: DbSession
) -> WorkflowDetail:
    wf = workflow_service.create_workflow(
        db,
        principal,
        project_id=body.project_id,
        name=body.name,
        description=body.description,
        steps=body.steps,
        sequential=body.sequential,
        on_failure=body.on_failure,
        auto_approve=body.auto_approve,
        budget_usd=body.budget_usd,
    )
    if body.execute:
        wf = workflow_service.execute_workflow(db, principal, wf.id)
    return workflow_detail(db, wf)


@router.get("", response_model=WorkflowList)
def list_workflows(
    principal: AnyPrincipal,
    db: DbSession,
    workspace_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    status_filter: Annotated[list[WorkflowStatus] | None, Query(alias="status")] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> WorkflowList:
    ws = resolve_workspace_id(db, principal, workspace_id)
    rows = workflow_service.list_workflows(
        db, principal, workspace_id=ws, project_id=project_id, statuses=status_filter, limit=limit
    )
    return WorkflowList(items=[WorkflowOut.model_validate(w) for w in rows])


@router.get("/{workflow_id}", response_model=WorkflowDetail)
def get_workflow(workflow_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> WorkflowDetail:
    return workflow_detail(db, workflow_service.get_workflow(db, principal, workflow_id))


@router.post("/{workflow_id}/execute", response_model=WorkflowDetail)
def execute(workflow_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> WorkflowDetail:
    return workflow_detail(db, workflow_service.execute_workflow(db, principal, workflow_id))


@router.post("/{workflow_id}/resume", response_model=WorkflowDetail)
def resume(
    workflow_id: uuid.UUID,
    principal: AnyPrincipal,
    db: DbSession,
    body: WorkflowResumeRequest | None = None,
) -> WorkflowDetail:
    wf = workflow_service.resume_workflow(
        db, principal, workflow_id, body.budget_usd if body else None
    )
    return workflow_detail(db, wf)


@router.post("/{workflow_id}/cancel", response_model=WorkflowDetail)
def cancel(
    workflow_id: uuid.UUID,
    principal: AnyPrincipal,
    db: DbSession,
    body: WorkflowCancelRequest | None = None,
) -> WorkflowDetail:
    wf = workflow_service.cancel_workflow(db, principal, workflow_id, body.reason if body else None)
    return workflow_detail(db, wf)
