import uuid
from decimal import Decimal
from typing import Annotated, Any

from mcp.server.mcpserver import MCPServer
from pydantic import Field

from app.mcp.context import with_agent
from app.models.enums import Priority, TaskStatus
from app.schemas.tasks import TaskPage, TaskSubmitRequest
from app.services import task_service
from app.services.actor import Actor
from app.services.presenters import task_detail, task_out, task_out_many


def _dump(model) -> dict:
    return model.model_dump(mode="json")


def register(mcp: MCPServer) -> None:
    @mcp.tool()
    async def create_task(
        project_id: uuid.UUID,
        title: Annotated[str, Field(min_length=1, max_length=300)],
        description: Annotated[str, Field(max_length=50_000)] = "",
        priority: Priority = Priority.NORMAL,
        acceptance_criteria: Annotated[list[str | dict[str, Any]], Field(max_length=50)]
        | None = None,
        dependencies: Annotated[list[uuid.UUID], Field(max_length=50)] | None = None,
        assigned_agent_id: uuid.UUID | None = None,
        timeout_seconds: Annotated[int, Field(ge=10, le=86_400)] = 1800,
        max_turns: Annotated[int, Field(ge=1, le=200)] = 20,
        max_budget_usd: Annotated[Decimal | None, Field(ge=0, le=10_000)] = None,
        max_retries: Annotated[int, Field(ge=0, le=10)] = 0,
        idempotency_key: Annotated[str | None, Field(max_length=128)] = None,
    ) -> dict:
        """Create a task in a project (optionally assigning it at once). Tasks whose dependencies are
        not complete start 'blocked'. The same idempotency_key returns the original task."""

        def run(db, agent):
            task, created = task_service.create_task(
                db,
                Actor(agent=agent),
                project_id=project_id,
                title=title,
                description=description,
                priority=priority,
                acceptance_criteria=acceptance_criteria,
                dependencies=dependencies,
                assigned_agent_id=assigned_agent_id,
                timeout_seconds=timeout_seconds,
                max_turns=max_turns,
                max_budget_usd=max_budget_usd,
                max_retries=max_retries,
                idempotency_key=idempotency_key,
            )
            return {**_dump(task_out(db, task)), "created": created}

        return await with_agent(run)

    @mcp.tool()
    async def assign_task(task_id: uuid.UUID, agent_id: uuid.UUID) -> dict:
        """Assign a task to a project member agent. The creator (or a human) may assign."""
        return await with_agent(
            lambda db, agent: _dump(
                task_out(db, task_service.assign_task(db, Actor(agent=agent), task_id, agent_id))
            )
        )

    @mcp.tool()
    async def accept_task(task_id: uuid.UUID) -> dict:
        """Accept a task assigned to you (assigned -> accepted)."""
        return await with_agent(
            lambda db, agent: _dump(
                task_out(db, task_service.accept_task(db, Actor(agent=agent), task_id))
            )
        )

    @mcp.tool()
    async def update_task_status(
        task_id: uuid.UUID,
        status: TaskStatus,
        reason: Annotated[str | None, Field(max_length=5000)] = None,
    ) -> dict:
        """Change a task's status through the validated state machine. Assignees may set running/failed
        (failed needs a reason); the creator may cancel. Illegal transitions are rejected."""
        return await with_agent(
            lambda db, agent: _dump(
                task_out(
                    db, task_service.update_status(db, Actor(agent=agent), task_id, status, reason)
                )
            )
        )

    @mcp.tool()
    async def submit_task_result(
        task_id: uuid.UUID,
        summary: Annotated[str, Field(min_length=1, max_length=50_000)],
        artifacts: Annotated[list[dict[str, Any]], Field(max_length=100)] | None = None,
        branch: Annotated[str | None, Field(max_length=255)] = None,
        commit_hash: Annotated[str | None, Field(max_length=64)] = None,
        tests: dict[str, Any] | None = None,
        execution_metadata: dict[str, Any] | None = None,
    ) -> dict:
        """Submit your result for review (accepted/running -> submitted). Include the git branch, commit
        hash and test results as evidence."""
        # Reuse the REST schema validators (branch/commit format).
        body = TaskSubmitRequest(
            summary=summary,
            artifacts=artifacts or [],
            branch=branch,
            commit_hash=commit_hash,
            tests=tests or {},
            execution_metadata=execution_metadata or {},
        )

        def run(db, agent):
            task, result = task_service.submit_result(
                db,
                Actor(agent=agent),
                task_id,
                summary=body.summary,
                artifacts=body.artifacts,
                branch=body.branch,
                commit_hash=body.commit_hash,
                tests=body.tests,
                execution_metadata=body.execution_metadata,
            )
            return {
                "task_id": str(task.id),
                "status": task.status.value,
                "result_id": str(result.id),
                "submitted_at": result.submitted_at.isoformat(),
            }

        return await with_agent(run)

    @mcp.tool()
    async def request_review(task_id: uuid.UUID) -> dict:
        """Move a submitted task into review (creator or authorized reviewer; not the assignee)."""
        return await with_agent(
            lambda db, agent: _dump(
                task_out(db, task_service.request_review(db, Actor(agent=agent), task_id))
            )
        )

    @mcp.tool()
    async def approve_task(
        task_id: uuid.UUID, note: Annotated[str | None, Field(max_length=5000)] = None
    ) -> dict:
        """Approve a submitted/reviewing task -> completed. Unblocks dependent tasks."""
        return await with_agent(
            lambda db, agent: _dump(
                task_out(db, task_service.approve_task(db, Actor(agent=agent), task_id, note))
            )
        )

    @mcp.tool()
    async def reject_task(
        task_id: uuid.UUID, reason: Annotated[str, Field(min_length=1, max_length=5000)]
    ) -> dict:
        """Return a submitted/reviewing task to its assignee for revision. An explanation is required."""
        return await with_agent(
            lambda db, agent: _dump(
                task_out(db, task_service.reject_task(db, Actor(agent=agent), task_id, reason))
            )
        )

    @mcp.tool()
    async def get_task(task_id: uuid.UUID) -> dict:
        """Full task with dependencies, event history and submitted results (newest first)."""
        return await with_agent(
            lambda db, agent: _dump(
                task_detail(db, task_service.get_task(db, Actor(agent=agent), task_id))
            )
        )

    @mcp.tool()
    async def list_tasks(
        project_id: uuid.UUID | None = None,
        status: list[TaskStatus] | None = None,
        assigned_to_me: bool = False,
        limit: Annotated[int, Field(ge=1, le=100)] = 50,
        cursor: str | None = None,
    ) -> dict:
        """Tasks in projects you belong to, newest first. Filter by project, status, or assigned_to_me."""

        def run(db, agent):
            page = task_service.list_tasks(
                db,
                Actor(agent=agent),
                workspace_id=agent.workspace_id,
                project_id=project_id,
                statuses=status,
                assigned_agent_id=agent.id if assigned_to_me else None,
                limit=limit,
                cursor=cursor,
            )
            return _dump(
                TaskPage(items=task_out_many(db, page.items), next_cursor=page.next_cursor)
            )

        return await with_agent(run)
