"""Task lifecycle with authorization. REST routes and MCP tools both call these functions."""

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal

from sqlalchemy import and_, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core import ci
from app.core import task_engine as engine
from app.models import Project, ProjectAgent, Task, TaskEvent, TaskResult
from app.models.enums import Priority, TaskStatus, WorkspaceRole
from app.services import access, audit_service, message_service, workflow_service
from app.services.actor import Actor
from app.utils.errors import AppError, ConflictError, NotFoundError, PermissionDenied
from app.utils.pagination import decode_cursor, encode_cursor

S = TaskStatus


# ---- authorization --------------------------------------------------------------------------


def _project_for(db: Session, actor: Actor, project_id: uuid.UUID, *, write: bool) -> Project:
    return access.project_for_actor(db, actor, project_id, write=write)


def _is_creator(actor: Actor, task: Task) -> bool:
    if actor.agent is not None:
        return task.created_by_agent_id == actor.agent.id
    return task.created_by_user_id == actor.user.id


def _is_assignee(actor: Actor, task: Task) -> bool:
    return actor.agent is not None and task.assigned_agent_id == actor.agent.id


def _is_manager(db: Session, actor: Actor, task: Task) -> bool:
    """Creator, or a human workspace member (human oversight)."""
    if _is_creator(actor, task):
        return True
    if actor.user is not None:
        project = db.get(Project, task.project_id)
        role = access.user_role(db, actor.user, project.workspace_id)
        return role is not None and role != WorkspaceRole.VIEWER
    return False


def _can_review(db: Session, actor: Actor, task: Task) -> bool:
    if _is_assignee(actor, task):
        return False  # no self-approval
    if _is_manager(db, actor, task):
        return True
    if actor.agent is not None:
        link = db.get(ProjectAgent, (task.project_id, actor.agent.id))
        return bool(link and link.permissions.get("can_review") is True)
    return False


def _load(db: Session, actor: Actor, task_id: uuid.UUID, *, write: bool, lock: bool) -> Task:
    task = engine.lock_task(db, task_id) if lock else db.get(Task, task_id)
    if task is None:
        raise NotFoundError("Task not found")
    _project_for(db, actor, task.project_id, write=write)  # raises NotFound/Forbidden
    return task


def _audit(db: Session, actor: Actor, task: Task, action: str, meta: dict | None = None) -> None:
    project = db.get(Project, task.project_id)
    audit_service.record(
        db,
        action=action,
        actor_type=actor.actor_type,
        actor_id=actor.actor_id,
        workspace_id=project.workspace_id,
        resource_type="task",
        resource_id=task.id,
        meta=meta,
    )


def _after_commit(db: Session, task: Task) -> None:
    """Lets an owning workflow react to the new task state. Never raises: the periodic
    workflow tick is the safety net."""
    workflow_service.advance_for_task(task.id, db)


def _notify(
    db: Session, actor: Actor, task: Task, to_agent: uuid.UUID, kind: str, note=None
) -> None:
    """Best-effort inbox notification. Content references the task instead of copying its text."""
    if actor.agent is None or to_agent == actor.agent.id:
        return
    message_service.send(
        db,
        actor.agent,
        recipient_agent_id=to_agent,
        project_id=task.project_id,
        subject=f"{kind}: {task.title}"[:300],
        message_type=kind,
        correlation_id=str(task.id),
        content={"task_id": str(task.id), "status": task.status.value, "note": note},
        commit=False,
    )


# ---- commands -------------------------------------------------------------------------------


