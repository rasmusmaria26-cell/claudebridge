"""Deterministic workflow orchestration.

`advance` is a pure state machine over persisted rows: no LLM, no in-memory state, idempotent.
It can be called any number of times (after a task changes, from a periodic tick, after a
restart) and always converges to the same result.

Lock order: workflow row first, then task rows. Task-side code never takes a workflow lock.
"""

import uuid
from datetime import UTC, datetime
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core import task_engine
from app.models import (
    Agent,
    Approval,
    Project,
    Task,
    TaskDependency,
    TaskResult,
    Workflow,
    WorkflowStep,
)
from app.models.enums import (
    ApprovalStatus,
    FailurePolicy,
    RiskLevel,
    StepStatus,
    TaskStatus,
    WorkflowStatus,
)
from app.services import message_service

SS = StepStatus
TERMINAL_STEPS = frozenset({SS.COMPLETED, SS.FAILED, SS.CANCELLED, SS.SKIPPED})
_DEAD = frozenset({SS.FAILED, SS.SKIPPED, SS.CANCELLED})


def _now() -> datetime:
    return datetime.now(UTC)


def lock_workflow(
    db: Session, workflow_id: uuid.UUID, *, skip_locked: bool = False
) -> Workflow | None:
    stmt = (
        select(Workflow).where(Workflow.id == workflow_id).with_for_update(skip_locked=skip_locked)
    )
    return db.scalar(stmt)


def load_steps(db: Session, wf: Workflow) -> list[WorkflowStep]:
    return list(
        db.scalars(
            select(WorkflowStep)
            .where(WorkflowStep.workflow_id == wf.id)
            .order_by(WorkflowStep.position)
        )
    )


def _set_step(step: WorkflowStep, status: StepStatus, reason: str | None = None) -> None:
    step.status = status
    step.status_reason = reason


def _task_cost(db: Session, task_id: uuid.UUID) -> Decimal:
    total = Decimal(0)
    for meta in db.scalars(
        select(TaskResult.execution_metadata).where(TaskResult.task_id == task_id)
    ):
        value = (meta or {}).get("cost_usd")
        if isinstance(value, int | float | str):
            try:
                total += max(Decimal(str(value)), Decimal(0))
            except ArithmeticError:
                pass
    return total


def _reserved(steps: list[WorkflowStep]) -> Decimal:
    return sum(
        (s.max_budget_usd or Decimal(0) for s in steps if s.status == SS.RUNNING), Decimal(0)
    )


def _expire_approval(db: Session, step: WorkflowStep) -> None:
    if step.approval_id:
        approval = db.get(Approval, step.approval_id)
        if approval and approval.status == ApprovalStatus.PENDING:
            approval.status = ApprovalStatus.EXPIRED
            approval.reviewed_at = _now()


def _cancel_task(db: Session, task_id: uuid.UUID | None, reason: str) -> None:
    if task_id is None:
        return
    task = task_engine.lock_task(db, task_id)
    if TaskStatus.CANCELLED in task_engine.TRANSITIONS[task.status]:
        task_engine.transition(db, task, TaskStatus.CANCELLED, data={"reason": reason})


# ---- releasing steps ------------------------------------------------------------------------


def _release(
    db: Session, wf: Workflow, step: WorkflowStep, by_key: dict[str, WorkflowStep]
) -> None:
    task = Task(
        project_id=wf.project_id,
        created_by_agent_id=wf.created_by_agent_id,
        created_by_user_id=wf.created_by_user_id,
        title=step.title,
        description=step.description,
        acceptance_criteria=step.acceptance_criteria,
        timeout_seconds=step.timeout_seconds,
        max_turns=step.max_turns,
        max_budget_usd=step.max_budget_usd,
        max_retries=step.max_retries,
        # Guards against double release for agent-created workflows even without the row lock.
        idempotency_key=f"wf:{wf.id}:{step.key}" if wf.created_by_agent_id else None,
    )
    db.add(task)
    db.flush()
    task_engine.record_event(
        db,
        task,
        "created",
        wf.created_by_agent_id,
        {"workflow_id": str(wf.id), "step": step.key},
    )
    for dep_key in step.depends_on:
        dep = by_key[dep_key]
        if dep.task_id:
            db.add(TaskDependency(task_id=task.id, depends_on_task_id=dep.task_id))
    db.flush()
    if step.assigned_agent_id:
        task.assigned_agent_id = step.assigned_agent_id
        task_engine.transition(
            db,
            task,
            TaskStatus.ASSIGNED,
            agent_id=wf.created_by_agent_id,
            data={"assignee": str(step.assigned_agent_id), "workflow_id": str(wf.id)},
        )
        _notify_assignee(db, wf, task, step.assigned_agent_id)
    step.task_id = task.id
    _set_step(step, SS.RUNNING)


