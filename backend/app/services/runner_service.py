"""Runner dispatch: atomic task claiming, job heartbeats/progress, completion, failure, recovery.

Design:
- A *claim* moves a task assigned/accepted -> running AND inserts a RunnerJob in one transaction,
  under the task row lock. The partial unique index `uq_runner_jobs_task_id_active` is the final
  backstop: even a buggy caller cannot create two active jobs for one task.
- An agent runs at most one job at a time (max_concurrent_jobs = 1), serialized per agent with a
  transaction-scoped advisory lock.
- Jobs that stop heartbeating are recovered (job -> stale, task -> assigned again) so a crashed or
  disconnected runner never leaves a task stuck 'running'. Recovery is run lazily by every claim and
  periodically by a background sweeper.
"""

import logging
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import case, func, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, aliased

from app.config import get_settings
from app.core import task_engine as engine
from app.models import Agent, Project, RunnerJob, Task, TaskDependency, TaskEvent, TaskResult
from app.models.enums import ActorType, AgentStatus, Priority, RunnerJobStatus, TaskStatus
from app.schemas.runner import (
    ClaimResponse,
    DependencyResultOut,
    JobHeartbeatResponse,
    JobLimitsOut,
    JobOut,
    ProjectContextOut,
    RunnerConfigOut,
)
from app.services import audit_service, task_service
from app.services.actor import Actor
from app.services.presenters import task_out
from app.utils.errors import AppError, ConflictError, NotFoundError, PermissionDenied

log = logging.getLogger("claudebridge.runner_service")
S = TaskStatus
J = RunnerJobStatus
ACTIVE_JOB = (J.CLAIMED, J.RUNNING)
CLAIMABLE = (S.ASSIGNED, S.ACCEPTED)

_PRIORITY_RANK = case(
    (Task.priority == Priority.URGENT, 4),
    (Task.priority == Priority.HIGH, 3),
    (Task.priority == Priority.NORMAL, 2),
    else_=1,
)


def _now() -> datetime:
    return datetime.now(UTC)


def _advance_workflows(task_ids: list[uuid.UUID]) -> None:
    """Tells the workflow engine that tasks reached a failed/cancelled state (after our commit).

    Optimization only: the periodic workflow tick is the correctness backstop. Lock order rule:
    this code never holds a task lock while the workflow engine takes its own locks.
    """
    try:
        from app.services import workflow_service  # defined by the workflow milestone
    except ImportError:
        return
    advance = getattr(workflow_service, "advance_for_task", None)
    if advance is None:
        return
    for task_id in task_ids:
        try:
            advance(task_id)
        except Exception:  # never let workflow bookkeeping break runner reporting
            log.exception("workflow advance failed for task %s", task_id)


def runner_config() -> RunnerConfigOut:
    s = get_settings()
    return RunnerConfigOut(
        poll_interval_seconds=s.runner_poll_interval_seconds,
        heartbeat_interval_seconds=s.runner_heartbeat_interval_seconds,
        stale_after_seconds=s.runner_stale_after_seconds,
    )


def _audit(db: Session, agent: Agent, action: str, job: RunnerJob, meta: dict | None = None):
    audit_service.record(
        db,
        action=action,
        actor_type=ActorType.AGENT,
        actor_id=agent.id,
        workspace_id=agent.workspace_id,
        resource_type="runner_job",
        resource_id=job.id,
        meta={
            "task_id": str(job.task_id),
            **({"host_id": str(agent.host_id)} if agent.host_id else {}),
            **(meta or {}),
        },
    )


# ---- stale recovery ---------------------------------------------------------------------------