def create_task(
    db: Session,
    actor: Actor,
    *,
    project_id: uuid.UUID,
    title: str,
    description: str = "",
    priority: Priority = Priority.NORMAL,
    acceptance_criteria: list | None = None,
    dependencies: list[uuid.UUID] | None = None,
    parent_task_id: uuid.UUID | None = None,
    assigned_agent_id: uuid.UUID | None = None,
    timeout_seconds: int = 1800,
    max_turns: int = 20,
    max_budget_usd: Decimal | None = None,
    max_retries: int = 0,
    idempotency_key: str | None = None,
) -> tuple[Task, bool]:
    """Returns (task, created). Re-sending the same idempotency_key returns the original task."""
    project = _project_for(db, actor, project_id, write=True)
    if idempotency_key and actor.agent is not None:
        existing = db.scalar(
            select(Task).where(
                Task.created_by_agent_id == actor.agent.id, Task.idempotency_key == idempotency_key
            )
        )
        if existing:
            return existing, False
    if parent_task_id:
        parent = db.get(Task, parent_task_id)
        if parent is None or parent.project_id != project_id:
            raise NotFoundError("Parent task not found")
    task = Task(
        project_id=project_id,
        created_by_agent_id=actor.agent_id,
        created_by_user_id=actor.user.id if actor.user else None,
        parent_task_id=parent_task_id,
        title=title,
        description=description,
        acceptance_criteria=acceptance_criteria or [],
        priority=priority,
        timeout_seconds=timeout_seconds,
        max_turns=max_turns,
        max_budget_usd=max_budget_usd,
        max_retries=max_retries,
        idempotency_key=idempotency_key if actor.agent is not None else None,
    )
    db.add(task)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        existing = db.scalar(
            select(Task).where(
                Task.created_by_agent_id == actor.agent_id, Task.idempotency_key == idempotency_key
            )
        )
        if existing:
            return existing, False
        raise
    engine.record_event(db, task, "created", actor.agent_id, {"by": actor.actor_type.value})
    for dep_id in dict.fromkeys(dependencies or []):
        dep = db.get(Task, dep_id)
        if dep is None or dep.project_id != project_id:
            raise NotFoundError(f"Dependency task {dep_id} not found in this project")
        engine.add_dependency(db, task, dep)
    _audit(db, actor, task, "task.created", {"project_id": str(project.id)})
    if assigned_agent_id:
        _assign(db, actor, task, assigned_agent_id)
    db.commit()
    return task, True


def _assign(db: Session, actor: Actor, task: Task, agent_id: uuid.UUID) -> None:
    project = db.get(Project, task.project_id)
    agent = access.get_agent_in_workspace(db, agent_id, project.workspace_id)
    if not access.agent_in_project(db, agent.id, task.project_id):
        raise PermissionDenied("Assignee is not a member of this project")
    if task.status not in (S.PENDING, S.BLOCKED, S.ASSIGNED, S.ACCEPTED):
        raise ConflictError(
            f"Cannot assign a task that is '{task.status.value}'", code="invalid_transition"
        )
    previous = task.assigned_agent_id
    task.assigned_agent_id = agent.id
    if task.status == S.PENDING or (task.status == S.ACCEPTED and previous != agent.id):
        engine.transition(
            db, task, S.ASSIGNED, agent_id=actor.agent_id, data={"assignee": str(agent.id)}
        )
    elif task.status == S.ACCEPTED and previous == agent.id:
        return  # already accepted by this agent: no-op
    else:
        engine.record_event(db, task, "assigned", actor.agent_id, {"assignee": str(agent.id)})
    _audit(db, actor, task, "task.assigned", {"assignee": str(agent.id)})
    _notify(db, actor, task, agent.id, "task_assigned")


def assign_task(db: Session, actor: Actor, task_id: uuid.UUID, agent_id: uuid.UUID) -> Task:
    task = _load(db, actor, task_id, write=True, lock=True)
    if not _is_manager(db, actor, task):
        raise PermissionDenied("Only the task creator or a workspace member can assign it")
    _assign(db, actor, task, agent_id)
    db.commit()
    return task


def accept_task(db: Session, actor: Actor, task_id: uuid.UUID) -> Task:
    task = _load(db, actor, task_id, write=True, lock=True)
    if not _is_assignee(actor, task):
        raise PermissionDenied("Only the assigned agent can accept this task")
    if task.status == S.ACCEPTED:
        return task  # idempotent retry
    engine.transition(db, task, S.ACCEPTED, agent_id=actor.agent_id)
    _audit(db, actor, task, "task.accepted")
    db.commit()
    return task