def _notify_assignee(db: Session, wf: Workflow, task: Task, assignee_id: uuid.UUID) -> None:
    if wf.created_by_agent_id is None or wf.created_by_agent_id == assignee_id:
        return
    creator = db.get(Agent, wf.created_by_agent_id)
    if creator is None:
        return
    message_service.send(
        db,
        creator,
        recipient_agent_id=assignee_id,
        project_id=wf.project_id,
        subject=f"task_assigned: {task.title}"[:300],
        message_type="task_assigned",
        correlation_id=str(task.id),
        content={"task_id": str(task.id), "status": task.status.value, "workflow_id": str(wf.id)},
        commit=False,
    )


def _request_checkpoint(db: Session, wf: Workflow, step: WorkflowStep) -> None:
    approval = Approval(
        workspace_id=wf.workspace_id,
        requested_by_agent_id=wf.created_by_agent_id,
        action_type="workflow_step",
        action_details={
            "workflow_id": str(wf.id),
            "workflow_name": wf.name,
            "step_key": step.key,
            "title": step.title,
            "assigned_agent_id": str(step.assigned_agent_id) if step.assigned_agent_id else None,
        },
        risk_level=RiskLevel.MEDIUM,
    )
    db.add(approval)
    db.flush()
    step.approval_id = approval.id
    _set_step(step, SS.AWAITING_APPROVAL, "waiting for human approval")


# ---- the state machine ----------------------------------------------------------------------


def advance(db: Session, wf: Workflow) -> bool:
    """Moves the workflow as far as it can go right now. Returns True if anything changed."""
    if wf.status != WorkflowStatus.RUNNING:
        return False
    steps = load_steps(db, wf)
    by_key = {s.key: s for s in steps}
    changed_any = False
    for _ in range(len(steps) * 2 + 4):  # bounded: every productive pass moves a step forward
        changed = _pass(db, wf, steps, by_key)
        changed_any = changed_any or changed
        if not changed or wf.status != WorkflowStatus.RUNNING:
            break
    if changed_any:
        db.flush()
    return changed_any


def _pass(db: Session, wf: Workflow, steps: list[WorkflowStep], by_key) -> bool:
    changed = _sync_running(db, wf, steps)
    changed |= _sync_approvals(db, steps)
    if _apply_failure_policy(db, wf, steps):
        return True
    if wf.status != WorkflowStatus.RUNNING:
        return True
    changed |= _release_ready(db, wf, steps, by_key)
    if wf.status != WorkflowStatus.RUNNING:
        return True
    changed |= _finish_if_done(wf, steps)
    return changed


def _sync_running(db: Session, wf: Workflow, steps: list[WorkflowStep]) -> bool:
    changed = False
    for step in steps:
        if step.status != SS.RUNNING or step.task_id is None:
            continue
        task = db.get(Task, step.task_id)
        if task is None:
            _set_step(step, SS.FAILED, "task_missing")
            changed = True
        elif task.status == TaskStatus.COMPLETED:
            wf.spent_usd = (wf.spent_usd or Decimal(0)) + _task_cost(db, task.id)
            _set_step(step, SS.COMPLETED)
            changed = True
        elif task.status == TaskStatus.CANCELLED:
            _set_step(step, SS.FAILED, "task_cancelled")
            changed = True
        elif task.status == TaskStatus.FAILED:
            task = task_engine.lock_task(db, task.id)
            if task.status == TaskStatus.FAILED and task.retry_count < task.max_retries:
                task_engine.retry(db, task)  # retry policy: bounded by the task's max_retries
            elif task.status == TaskStatus.FAILED:
                wf.spent_usd = (wf.spent_usd or Decimal(0)) + _task_cost(db, task.id)
                _set_step(step, SS.FAILED, "task_failed")
            changed = True
        elif task.status == TaskStatus.SUBMITTED and wf.auto_approve:
            task = task_engine.lock_task(db, task.id)
            if task.status == TaskStatus.SUBMITTED:
                task_engine.transition(db, task, TaskStatus.COMPLETED, data={"auto_approved": True})
            changed = True
    return changed


def _sync_approvals(db: Session, steps: list[WorkflowStep]) -> bool:
    changed = False
    for step in steps:
        if step.status != SS.AWAITING_APPROVAL or step.approval_id is None:
            continue
        approval = db.get(Approval, step.approval_id)
        if approval is not None and approval.status in (
            ApprovalStatus.REJECTED,
            ApprovalStatus.EXPIRED,
        ):
            _set_step(step, SS.FAILED, f"checkpoint_{approval.status.value}")
            changed = True
    return changed


