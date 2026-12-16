"""Dashboard WebSocket. Authentication is a first message ({"type":"auth","token","workspace_id"})
so the access token never appears in a URL or access log."""

import asyncio
import contextlib
import json
import uuid

import anyio.to_thread
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.core.event_dispatcher import hub
from app.database.session import SessionLocal
from app.models.enums import WorkspaceRole
from app.services import access, auth_service, presence
from app.utils.errors import AppError
from app.utils.security import decode_access_token

router = APIRouter(tags=["realtime"])
AUTH_TIMEOUT = 10.0
PING_INTERVAL = 25.0


def _authorize(token: str, workspace_id: uuid.UUID) -> uuid.UUID | None:
    """The authenticated user's id, or None when the token or membership is not valid."""
    user_id = decode_access_token(token)
    if user_id is None:
        return None
    with SessionLocal() as db:
        user = auth_service.get_user(db, user_id)
        if user is None:
            return None
        try:
            access.require_workspace_role(db, user, workspace_id, WorkspaceRole.VIEWER)
        except AppError:
            return None
        return user.id


@router.websocket("/ws")
async def dashboard_ws(ws: WebSocket) -> None:
    await ws.accept()
    try:
        first = await asyncio.wait_for(ws.receive_text(), AUTH_TIMEOUT)
        msg = json.loads(first)
        workspace_id = uuid.UUID(str(msg["workspace_id"]))
        token = str(msg["token"])
        if msg.get("type") != "auth":
            raise ValueError("expected auth message")
    except (TimeoutError, ValueError, KeyError, TypeError, json.JSONDecodeError):
        await ws.close(code=4401)
        return
    except WebSocketDisconnect:
        return
    user_id = await anyio.to_thread.run_sync(_authorize, token, workspace_id)
    if user_id is None:
        await ws.close(code=4403)
        return

    await anyio.to_thread.run_sync(presence.touch, user_id)
    sub = hub.subscribe(workspace_id, user_id)
    await ws.send_json({"type": "ready", "workspace_id": str(workspace_id)})

    async def pump() -> None:
        while True:
            try:
                event = await asyncio.wait_for(sub.queue.get(), PING_INTERVAL)
            except TimeoutError:
                await ws.send_json({"type": "ping"})
                continue
            if sub.overflowed:
                sub.overflowed = False
                await ws.send_json({"type": "resync"})
                continue
            await ws.send_json({"type": "event", "event": event})

    async def reader() -> None:
        while True:
            text = await ws.receive_text()  # raises on disconnect
            if text == "ping":
                await anyio.to_thread.run_sync(presence.touch, user_id)
                await ws.send_json({"type": "pong"})

    tasks = [asyncio.create_task(pump()), asyncio.create_task(reader())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for t in tasks:
            t.cancel()
        for t in tasks:
            with contextlib.suppress(asyncio.CancelledError, WebSocketDisconnect, RuntimeError):
                await t
        hub.unsubscribe(sub)