def recover_stale_jobs(db: Session, *, now: datetime | None = None) -> int:
    """Marks jobs without a recent heartbeat as stale and returns their tasks to 'assigned'.

    A task that keeps killing its runners is failed after `runner_max_stale_recoveries` attempts
    instead of being retried forever. Returns the number of jobs recovered.
    """
    s = get_settings()
    now = now or _now()
    cutoff = now - timedelta(seconds=s.runner_stale_after_seconds)
    last_seen = func.coalesce(RunnerJob.last_heartbeat_at, RunnerJob.started_at)
    stale = db.scalars(
        select(RunnerJob)
        .where(RunnerJob.status.in_(ACTIVE_JOB), last_seen < cutoff)
        .with_for_update(skip_locked=True)
    ).all()
    failed_ids: list[uuid.UUID] = []
    for job in stale:
        task = engine.lock_task(db, job.task_id)
        job.status = J.STALE
        job.finished_at = now
        engine.record_event(
            db,
            task,
            "job_stale",
            job.agent_id,
            {"job_id": str(job.id), "attempt": job.attempt_number},
        )
        if task.status == S.RUNNING:
            stale_attempts = db.scalar(
                select(func.count())
                .select_from(RunnerJob)
                .where(RunnerJob.task_id == task.id, RunnerJob.status == J.STALE)
            )
            if stale_attempts >= s.runner_max_stale_recoveries:
                engine.transition(
                    db,
                    task,
                    S.FAILED,
                    agent_id=job.agent_id,
                    data={"reason": f"runner stopped responding {stale_attempts} times"},
                )
                failed_ids.append(task.id)
            else:
                engine.transition(
                    db,
                    task,
                    S.ASSIGNED,
                    agent_id=job.agent_id,
                    data={"reason": "runner_heartbeat_lost", "job_id": str(job.id)},
                )
        audit_service.record(
            db,
            action="runner.job_stale",
            actor_type=ActorType.SYSTEM,
            workspace_id=db.get(Agent, job.agent_id).workspace_id,
            resource_type="runner_job",
            resource_id=job.id,
            meta={"task_id": str(job.task_id)},
        )
    if stale:
        db.commit()
        _advance_workflows(failed_ids)
    return len(stale)


# ---- claiming ---------------------------------------------------------------------------------


def _active_job_for_agent(db: Session, agent_id: uuid.UUID) -> RunnerJob | None:
    return db.scalar(
        select(RunnerJob).where(RunnerJob.agent_id == agent_id, RunnerJob.status.in_(ACTIVE_JOB))
    )


def _lock_agent(db: Session, agent_id: uuid.UUID) -> None:
    """Serializes concurrent claims by the same agent (max one active job)."""
    db.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:k, 0))"), {"k": str(agent_id)})


def _eligible_task_ids(db: Session, agent: Agent) -> list[uuid.UUID]:
    dep = aliased(Task)
    q = (
        select(Task.id)
        .where(
            Task.assigned_agent_id == agent.id,
            Task.status.in_(CLAIMABLE),
            ~select(RunnerJob.id)
            .where(RunnerJob.task_id == Task.id, RunnerJob.status.in_(ACTIVE_JOB))
            .exists(),
            ~select(TaskDependency.id)
            .join(dep, dep.id == TaskDependency.depends_on_task_id)
            .where(TaskDependency.task_id == Task.id, dep.status != S.COMPLETED)
            .exists(),
        )
        .order_by(_PRIORITY_RANK.desc(), Task.created_at, Task.id)
        .limit(10)
    )
    return list(db.scalars(q))


def claim_next(db: Session, agent: Agent) -> ClaimResponse | None:
    """Claims the agent's highest-priority eligible task, or returns None if there is nothing to do."""
    recover_stale_jobs(db)
    _lock_agent(db, agent.id)
    if _active_job_for_agent(db, agent.id) is not None:
        db.rollback()
        return None  # one job at a time; a crashed job becomes claimable again once it goes stale
    for task_id in _eligible_task_ids(db, agent):
        try:
            return _claim(db, agent, task_id)
        except (ConflictError, IntegrityError):
            db.rollback()
            _lock_agent(db, agent.id)
            continue
    db.rollback()
    return None


def claim_task(db: Session, agent: Agent, task_id: uuid.UUID) -> ClaimResponse:
    """Claims one specific task (POST /tasks/{id}/claim)."""
    recover_stale_jobs(db)
    _lock_agent(db, agent.id)
    if _active_job_for_agent(db, agent.id) is not None:
        raise ConflictError("This agent already has an active job", code="agent_busy")
    try:
        return _claim(db, agent, task_id)
    except IntegrityError:
        db.rollback()
        raise ConflictError("Task is already claimed", code="already_claimed") from None