def _apply_failure_policy(db: Session, wf: Workflow, steps: list[WorkflowStep]) -> bool:
    failed = [s for s in steps if s.status == SS.FAILED]
    if not failed:
        return False
    if wf.on_failure == FailurePolicy.FAIL_FAST:
        reason = f"step '{failed[0].key}' failed ({failed[0].status_reason})"
        for step in steps:
            if step.status in TERMINAL_STEPS:
                continue
            if step.status == SS.RUNNING:
                _cancel_task(db, step.task_id, "workflow_failed")
            _expire_approval(db, step)
            _set_step(step, SS.CANCELLED, "workflow_failed")
        _finish(wf, WorkflowStatus.FAILED, reason)
        return True
    changed = False  # continue: skip everything downstream of a dead step
    for step in steps:
        if step.status in (SS.WAITING, SS.AWAITING_APPROVAL) and any(
            _is_dead(steps, k) for k in step.depends_on
        ):
            _expire_approval(db, step)
            _set_step(step, SS.SKIPPED, "prerequisite_failed")
            changed = True
    return changed


def _is_dead(steps: list[WorkflowStep], key: str) -> bool:
    return any(s.key == key and s.status in _DEAD for s in steps)


def _release_ready(db: Session, wf: Workflow, steps: list[WorkflowStep], by_key) -> bool:
    changed = False
    for step in steps:
        if step.status not in (SS.WAITING, SS.AWAITING_APPROVAL):
            continue
        if any(by_key[k].status != SS.COMPLETED for k in step.depends_on):
            continue
        if step.requires_approval:
            if step.status == SS.WAITING:
                _request_checkpoint(db, wf, step)
                changed = True
                continue
            approval = db.get(Approval, step.approval_id) if step.approval_id else None
            if approval is None or approval.status != ApprovalStatus.APPROVED:
                continue
        if wf.budget_usd is not None:
            needed = step.max_budget_usd or Decimal(0)
            if (wf.spent_usd or Decimal(0)) + _reserved(steps) + needed > wf.budget_usd:
                wf.status = WorkflowStatus.PAUSED
                wf.status_reason = (
                    f"budget ${wf.budget_usd} would be exceeded releasing '{step.key}' "
                    f"(spent ${wf.spent_usd}, in flight ${_reserved(steps)}); raise it to resume"
                )
                return True
        _release(db, wf, step, by_key)
        changed = True
    return changed


def _finish_if_done(wf: Workflow, steps: list[WorkflowStep]) -> bool:
    if any(s.status not in TERMINAL_STEPS for s in steps):
        return False
    if all(s.status == SS.COMPLETED for s in steps):
        _finish(wf, WorkflowStatus.COMPLETED, None)
    else:
        bad = [s.key for s in steps if s.status in (SS.FAILED, SS.SKIPPED)]
        _finish(wf, WorkflowStatus.FAILED, f"steps not completed: {', '.join(bad)}")
    return True


def _finish(wf: Workflow, status: WorkflowStatus, reason: str | None) -> None:
    wf.status = status
    wf.status_reason = reason
    wf.completed_at = _now()


# ---- commands used by the service layer -----------------------------------------------------


def start(db: Session, wf: Workflow) -> None:
    wf.status = WorkflowStatus.RUNNING
    wf.status_reason = None
    if wf.started_at is None:
        wf.started_at = _now()


def cancel(db: Session, wf: Workflow, reason: str) -> None:
    for step in load_steps(db, wf):
        if step.status in TERMINAL_STEPS:
            continue
        if step.status == SS.RUNNING:
            _cancel_task(db, step.task_id, "workflow_cancelled")
        _expire_approval(db, step)
        _set_step(step, SS.CANCELLED, "workflow_cancelled")
    _finish(wf, WorkflowStatus.CANCELLED, reason)


def validate_graph(keys: list[str], deps: dict[str, list[str]]) -> str | None:
    """Returns an error message if the step graph is invalid (unknown key, self-edge, cycle)."""
    known = set(keys)
    for key, ds in deps.items():
        for d in ds:
            if d not in known:
                return f"step '{key}' depends on unknown step '{d}'"
            if d == key:
                return f"step '{key}' depends on itself"
    indegree = {k: len(set(deps[k])) for k in keys}
    queue = [k for k, n in indegree.items() if n == 0]
    seen = 0
    while queue:
        node = queue.pop()
        seen += 1
        for k in keys:
            if node in set(deps[k]):
                indegree[k] -= 1
                if indegree[k] == 0:
                    queue.append(k)
    return None if seen == len(keys) else "workflow steps contain a dependency cycle"


def project_workspace(db: Session, project_id: uuid.UUID) -> uuid.UUID:
    return db.get(Project, project_id).workspace_id