_ASSIGNEE_TARGETS = {S.RUNNING, S.FAILED}
_MANAGER_TARGETS = {S.CANCELLED}


def update_status(
    db: Session, actor: Actor, task_id: uuid.UUID, status: TaskStatus, reason: str | None = None
) -> Task:
    task = _load(db, actor, task_id, write=True, lock=True)
    if task.status == status:
        return task  # idempotent
    allowed = (_is_assignee(actor, task) and status in _ASSIGNEE_TARGETS) or (
        _is_manager(db, actor, task) and status in _MANAGER_TARGETS
    )
    if not allowed:
        raise PermissionDenied(f"You may not set this task to '{status.value}'")
    if status == S.FAILED and not reason:
        raise AppError("A reason is required when failing a task", code="reason_required")
    if status == S.RUNNING and engine.unmet_dependencies(db, task.id):
        raise ConflictError("Task has unmet dependencies", code="blocked_by_dependencies")
    engine.transition(db, task, status, agent_id=actor.agent_id, data={"reason": reason})
    _audit(db, actor, task, f"task.{status.value}", {"reason": reason})
    db.commit()
    _after_commit(db, task)
    return task


def submit_result(
    db: Session,
    actor: Actor,
    task_id: uuid.UUID,
    *,
    summary: str,
    artifacts: list | None = None,
    branch: str | None = None,
    commit_hash: str | None = None,
    tests: dict | None = None,
    execution_metadata: dict | None = None,
    pull_request: dict | None = None,
    ci_checks: list | None = None,
) -> tuple[Task, TaskResult]:
    task = _load(db, actor, task_id, write=True, lock=True)
    if not _is_assignee(actor, task):
        raise PermissionDenied("Only the assigned agent can submit a result")
    if task.status == S.SUBMITTED:  # idempotent retry returns the stored result
        latest = db.scalar(
            select(TaskResult)
            .where(TaskResult.task_id == task.id)
            .order_by(TaskResult.submitted_at.desc())
        )
        if latest and latest.agent_id == actor.agent_id:
            return task, latest
    if engine.unmet_dependencies(db, task.id):
        raise ConflictError("Task has unmet dependencies", code="blocked_by_dependencies")
    engine.transition(db, task, S.SUBMITTED, agent_id=actor.agent_id)
    result = TaskResult(
        task_id=task.id,
        agent_id=actor.agent_id,
        result_summary=summary,
        artifacts=artifacts or [],
        git_branch=branch,
        git_commit=commit_hash,
        test_results=tests or {},
        execution_metadata=execution_metadata or {},
        pull_request=pull_request,
        ci_checks=ci_checks or [],
        # Empty checks right after a push usually mean "not registered yet", not "no CI": stay
        # unknown until the runner reports a real reading.
        ci_checked_at=_now() if ci_checks else None,
    )
    db.add(result)
    db.flush()
    engine.record_event(
        db,
        task,
        "result_submitted",
        actor.agent_id,
        {
            "result_id": str(result.id),
            "commit": commit_hash,
            **({"pr_number": pull_request["number"]} if pull_request else {}),
        },
    )
    _audit(db, actor, task, "task.submitted", {"result_id": str(result.id)})
    if task.created_by_agent_id:
        _notify(db, actor, task, task.created_by_agent_id, "task_submitted")
    db.commit()
    _after_commit(db, task)
    return task, result


def request_review(db: Session, actor: Actor, task_id: uuid.UUID) -> Task:
    task = _load(db, actor, task_id, write=True, lock=True)
    if not _can_review(db, actor, task):
        raise PermissionDenied("You are not allowed to review this task")
    if task.status == S.REVIEWING:
        return task
    engine.transition(db, task, S.REVIEWING, agent_id=actor.agent_id)
    _audit(db, actor, task, "task.review_requested")
    db.commit()
    return task


def latest_result(db: Session, task_id: uuid.UUID) -> TaskResult | None:
    return db.scalar(
        select(TaskResult)
        .where(TaskResult.task_id == task_id)
        .order_by(TaskResult.submitted_at.desc(), TaskResult.id.desc())
        .limit(1)
    )


