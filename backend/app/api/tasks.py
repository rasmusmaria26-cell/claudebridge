import uuid
from typing import Annotated

from fastapi import APIRouter, Query, Response, status

from app.api.deps import AnyPrincipal, CurrentAgent, DbSession, resolve_workspace_id
from app.models.enums import TaskStatus
from app.schemas.tasks import (
    CiReportRequest,
    TaskAssignRequest,
    TaskCreateRequest,
    TaskDetail,
    TaskOut,
    TaskPage,
    TaskResultOut,
    TaskReviewRequest,
    TaskStatusRequest,
    TaskSubmitRequest,
)
from app.services import task_service
from app.services.actor import Actor
from app.services.presenters import task_detail, task_out, task_out_many
from app.utils.errors import AppError

router = APIRouter(prefix="/tasks", tags=["tasks"])


@router.post("", response_model=TaskOut, status_code=status.HTTP_201_CREATED)
def create_task(
    body: TaskCreateRequest, principal: AnyPrincipal, db: DbSession, response: Response
) -> TaskOut:
    task, created = task_service.create_task(db, principal, **body.model_dump())
    if not created:
        response.status_code = status.HTTP_200_OK  # idempotent replay
    return task_out(db, task)


@router.get("", response_model=TaskPage)
def list_tasks(
    principal: AnyPrincipal,
    db: DbSession,
    workspace_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    status_filter: Annotated[list[TaskStatus] | None, Query(alias="status")] = None,
    assigned_agent_id: uuid.UUID | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: str | None = None,
) -> TaskPage:
    ws = resolve_workspace_id(db, principal, workspace_id)
    page = task_service.list_tasks(
        db,
        principal,
        workspace_id=ws,
        project_id=project_id,
        statuses=status_filter,
        assigned_agent_id=assigned_agent_id,
        limit=limit,
        cursor=cursor,
    )
    return TaskPage(items=task_out_many(db, page.items), next_cursor=page.next_cursor)


@router.get("/{task_id}", response_model=TaskDetail)
def get_task(task_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> TaskDetail:
    return task_detail(db, task_service.get_task(db, principal, task_id))


@router.post("/{task_id}/assign", response_model=TaskOut)
def assign(
    task_id: uuid.UUID, body: TaskAssignRequest, principal: AnyPrincipal, db: DbSession
) -> TaskOut:
    return task_out(db, task_service.assign_task(db, principal, task_id, body.agent_id))


@router.post("/{task_id}/accept", response_model=TaskOut)
def accept(task_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> TaskOut:
    return task_out(db, task_service.accept_task(db, principal, task_id))


@router.patch("/{task_id}/status", response_model=TaskOut)
def patch_status(
    task_id: uuid.UUID, body: TaskStatusRequest, principal: AnyPrincipal, db: DbSession
) -> TaskOut:
    task = task_service.update_status(db, principal, task_id, body.status, body.reason)
    return task_out(db, task)


@router.post("/{task_id}/submit", response_model=TaskResultOut)
def submit(
    task_id: uuid.UUID, body: TaskSubmitRequest, principal: AnyPrincipal, db: DbSession
) -> TaskResultOut:
    _, result = task_service.submit_result(
        db,
        principal,
        task_id,
        summary=body.summary,
        artifacts=body.artifacts,
        branch=body.branch,
        commit_hash=body.commit_hash,
        tests=body.tests,
        execution_metadata=body.execution_metadata,
    )
    return TaskResultOut.model_validate(result)


@router.post("/{task_id}/review", response_model=TaskOut)
def review(
    task_id: uuid.UUID, body: TaskReviewRequest, principal: AnyPrincipal, db: DbSession
) -> TaskOut:
    if body.action == "request_review":
        task = task_service.request_review(db, principal, task_id)
    elif body.action == "approve":
        task = task_service.approve_task(
            db, principal, task_id, body.reason, override=body.override
        )
    else:
        if not body.reason:
            raise AppError("A reason is required to reject a task", code="reason_required")
        task = task_service.reject_task(db, principal, task_id, body.reason)
    return task_out(db, task)


@router.post("/{task_id}/retry", response_model=TaskOut)
def retry(task_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> TaskOut:
    return task_out(db, task_service.retry_task(db, principal, task_id))


@router.post("/{task_id}/ci/refresh", response_model=TaskResultOut)
def refresh_ci(task_id: uuid.UUID, principal: AnyPrincipal, db: DbSession) -> TaskResultOut:
    """Asks the runner to re-read the pull request's checks from GitHub."""
    return TaskResultOut.model_validate(task_service.request_ci_refresh(db, principal, task_id))


@router.post("/{task_id}/ci", response_model=TaskResultOut)
def report_ci(
    task_id: uuid.UUID, body: CiReportRequest, agent: CurrentAgent, db: DbSession
) -> TaskResultOut:
    """Runner only: stores the pull request and CI checks it read from GitHub."""
    result = task_service.record_ci_report(
        db,
        Actor(agent=agent),
        task_id,
        body.pull_request.model_dump(),
        [c.model_dump() for c in body.ci_checks],
    )
    return TaskResultOut.model_validate(result)