def _claim(db: Session, agent: Agent, task_id: uuid.UUID) -> ClaimResponse:
    task = engine.lock_task(db, task_id)
    project = db.get(Project, task.project_id)
    if project is None or project.workspace_id != agent.workspace_id:
        raise NotFoundError("Task not found")  # never reveal other workspaces' tasks
    if task.assigned_agent_id != agent.id:
        raise PermissionDenied("Task is not assigned to this agent")
    if task.status not in CLAIMABLE:
        raise ConflictError(
            f"Task is '{task.status.value}' and cannot be claimed", code="not_claimable"
        )
    if db.scalar(
        select(RunnerJob.id).where(RunnerJob.task_id == task.id, RunnerJob.status.in_(ACTIVE_JOB))
    ):
        raise ConflictError("Task is already claimed", code="already_claimed")
    if engine.unmet_dependencies(db, task.id):
        raise ConflictError("Task has unmet dependencies", code="blocked_by_dependencies")

    attempt = (
        db.scalar(
            select(func.coalesce(func.max(RunnerJob.attempt_number), 0)).where(
                RunnerJob.task_id == task.id
            )
        )
        + 1
    )
    engine.transition(db, task, S.RUNNING, agent_id=agent.id, data={"claimed_by_runner": True})
    job = RunnerJob(
        agent_id=agent.id,
        task_id=task.id,
        attempt_number=attempt,
        status=J.CLAIMED,
        last_heartbeat_at=_now(),
    )
    db.add(job)
    agent.status = AgentStatus.BUSY
    db.flush()
    _audit(db, agent, "runner.job_claimed", job, {"attempt": attempt})
    response = _claim_response(db, task, project, job)
    db.commit()
    return response


def _claim_response(db: Session, task: Task, project: Project, job: RunnerJob) -> ClaimResponse:
    deps = []
    for dep in db.scalars(
        select(Task)
        .join(TaskDependency, TaskDependency.depends_on_task_id == Task.id)
        .where(TaskDependency.task_id == task.id)
    ):
        result = db.scalar(
            select(TaskResult)
            .where(TaskResult.task_id == dep.id)
            .order_by(TaskResult.submitted_at.desc())
            .limit(1)
        )
        deps.append(
            DependencyResultOut(
                task_id=dep.id,
                title=dep.title,
                status=dep.status.value,
                summary=result.result_summary if result else None,
                git_branch=result.git_branch if result else None,
                git_commit=result.git_commit if result else None,
                artifacts=result.artifacts if result else [],
            )
        )
    rejection = db.scalar(
        select(TaskEvent)
        .where(TaskEvent.task_id == task.id, TaskEvent.event_type == "rejected")
        .order_by(TaskEvent.created_at.desc())
        .limit(1)
    )
    return ClaimResponse(
        job_id=job.id,
        attempt_number=job.attempt_number,
        task=task_out(db, task),
        project=ProjectContextOut(
            id=project.id,
            name=project.name,
            description=project.description,
            repository_url=project.repository_url,
        ),
        dependencies=deps,
        rework_feedback=(rejection.event_data.get("reason") if rejection else None),
        limits=JobLimitsOut(
            timeout_seconds=task.timeout_seconds,
            max_turns=task.max_turns,
            max_budget_usd=float(task.max_budget_usd) if task.max_budget_usd is not None else None,
        ),
        heartbeat_interval_seconds=get_settings().runner_heartbeat_interval_seconds,
    )


# ---- job lifecycle ----------------------------------------------------------------------------


def _own_job(db: Session, agent: Agent, job_id: uuid.UUID) -> RunnerJob:
    job = db.get(RunnerJob, job_id)
    if job is None or job.agent_id != agent.id:
        raise NotFoundError("Job not found")  # same answer for other agents' jobs
    return job


def _require_active(job: RunnerJob) -> None:
    if job.status not in ACTIVE_JOB:
        raise ConflictError(
            f"Job is '{job.status.value}'; stop executing this task", code="job_not_active"
        )


def heartbeat_job(db: Session, agent: Agent, job_id: uuid.UUID) -> JobHeartbeatResponse:
    job = _own_job(db, agent, job_id)
    _require_active(job)
    task = db.get(Task, job.task_id)
    job.last_heartbeat_at = _now()
    if job.status == J.CLAIMED:
        job.status = J.RUNNING
    db.commit()
    return JobHeartbeatResponse(
        job_status=job.status.value,
        task_status=task.status.value,
        cancel_requested=task.status != S.RUNNING,  # cancelled, reassigned or otherwise taken back
    )