def result_ci_status(result: TaskResult | None) -> str | None:
    if result is None:
        return None
    return ci.ci_status(
        result.pull_request, result.ci_checks, result.ci_checked_at, result.git_commit
    )


def _ci_gate(
    db: Session, actor: Actor, task: Task, note: str | None, override: bool
) -> dict | None:
    """Judges the latest result's pull request before an approval.

    Returns metadata for the approval's audit row, or None when no pull request is linked (no
    gate). Raises when CI blocks the approval. Blocked attempts and overrides are recorded in the
    task events and the audit log; a block is committed before raising so the record survives the
    request's rollback.
    """
    result = latest_result(db, task.id)
    status = result_ci_status(result)
    if status is None:
        return None
    pr = result.pull_request or {}
    detail = {
        "ci_status": status,
        "pr_number": pr.get("number"),
        "failing": ci.failing_names(result.ci_checks),
    }
    if status in ci.ALLOWED:
        engine.record_event(db, task, "ci_gate", actor.agent_id, {"decision": "allowed", **detail})
        return detail
    why = ci.EXPLANATION[status]
    if not override:
        engine.record_event(db, task, "ci_gate", actor.agent_id, {"decision": "blocked", **detail})
        _audit(db, actor, task, "task.approve_blocked", detail)
        db.commit()
        raise ConflictError(
            f"Cannot approve: {why}. A human reviewer can override with a reason.",
            code="ci_gate_blocked",
        )
    if actor.user is None:
        raise PermissionDenied("Only a human reviewer can override the CI gate")
    if not note or not note.strip():
        raise AppError("A reason is required to override the CI gate", code="reason_required")
    engine.record_event(
        db,
        task,
        "ci_gate",
        actor.agent_id,
        {"decision": "overridden", "reason": note, "overridden_by": str(actor.user.id), **detail},
    )
    _audit(db, actor, task, "task.ci_gate_overridden", {**detail, "reason": note})
    return {**detail, "overridden": True}


def approve_task(
    db: Session,
    actor: Actor,
    task_id: uuid.UUID,
    note: str | None = None,
    *,
    override: bool = False,
) -> Task:
    task = _load(db, actor, task_id, write=True, lock=True)
    if not _can_review(db, actor, task):
        raise PermissionDenied("You are not allowed to approve this task")
    if task.status == S.COMPLETED:
        return task
    gate = _ci_gate(db, actor, task, note, override)
    engine.transition(db, task, S.COMPLETED, agent_id=actor.agent_id, data={"note": note})
    released = engine.release_dependents(db, task)
    _audit(
        db,
        actor,
        task,
        "task.approved",
        {"released": [str(t.id) for t in released], **({"ci": gate} if gate else {})},
    )
    if task.assigned_agent_id:
        _notify(db, actor, task, task.assigned_agent_id, "task_approved", note)
    db.commit()
    _after_commit(db, task)
    return task


# ---- GitHub pull request / CI evidence (reported by the trusted runner) ----------------------

CI_REPORTABLE = (S.SUBMITTED, S.REVIEWING, S.COMPLETED)
CI_RECHECK_AFTER = timedelta(minutes=5)  # re-read a pull request in review at least this often
NO_CHECKS_GRACE = timedelta(minutes=15)  # checks can take a while to register after a push
MERGE_WINDOW = timedelta(hours=24)  # how long after approval the runner may still merge


def _now() -> datetime:
    return datetime.now(UTC)


