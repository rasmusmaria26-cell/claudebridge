from contextlib import asynccontextmanager

import anyio
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api import (
    agents,
    approvals,
    auth,
    channels,
    dashboard,
    health,
    hosts,
    invites,
    memory,
    messages,
    metrics,
    projects,
    reminders,
    runner,
    tasks,
    workflows,
    workspaces,
    ws,
)
from app.config import get_settings
from app.core import event_dispatcher
from app.mcp.server import build_http_app
from app.middleware.compression import ApiGZipMiddleware
from app.middleware.security import SecurityMiddleware
from app.services import reminder_tick, sweeper, workflow_tick
from app.utils.errors import install_error_handlers
from app.utils.logging import configure_logging


def create_app() -> FastAPI:
    settings = get_settings()
    configure_logging(settings.log_level)
    mcp_app, mcp_server = build_http_app()

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        async with mcp_server.session_manager.run(), anyio.create_task_group() as tg:
            tg.start_soon(event_dispatcher.run_listener)
            if settings.app_env != "test":
                tg.start_soon(sweeper.run_forever)
                tg.start_soon(workflow_tick.run_forever)
                tg.start_soon(reminder_tick.run_forever)
            yield
            tg.cancel_scope.cancel()

    docs = (
        settings.docs_enabled
        if settings.docs_enabled is not None
        else settings.app_env != "production"
    )
    app = FastAPI(
        title=settings.app_name,
        version="0.1.0",
        lifespan=lifespan,
        docs_url="/docs" if docs else None,
        redoc_url=None,
        openapi_url="/openapi.json" if docs else None,
    )
    app.add_middleware(ApiGZipMiddleware, minimum_size=1000)  # innermost
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "X-Request-ID"],
        allow_credentials=False,
    )
    app.add_middleware(SecurityMiddleware, settings=settings)  # outermost: runs first
    install_error_handlers(app)
    for module in (
        health,
        auth,
        agents,
        hosts,
        messages,
        channels,
        reminders,
        projects,
        runner,
        tasks,
        memory,
        workflows,
        approvals,
        metrics,
        workspaces,
        invites,
        dashboard,
        ws,
    ):
        app.include_router(module.router, prefix="/api/v1")
    app.mount("/mcp", mcp_app)
    return app


app = create_app()
