import uuid
from typing import Annotated, Any, Literal

from mcp.server.mcpserver import MCPServer
from pydantic import Field

from app.mcp.context import with_agent
from app.models.enums import AgentStatus
from app.services import agent_service
from app.services.presenters import agent_out


def _listed(db, agents) -> list[dict]:
    owners = agent_service.owner_names(db, agents)
    return [agent_out(a, owner_name=owners.get(a.owner_id)).model_dump(mode="json") for a in agents]


def register(mcp: MCPServer) -> None:
    @mcp.tool()
    async def register_agent(
        display_name: Annotated[str, Field(min_length=1, max_length=120)],
        role: Annotated[str, Field(min_length=1, max_length=120)],
        capabilities: dict[str, Any],
        runner_version: Annotated[str, Field(max_length=64)] = "",
    ) -> dict:
        """Describe this agent to the workspace (name, role, capabilities, runner version).

        The agent's identity comes from its credential; this updates its profile and marks it online.
        """
        return await with_agent(
            lambda db, agent: agent_out(
                agent_service.update_profile(
                    db,
                    agent,
                    name=display_name,
                    role=role,
                    capabilities=capabilities,
                    runner_version=runner_version or None,
                )
            ).model_dump(mode="json")
        )

    @mcp.tool()
    async def register_subagent(
        name: Annotated[str, Field(min_length=1, max_length=120)],
        role: Annotated[str, Field(min_length=1, max_length=120)],
        project_id: uuid.UUID | None = None,
        description: Annotated[str | None, Field(max_length=2000)] = None,
        capabilities: dict[str, Any] | None = None,
        executor: Literal["claude", "codex", "agy"] | None = None,
    ) -> dict:
        """Register a new sub-agent under you (you become its commander).

        Only a unit's commander may call this; a sub-agent cannot. Pass project_id (a project you
        belong to) so the new agent can work on it, and `executor` ('claude' | 'codex' | 'agy')
        to place it on an active Host Runner owned by your owner with no plaintext token returned
        into chat. Without `executor`, returns a one-time `token` for manual setup.
        """

        def run(db, agent):
            created, token, hosting, reason = agent_service.register_subagent(
                db,
                agent,
                name=name,
                role=role,
                description=description,
                capabilities=capabilities or {},
                project_id=project_id,
                executor=executor,
            )
            out: dict[str, Any] = {
                "agent": agent_out(created).model_dump(mode="json"),
                "hosting": hosting,
            }
            if reason:
                out["reason"] = reason
            if token is not None:
                out["token"] = token
            return out

        return await with_agent(run)

    @mcp.tool()
    async def get_agent_status(agent_id: uuid.UUID | None = None) -> dict:
        """Status and last heartbeat of an agent in your workspace (default: yourself)."""

        def run(db, agent):
            target = agent
            if agent_id:
                target = agent_service.get_agent(db, agent.workspace_id, agent_id)
            return agent_out(target).model_dump(mode="json")

        return await with_agent(run)

    @mcp.tool()
    async def list_agents() -> list[dict]:
        """Agents visible to you (everyone in your workspace) with effective online/offline status."""
        return await with_agent(
            lambda db, agent: _listed(db, agent_service.list_agents(db, agent.workspace_id))
        )

    @mcp.tool()
    async def heartbeat(
        status: AgentStatus = AgentStatus.ONLINE,
        runner_version: Annotated[str, Field(max_length=64)] = "",
        health: dict[str, Any] | None = None,
    ) -> dict:
        """Report liveness and runner health. Agents with no heartbeat for ~90s show as offline."""
        return await with_agent(
            lambda db, agent: agent_out(
                agent_service.heartbeat(
                    db,
                    agent,
                    status=status,
                    runner_version=runner_version or None,
                    health=health or {},
                )
            ).model_dump(mode="json")
        )
