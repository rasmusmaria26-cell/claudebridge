from collections import defaultdict
from collections.abc import Sequence

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core import task_engine
from app.models import Agent, Task, TaskDependency, TaskResult
from app.schemas.agents import AgentOut
from app.schemas.tasks import TaskDetail, TaskEventOut, TaskOut, TaskResultOut
from app.services import agent_service, task_service


def agent_out(
    agent: Agent, current_task: Task | None = None, owner_name: str | None = None
) -> AgentOut:
    return AgentOut(
        id=agent.id,
        workspace_id=agent.workspace_id,
        name=agent.name,
        role=agent.role,
        description=agent.description,
        capabilities=agent.capabilities,
        commander_id=agent.commander_id,
        host_id=agent.host_id,
        executor=agent.executor,
        owner_id=agent.owner_id,
        owner_name=owner_name,
        status=agent_service.effective_status(agent),
        last_seen_at=agent.last_seen_at,
        runner_version=agent.runner_version,
        runner_health=agent.runner_health,
        current_task=(
            {
                "id": current_task.id,
                "title": current_task.title,
                "status": current_task.status.value,
            }
            if current_task
            else None
        ),
    )


def task_out(db: Session, task: Task) -> TaskOut:
    out = TaskOut.model_validate(task)
    out.dependencies = task_engine.dependency_ids(db, task.id)
    result = task_service.latest_result(db, task.id)
    if result is not None and result.pull_request:
        pr = result.pull_request
        out.pull_request = {k: pr.get(k) for k in ("number", "url", "state", "repo")}
        out.ci_status = task_service.result_ci_status(result)
    return out


def task_out_many(db: Session, tasks: Sequence[Task]) -> list[TaskOut]:
    """`task_out` for a page of tasks in two extra queries instead of two per task.

    Returns exactly what ``[task_out(db, t) for t in tasks]`` would, in the same order. The batch
    queries only cover ids of tasks the caller already authorized, so they cannot widen visibility.
    """
    if not tasks:
        return []
    ids = [t.id for t in tasks]
    deps: dict = defaultdict(list)
    for task_id, dep_id in db.execute(
        select(TaskDependency.task_id, TaskDependency.depends_on_task_id).where(
            TaskDependency.task_id.in_(ids)
        )
    ):
        deps[task_id].append(dep_id)
    # Same ordering as task_service.latest_result, applied per task.
    latest = {
        r.task_id: r
        for r in db.scalars(
            select(TaskResult)
            .where(TaskResult.task_id.in_(ids))
            .distinct(TaskResult.task_id)
            .order_by(TaskResult.task_id, TaskResult.submitted_at.desc(), TaskResult.id.desc())
        )
    }
    out: list[TaskOut] = []
    for task in tasks:
        item = TaskOut.model_validate(task)
        item.dependencies = deps.get(task.id, [])
        result = latest.get(task.id)
        if result is not None and result.pull_request:
            pr = result.pull_request
            item.pull_request = {k: pr.get(k) for k in ("number", "url", "state", "repo")}
            item.ci_status = task_service.result_ci_status(result)
        out.append(item)
    return out


def task_detail(db: Session, task: Task) -> TaskDetail:
    base = task_out(db, task).model_dump()
    return TaskDetail(
        **base,
        events=[TaskEventOut.model_validate(e) for e in task_service.task_events(db, task.id)],
        results=[TaskResultOut.model_validate(r) for r in task_service.task_results(db, task.id)],
    )


def memory_out(m, score: float | None = None):
    from app.schemas.memory import MemoryOut

    return MemoryOut(
        id=m.id,
        workspace_id=m.workspace_id,
        project_id=m.project_id,
        created_by_agent_id=m.created_by_agent_id,
        created_by_user_id=m.created_by_user_id,
        category=m.category,
        title=m.title,
        content=m.content,
        metadata=m.meta or {},
        version=m.version,
        is_current=m.is_current,
        supersedes_id=m.supersedes_id,
        created_at=m.created_at,
        updated_at=m.updated_at,
        score=score,
    )


def workflow_detail(db: Session, wf):
    from app.schemas.workflows import StepOut, WorkflowDetail, WorkflowOut
    from app.services import workflow_service

    views, counts = workflow_service.status_view(db, wf)
    steps = []
    for v in views:
        s = v["step"]
        steps.append(
            StepOut(
                id=s.id,
                key=s.key,
                position=s.position,
                title=s.title,
                depends_on=s.depends_on,
                assigned_agent_id=s.assigned_agent_id,
                requires_approval=s.requires_approval,
                status=s.status,
                status_reason=s.status_reason,
                task_id=s.task_id,
                task_status=v["task_status"],
                approval_id=s.approval_id,
                approval_status=v["approval_status"],
                max_retries=s.max_retries,
                max_budget_usd=s.max_budget_usd,
            )
        )
    base = WorkflowOut.model_validate(wf).model_dump()
    return WorkflowDetail(**base, steps=steps, progress=counts)