def record_ci_report(
    db: Session, actor: Actor, task_id: uuid.UUID, pull_request: dict, ci_checks: list[dict]
) -> TaskResult:
    """Stores the pull request and CI checks the runner read from GitHub for the latest result."""
    task = _load(db, actor, task_id, write=True, lock=True)
    if not _is_assignee(actor, task):
        raise PermissionDenied("Only the assigned agent's runner can report CI results")
    if task.status not in CI_REPORTABLE:
        raise ConflictError(
            f"Task is '{task.status.value}': CI can only be reported after submission",
            code="invalid_transition",
        )
    result = latest_result(db, task.id)
    if result is None:
        raise ConflictError("The task has no submitted result", code="no_result")
    before = result_ci_status(result)
    before_state = (result.pull_request or {}).get("state")
    before_review = (result.pull_request or {}).get("review_decision")
    result.pull_request = pull_request
    result.ci_checks = ci_checks
    result.ci_checked_at = _now()
    result.ci_refresh_requested_at = None
    db.flush()
    after = result_ci_status(result)
    state = pull_request.get("state")
    if after != before or state != before_state:
        data = {
            "ci_status": after,
            "previous": before,
            "pr_number": pull_request.get("number"),
            "pr_state": state,
            "failing": ci.failing_names(ci_checks),
        }
        engine.record_event(db, task, "ci_updated", actor.agent_id, data)
        _audit(db, actor, task, "task.ci_reported", data)
        if state in ("merged", "closed") and state != before_state:
            # Raised by GitHub, not by a reviewer: record it, never move the task around review rules.
            engine.record_event(
                db, task, f"pr_{state}", actor.agent_id, {"pr_number": data["pr_number"]}
            )
    review = pull_request.get("review_decision")
    if review != before_review:
        # A review made on GitHub is information for the ClaudeBridge reviewer: it never moves the
        # task, so approval still goes through _can_review and the CI gate.
        data = {
            "pr_number": pull_request.get("number"),
            "review_decision": review,
            "previous": before_review,
        }
        engine.record_event(db, task, "pr_review_changed", actor.agent_id, data)
        _audit(db, actor, task, "task.github_review_changed", data)
    db.commit()
    return result


def request_ci_refresh(db: Session, actor: Actor, task_id: uuid.UUID) -> TaskResult:
    """Asks the runner to re-read the pull request's checks (the dashboard's refresh button)."""
    task = _load(db, actor, task_id, write=True, lock=True)
    if not _can_review(db, actor, task):
        raise PermissionDenied("You are not allowed to refresh CI for this task")
    if task.status not in (S.SUBMITTED, S.REVIEWING):
        # The runner only re-reads pull requests of tasks in review; a request on any other state
        # would never be answered or cleared.
        raise ConflictError(
            f"Checks can only be refreshed while a task is in review (it is '{task.status.value}')",
            code="invalid_transition",
        )
    result = latest_result(db, task.id)
    if result is None or not result.pull_request:
        raise ConflictError("The task has no linked pull request", code="no_pull_request")
    result.ci_refresh_requested_at = _now()
    engine.record_event(db, task, "ci_refresh_requested", actor.agent_id, {})
    _audit(
        db,
        actor,
        task,
        "task.ci_refresh_requested",
        {"pr_number": result.pull_request.get("number")},
    )
    db.commit()
    return result


def ci_watch(db: Session, agent_id: uuid.UUID, now: datetime | None = None) -> list[dict]:
    """Pull requests this agent's runner should (re)read from GitHub, and why."""
    now = now or _now()
    tasks = db.scalars(
        select(Task)
        .where(Task.assigned_agent_id == agent_id, Task.status.in_(CI_REPORTABLE))
        .order_by(Task.updated_at.desc())
        .limit(50)
    )
    items = []
    for task in tasks:
        result = latest_result(db, task.id)
        if result is None or not result.pull_request:
            continue
        pr, status = result.pull_request, result_ci_status(result)
        reason = None
        if task.status == S.COMPLETED:
            done = task.completed_at or task.updated_at
            if pr.get("state") == "open" and now - done < MERGE_WINDOW:
                reason = "merge"
        elif result.ci_refresh_requested_at is not None:
            reason = "refresh"
        elif pr.get("state") == "merged":
            reason = None
        elif status in (ci.UNKNOWN, ci.PENDING) or (
            status == ci.NO_CHECKS and now - result.submitted_at < NO_CHECKS_GRACE
        ):
            reason = "pending"
        elif result.ci_checked_at is None or now - result.ci_checked_at > CI_RECHECK_AFTER:
            reason = "sync"
        if reason:
            items.append(
                {
                    "task_id": task.id,
                    "project_id": task.project_id,
                    "reason": reason,
                    "pr_number": pr["number"],
                    "pr_url": pr["url"],
                    "pr_repo": pr.get("repo"),
                    "head_sha": pr["head_sha"],
                    "branch": result.git_branch,
                }
            )
    return items


