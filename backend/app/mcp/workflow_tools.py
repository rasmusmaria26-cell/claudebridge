import uuid
from decimal import Decimal
from typing import Annotated, Any

from mcp.server.mcpserver import MCPServer
from pydantic import Field

from app.mcp.context import with_agent
from app.models.enums import FailurePolicy, Priority, RiskLevel
from app.schemas.workflows import ApprovalOut, StepDef
from app.services import approval_service, task_service, workflow_service
from app.services.actor import Actor
from app.services.presenters import task_out, workflow_detail


def _d(model) -> dict:
    return model.model_dump(mode="json")


def register(mcp: MCPServer) -> None:
    @mcp.tool()
    async def create_workflow(
        project_id: uuid.UUID,
        name: Annotated[str, Field(min_length=1, max_length=200)],
        steps: Annotated[list[StepDef], Field(min_length=1, max_length=50)],
        description: Annotated[str | None, Field(max_length=5000)] = None,
        sequential: bool = False,
        on_failure: FailurePolicy = FailurePolicy.FAIL_FAST,
        auto_approve: bool = False,
        budget_usd: Annotated[Decimal | None, Field(ge=0, le=100_000)] = None,
        execute: bool = False,
    ) -> dict:
        """Create a persisted multi-step workflow. Each step has a unique `key`, optional `depends_on`
        (step keys), `assigned_agent_id`, `requires_approval` (human checkpoint before it starts) and
        limits. Independent steps run in parallel; `sequential` chains them in order. With a budget
        every step needs max_budget_usd. Set execute=true to start it at once."""

        def run(db, agent):
            actor = Actor(agent=agent)
            wf = workflow_service.create_workflow(
                db,
                actor,
                project_id=project_id,
                name=name,
                description=description,
                steps=steps,
                sequential=sequential,
                on_failure=on_failure,
                auto_approve=auto_approve,
                budget_usd=budget_usd,
            )
            if execute:
                wf = workflow_service.execute_workflow(db, actor, wf.id)
            return _d(workflow_detail(db, wf))

        return await with_agent(run)

    @mcp.tool()
    async def execute_workflow(workflow_id: uuid.UUID) -> dict:
        """Start a draft workflow (idempotent for a running one: it just re-evaluates)."""
        return await with_agent(
            lambda db, agent: _d(
                workflow_detail(
                    db, workflow_service.execute_workflow(db, Actor(agent=agent), workflow_id)
                )
            )
        )

    @mcp.tool()
    async def get_workflow_status(workflow_id: uuid.UUID) -> dict:
        """Workflow state with every step's status, task status and approval status."""
        return await with_agent(
            lambda db, agent: _d(
                workflow_detail(
                    db, workflow_service.get_workflow(db, Actor(agent=agent), workflow_id)
                )
            )
        )

    @mcp.tool()
    async def cancel_workflow(
        workflow_id: uuid.UUID, reason: Annotated[str | None, Field(max_length=2000)] = None
    ) -> dict:
        """Cancel a workflow: unfinished steps and their tasks are cancelled."""
        return await with_agent(
            lambda db, agent: _d(
                workflow_detail(
                    db,
                    workflow_service.cancel_workflow(db, Actor(agent=agent), workflow_id, reason),
                )
            )
        )

    @mcp.tool()
    async def delegate_task(
        project_id: uuid.UUID,
        agent_id: uuid.UUID,
        title: Annotated[str, Field(min_length=1, max_length=300)],
        description: Annotated[str, Field(max_length=50_000)] = "",
        acceptance_criteria: Annotated[list[str | dict[str, Any]], Field(max_length=50)]
        | None = None,
        priority: Priority = Priority.NORMAL,
        dependencies: Annotated[list[uuid.UUID], Field(max_length=50)] | None = None,
        timeout_seconds: Annotated[int, Field(ge=10, le=86_400)] = 1800,
        max_turns: Annotated[int, Field(ge=1, le=200)] = 20,
        max_budget_usd: Annotated[Decimal | None, Field(ge=0, le=10_000)] = None,
        max_retries: Annotated[int, Field(ge=0, le=10)] = 0,
        idempotency_key: Annotated[str | None, Field(max_length=128)] = None,
    ) -> dict:
        """Hand a task to another agent in one step: creates it, assigns it, and notifies the agent's
        inbox. Monitor it with get_task / get_inbox and review the result when it is submitted."""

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
                assigned_agent_id=agent_id,
                timeout_seconds=timeout_seconds,
                max_turns=max_turns,
                max_budget_usd=max_budget_usd,
                max_retries=max_retries,
                idempotency_key=idempotency_key,
            )
            return {**_d(task_out(db, task)), "created": created, "notified": created}

        return await with_agent(run)

    @mcp.tool()
    async def request_human_approval(
        action_type: Annotated[str, Field(min_length=1, max_length=100)],
        action_details: dict[str, Any],
        risk_level: RiskLevel = RiskLevel.MEDIUM,
        task_id: uuid.UUID | None = None,
    ) -> dict:
        """Ask a human to approve a sensitive or destructive action BEFORE doing it. This only records
        the request; poll get_approval_status and proceed only if it is 'approved'."""
        return await with_agent(
            lambda db, agent: _d(
                ApprovalOut.model_validate(
                    approval_service.request_approval(
                        db,
                        Actor(agent=agent),
                        action_type=action_type,
                        action_details=action_details,
                        risk_level=risk_level,
                        task_id=task_id,
                    )
                )
            )
        )

    @mcp.tool()
    async def get_approval_status(approval_id: uuid.UUID) -> dict:
        """Status of an approval request you made: pending, approved, rejected or expired."""
        return await with_agent(
            lambda db, agent: _d(
                ApprovalOut.model_validate(
                    approval_service.get_approval(db, Actor(agent=agent), approval_id)
                )
            )
        )
