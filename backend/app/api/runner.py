import uuid

from fastapi import APIRouter, Response, status

from app.api.deps import CurrentAgent, DbSession
from app.schemas.runner import (
    CiWatchResponse,
    ClaimResponse,
    JobCompleteRequest,
    JobFailRequest,
    JobHeartbeatResponse,
    JobOut,
    JobProgressRequest,
    RunnerConfigOut,
)
from app.services import runner_service, task_service

router = APIRouter(tags=["runner"])


@router.get("/runner/config", response_model=RunnerConfigOut)
def get_config(agent: CurrentAgent) -> RunnerConfigOut:
    return runner_service.runner_config()


@router.post(
    "/runner/claim",
    response_model=ClaimResponse,
    responses={204: {"description": "Nothing to claim"}},
)
def claim_next(agent: CurrentAgent, db: DbSession):
    claimed = runner_service.claim_next(db, agent)
    if claimed is None:
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    return claimed


@router.post("/tasks/{task_id}/claim", response_model=ClaimResponse)
def claim_task(task_id: uuid.UUID, agent: CurrentAgent, db: DbSession) -> ClaimResponse:
    return runner_service.claim_task(db, agent, task_id)


@router.post("/runner/jobs/{job_id}/heartbeat", response_model=JobHeartbeatResponse)
def job_heartbeat(job_id: uuid.UUID, agent: CurrentAgent, db: DbSession) -> JobHeartbeatResponse:
    return runner_service.heartbeat_job(db, agent, job_id)


@router.post("/runner/jobs/{job_id}/progress", response_model=JobHeartbeatResponse)
def job_progress(
    job_id: uuid.UUID, body: JobProgressRequest, agent: CurrentAgent, db: DbSession
) -> JobHeartbeatResponse:
    return runner_service.report_progress(db, agent, job_id, body.message, body.percent, body.data)


@router.post("/runner/jobs/{job_id}/complete", response_model=JobOut)
def job_complete(
    job_id: uuid.UUID, body: JobCompleteRequest, agent: CurrentAgent, db: DbSession
) -> JobOut:
    return runner_service.complete_job(db, agent, job_id, **body.model_dump())


@router.post("/runner/jobs/{job_id}/fail", response_model=JobOut)
def job_fail(job_id: uuid.UUID, body: JobFailRequest, agent: CurrentAgent, db: DbSession) -> JobOut:
    return runner_service.fail_job(db, agent, job_id, **body.model_dump())


@router.get("/runner/ci-watch", response_model=CiWatchResponse)
def ci_watch(agent: CurrentAgent, db: DbSession) -> CiWatchResponse:
    """Pull requests of this agent's submitted tasks that the runner should re-read from GitHub."""
    return CiWatchResponse(items=task_service.ci_watch(db, agent.id))