def report_progress(
    db: Session, agent: Agent, job_id: uuid.UUID, message: str, percent: int | None, data: dict
) -> JobHeartbeatResponse:
    job = _own_job(db, agent, job_id)
    _require_active(job)
    task = db.get(Task, job.task_id)
    job.last_heartbeat_at = _now()
    if job.status == J.CLAIMED:
        job.status = J.RUNNING
    engine.record_event(
        db, task, "progress", agent.id, {"message": message, "percent": percent, **data}
    )
    db.commit()
    return JobHeartbeatResponse(
        job_status=job.status.value,
        task_status=task.status.value,
        cancel_requested=task.status != S.RUNNING,
    )


def complete_job(
    db: Session, agent: Agent, job_id: uuid.UUID, *, exit_code: int | None, **result
) -> JobOut:
    job = db.scalar(select(RunnerJob).where(RunnerJob.id == job_id).with_for_update())
    if job is None or job.agent_id != agent.id:
        raise NotFoundError("Job not found")
    if job.status == J.SUCCEEDED:  # idempotent retry of a completed report
        return JobOut(
            job_id=job.id,
            task_id=job.task_id,
            job_status=J.SUCCEEDED.value,
            task_status=db.get(Task, job.task_id).status.value,
        )
    _require_active(job)
    job.status = J.SUCCEEDED
    job.finished_at = _now()
    job.exit_code = exit_code
    job.result_metadata = {"execution": result.get("execution_metadata", {})}
    _audit(db, agent, "runner.job_completed", job, {"attempt": job.attempt_number})
    try:
        task, _ = task_service.submit_result(
            db, Actor(agent=agent), job.task_id, **_submit_args(result)
        )
    except AppError:
        db.rollback()
        raise
    _free_agent(db, agent)
    return JobOut(
        job_id=job.id, task_id=task.id, job_status=J.SUCCEEDED.value, task_status=task.status.value
    )


def _submit_args(r: dict) -> dict:
    return {
        "summary": r["summary"],
        "artifacts": r.get("artifacts"),
        "branch": r.get("branch"),
        "commit_hash": r.get("commit_hash"),
        "tests": r.get("tests"),
        "execution_metadata": r.get("execution_metadata"),
        "pull_request": r.get("pull_request"),
        "ci_checks": r.get("ci_checks"),
    }


def fail_job(
    db: Session,
    agent: Agent,
    job_id: uuid.UUID,
    *,
    error: str,
    exit_code: int | None,
    retryable: bool,
    cancelled: bool,
    metadata: dict,
) -> JobOut:
    job = db.scalar(select(RunnerJob).where(RunnerJob.id == job_id).with_for_update())
    if job is None or job.agent_id != agent.id:
        raise NotFoundError("Job not found")
    if job.status in (J.FAILED, J.CANCELLED):  # idempotent retry
        task = db.get(Task, job.task_id)
        return JobOut(
            job_id=job.id,
            task_id=task.id,
            job_status=job.status.value,
            task_status=task.status.value,
        )
    _require_active(job)
    task = engine.lock_task(db, job.task_id)
    job.status = J.CANCELLED if cancelled else J.FAILED
    job.finished_at = _now()
    job.exit_code = exit_code
    job.result_metadata = {"error": error[:2000], **metadata}
    will_retry = False
    if not cancelled and task.status == S.RUNNING:
        engine.transition(db, task, S.FAILED, agent_id=agent.id, data={"reason": error[:2000]})
        if retryable and task.retry_count < task.max_retries:
            engine.retry(db, task, agent_id=agent.id)  # failed -> assigned, consuming a retry
            will_retry = True
    elif cancelled:
        engine.record_event(db, task, "job_cancelled", agent.id, {"job_id": str(job.id)})
        if task.status == S.RUNNING:
            # The runner is releasing the task (e.g. graceful shutdown), not a human cancellation:
            # hand it back for another claim without consuming a retry.
            engine.transition(
                db, task, S.ASSIGNED, agent_id=agent.id, data={"reason": "runner_released"}
            )
    _audit(
        db,
        agent,
        "runner.job_cancelled" if cancelled else "runner.job_failed",
        job,
        {"attempt": job.attempt_number, "will_retry": will_retry},
    )
    _free_agent(db, agent)
    if task.status in (S.FAILED, S.CANCELLED):
        _advance_workflows([task.id])
    return JobOut(
        job_id=job.id,
        task_id=task.id,
        job_status=job.status.value,
        task_status=task.status.value,
        will_retry=will_retry,
    )


def _free_agent(db: Session, agent: Agent) -> None:
    agent.status = AgentStatus.IDLE
    db.commit()