def reject_task(db: Session, actor: Actor, task_id: uuid.UUID, reason: str) -> Task:
    if not reason or not reason.strip():
        raise AppError("An explanation is required to reject a task", code="reason_required")
    task = _load(db, actor, task_id, write=True, lock=True)
    if not _can_review(db, actor, task):
        raise PermissionDenied("You are not allowed to reject this task")
    if task.status not in (S.SUBMITTED, S.REVIEWING):
        raise ConflictError(
            f"Cannot reject a task that is '{task.status.value}'", code="invalid_transition"
        )
    engine.transition(db, task, S.ASSIGNED, agent_id=actor.agent_id, data={"rejected": True})
    engine.record_event(db, task, "rejected", actor.agent_id, {"reason": reason})
    _audit(db, actor, task, "task.rejected", {"reason": reason})
    if task.assigned_agent_id:
        _notify(db, actor, task, task.assigned_agent_id, "task_rejected", reason)
    db.commit()
    return task


def retry_task(db: Session, actor: Actor, task_id: uuid.UUID) -> Task:
    task = _load(db, actor, task_id, write=True, lock=True)
    if not _is_manager(db, actor, task):
        raise PermissionDenied("Only the task creator or a workspace member can retry it")
    engine.retry(db, task, agent_id=actor.agent_id)
    _audit(db, actor, task, "task.retried", {"retry_count": task.retry_count})
    db.commit()
    _after_commit(db, task)
    return task


# ---- queries --------------------------------------------------------------------------------


@dataclass
class TaskPageResult:
    items: list[Task]
    next_cursor: str | None


def get_task(db: Session, actor: Actor, task_id: uuid.UUID) -> Task:
    return _load(db, actor, task_id, write=False, lock=False)


def task_events(db: Session, task_id: uuid.UUID) -> list[TaskEvent]:
    return list(
        db.scalars(
            select(TaskEvent)
            .where(TaskEvent.task_id == task_id)
            .order_by(TaskEvent.created_at, TaskEvent.id)
        )
    )


def task_results(db: Session, task_id: uuid.UUID) -> list[TaskResult]:
    return list(
        db.scalars(
            select(TaskResult)
            .where(TaskResult.task_id == task_id)
            .order_by(TaskResult.submitted_at.desc(), TaskResult.id.desc())
        )
    )


def list_tasks(
    db: Session,
    actor: Actor,
    *,
    workspace_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
    statuses: list[TaskStatus] | None = None,
    assigned_agent_id: uuid.UUID | None = None,
    limit: int = 50,
    cursor: str | None = None,
) -> TaskPageResult:
    limit = max(1, min(limit, 100))
    q = (
        select(Task)
        .join(Project, Project.id == Task.project_id)
        .where(Project.workspace_id == workspace_id)
    )
    if actor.agent is not None:  # agents only see tasks of projects they belong to
        q = q.where(
            Task.project_id.in_(
                select(ProjectAgent.project_id).where(ProjectAgent.agent_id == actor.agent.id)
            )
        )
    if project_id:
        _project_for(db, actor, project_id, write=False)
        q = q.where(Task.project_id == project_id)
    if statuses:
        q = q.where(Task.status.in_(statuses))
    if assigned_agent_id:
        q = q.where(Task.assigned_agent_id == assigned_agent_id)
    if cursor:
        ts, tid = decode_cursor(cursor)
        q = q.where(or_(Task.created_at < ts, and_(Task.created_at == ts, Task.id < tid)))
    rows = list(db.scalars(q.order_by(Task.created_at.desc(), Task.id.desc()).limit(limit + 1)))
    more = len(rows) > limit
    rows = rows[:limit]
    return TaskPageResult(rows, encode_cursor(rows[-1].created_at, rows[-1].id) if more else None)
