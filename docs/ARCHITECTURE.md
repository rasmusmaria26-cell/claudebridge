# Architecture

Modular monolith (FastAPI) + PostgreSQL, a React dashboard, and a Python runner per agent machine.

```
Dashboard (React) -> FastAPI gateway -> services (agents, tasks, memory, messaging) -> PostgreSQL
Claude Code (MCP, Streamable HTTP) -> same service layer
Runner (per machine) -> REST polling/claim -> local `claude -p` subprocess -> local repo
```

Principles: REST routes and MCP tools are thin and call one shared service layer; the server never
touches agents' filesystems; every agent has its own credential (identity derived from it, never from
request bodies); all messages/tasks persisted; every important action writes an audit event.

## Layout
`backend/app/{api,mcp,core,services,repositories,models,schemas,database,middleware,utils}`,
`agent-runner/claude_bridge_runner`, `frontend/src`, `docs/`.

## Decisions
- Dev ports: Postgres 5433, backend 8010, frontend 5173 (8000/5432 are commonly taken locally).
- Compose project name `claudebridge`; containers prefixed `claudebridge-`.
- SQLAlchemy pinned to 2.0.x (latest 2.1 deferred until Alembic/driver compatibility is proven).
- Backend image Python 3.12; local dev may use newer.
