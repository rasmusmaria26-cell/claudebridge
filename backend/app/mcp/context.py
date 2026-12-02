"""Bridges async MCP tool handlers to the synchronous service layer."""

import uuid
from collections.abc import Callable
from contextvars import ContextVar

import anyio.to_thread
from mcp.server.mcpserver.exceptions import ToolError
from sqlalchemy.orm import Session

from app.database.session import SessionLocal
from app.models import Agent
from app.utils.errors import AppError

# Set per request by AgentAuthMiddleware from the bearer credential, never from tool arguments.
current_agent_id: ContextVar[uuid.UUID | None] = ContextVar("current_agent_id", default=None)


async def with_agent[T](fn: Callable[[Session, Agent], T]) -> T:
    agent_id = current_agent_id.get()
    if agent_id is None:
        raise ToolError("Not authenticated")

    def _run() -> T:
        with SessionLocal() as db:
            agent = db.get(Agent, agent_id)
            if agent is None:
                raise AppError("Agent no longer exists", code="unauthenticated")
            return fn(db, agent)

    try:
        return await anyio.to_thread.run_sync(_run)
    except AppError as exc:
        raise ToolError(f"{exc.code}: {exc.message}") from None
