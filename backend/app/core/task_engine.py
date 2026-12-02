"""Deterministic task state machine and dependency resolution.

No authorization lives here (see services/task_service.py): this module only knows which
transitions are legal and keeps dependency bookkeeping consistent. Callers must hold the task row
lock (`lock_task`) before transitioning so concurrent transitions serialize.
"""

import uuid
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core import event_dispatcher
from app.models import Project, Task, TaskDependency, TaskEvent
from app.models.enums import TaskStatus
from app.utils.errors import AppError, ConflictError, NotFoundError

S = TaskStatus

TRANSITIONS: dict[TaskStatus, frozenset[TaskStatus]] = {
    S.PENDING: frozenset({S.ASSIGNED, S.BLOCKED, S.CANCELLED}),
    S.BLOCKED: frozenset({S.PENDING, S.ASSIGNED, S.CANCELLED}),
    S.ASSIGNED: frozenset({S.ACCEPTED, S.RUNNING, S.PENDING, S.CANCELLED}),
    S.ACCEPTED: frozenset({S.RUNNING, S.SUBMITTED, S.FAILED, S.ASSIGNED, S.CANCELLED}),
    S.RUNNING: frozenset({S.SUBMITTED, S.FAILED, S.ASSIGNED, S.CANCELLED}),
    S.SUBMITTED: frozenset({S.REVIEWING, S.COMPLETED, S.ASSIGNED, S.CANCELLED}),
    S.REVIEWING: frozenset({S.COMPLETED, S.ASSIGNED, S.CANCELLED}),
    S.FAILED: frozenset({S.ASSIGNED, S.PENDING, S.CANCELLED}),
    S.COMPLETED: frozenset(),
    S.CANCELLED: frozenset(),
}
TERMINAL = frozenset({S.COMPLETED, S.CANCELLED})
# States in which the work is owned by an agent.
ACTIVE = frozenset({S.ASSIGNED, S.ACCEPTED, S.RUNNING, S.SUBMITTED, S.REVIEWING})


def _now() -> datetime:
    return datetime.now(UTC)


def lock_task(db: Session, task_id: uuid.UUID) -> Task:
    task = db.scalar(select(Task).where(Task.id == task_id).with_for_update())
    if task is None:
        raise NotFoundError("Task not found")
    return task


def record_event(
    db: Session, task: Task, event_type: str, agent_id: uuid.UUID | None = None, data=None
) -> TaskEvent:
    event = TaskEvent(
        task_id=task.id, agent_id=agent_id, event_type=event_type, event_data=data or {}
    )
    db.add(event)
    workspace_id = db.scalar(select(Project.workspace_id).where(Project.id == task.project_id))
    event_dispatcher.notify(
        db, workspace_id, "task.event", "task", task.id, {"event_type": event_type}
    )
    return event


def transition(
    db: Session,
    task: Task,
    to: TaskStatus,
    *,
    agent_id: uuid.UUID | None = None,
    data: dict | None = None,
) -> Task:
    """Applies a legal transition, stamps timestamps and records the event."""
    if to not in TRANSITIONS[task.status]:
        raise ConflictError(
            f"Cannot move task from '{task.status.value}' to '{to.value}'",
            code="invalid_transition",
        )
    previous = task.status
    task.status = to
    now = _now()
    if to == S.RUNNING and task.started_at is None:
        task.started_at = now
    if to in TERMINAL or to == S.FAILED:
        task.completed_at = now
    elif task.completed_at is not None:  # re-opened (retry / rework)
        task.completed_at = None
    record_event(
        db,
        task,
        "status_changed",
        agent_id,
        {"from": previous.value, "to": to.value, **(data or {})},
    )
    return task


# ---- dependencies ---------------------------------------------------------------------------


def dependency_ids(db: Session, task_id: uuid.UUID) -> list[uuid.UUID]:
    return list(
        db.scalars(
            select(TaskDependency.depends_on_task_id).where(TaskDependency.task_id == task_id)
        )
    )


def unmet_dependencies(db: Session, task_id: uuid.UUID) -> list[uuid.UUID]:
    return list(
        db.scalars(
            select(Task.id)
            .join(TaskDependency, TaskDependency.depends_on_task_id == Task.id)
            .where(TaskDependency.task_id == task_id, Task.status != S.COMPLETED)
        )
    )


def would_create_cycle(db: Session, task_id: uuid.UUID, depends_on_id: uuid.UUID) -> bool:
    """True if `depends_on_id` already (transitively) depends on `task_id`."""
    seen: set[uuid.UUID] = set()
    stack = [depends_on_id]
    while stack:
        current = stack.pop()
        if current == task_id:
            return True
        if current in seen:
            continue
        seen.add(current)
        stack.extend(dependency_ids(db, current))
    return False


def add_dependency(db: Session, task: Task, depends_on: Task) -> None:
    """Adds an edge. Only unstarted tasks (pending/blocked) may gain prerequisites."""
    if task.status not in (S.PENDING, S.BLOCKED):
        raise ConflictError(
            "Dependencies can only be added to pending or blocked tasks", code="invalid_dependency"
        )
    if depends_on.project_id != task.project_id:
        raise AppError("Dependencies must be in the same project", code="invalid_dependency")
    if depends_on.id == task.id or would_create_cycle(db, task.id, depends_on.id):
        raise AppError("Dependency would create a cycle", code="dependency_cycle")
    exists = db.scalar(
        select(TaskDependency.id).where(
            TaskDependency.task_id == task.id, TaskDependency.depends_on_task_id == depends_on.id
        )
    )
    if exists is None:
        db.add(TaskDependency(task_id=task.id, depends_on_task_id=depends_on.id))
        db.flush()
    if depends_on.status != S.COMPLETED and task.status == S.PENDING:
        transition(db, task, S.BLOCKED, data={"reason": "waiting_for_dependencies"})


def release_dependents(db: Session, completed: Task) -> list[Task]:
    """After `completed` finishes, unblock dependents whose prerequisites are now all complete."""
    released: list[Task] = []
    dependents = db.scalars(
        select(Task)
        .join(TaskDependency, TaskDependency.task_id == Task.id)
        .where(TaskDependency.depends_on_task_id == completed.id, Task.status == S.BLOCKED)
        .with_for_update()
    ).all()
    for dep in dependents:
        if not unmet_dependencies(db, dep.id):
            target = S.ASSIGNED if dep.assigned_agent_id else S.PENDING
            transition(db, dep, target, data={"reason": "dependencies_completed"})
            released.append(dep)
    return released


def retry(db: Session, task: Task, *, agent_id: uuid.UUID | None = None) -> Task:
    """failed -> assigned again, consuming one retry. Fails once retries are exhausted."""
    if task.status != S.FAILED:
        raise ConflictError("Only failed tasks can be retried", code="invalid_transition")
    if task.retry_count >= task.max_retries:
        raise ConflictError("Retry limit reached", code="retries_exhausted")
    task.retry_count += 1
    target = S.ASSIGNED if task.assigned_agent_id else S.PENDING
    return transition(db, task, target, agent_id=agent_id, data={"retry": task.retry_count})
