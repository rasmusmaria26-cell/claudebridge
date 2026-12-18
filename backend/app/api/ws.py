"""Dashboard WebSocket. Authentication is a first message ({"type":"auth","token","workspace_id"})
so the access token never appears in a URL or access log."""

import asyncio
import contextlib
import json
import time
import uuid

import anyio.to_thread
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.core.event_dispatcher import hub
from app.database.session import SessionLocal
from app.models.enums import WorkspaceRole
from app.services import access, auth_service, presence
from app.utils.errors import AppError
from app.utils.security import decode_access_claims

router = APIRouter(tags=["realtime"])
AUTH_TIMEOUT = 10.0
PING_INTERVAL = 25.0
REVALIDATE_INTERVAL = 30.0  # seconds between checks that the account has not signed out everywhere


class _Revoked(Exception):
    """The token is genuine but the account signed out everywhere or changed its password."""


def _authorize(token: str, workspace_id: uuid.UUID) -> tuple[uuid.UUID, int] | None:
    """(user id, token version) when the token and membership are valid, else None.

    Raises _Revoked for a stale token version so the client is told to re-authenticate (4401, it
    retries with its current token) rather than that it is forbidden (4403, it stops retrying).
    """
    claims = decode_access_claims(token)
    if claims is None:
        return None
    with SessionLocal() as db:
        user = auth_service.get_user(db, claims.user_id)
        if user is None:
            return None
        if user.token_version != claims.version:
            raise _Revoked
        try:
            access.require_workspace_role(db, user, workspace_id, WorkspaceRole.VIEWER)
        except AppError:
            return None
        return user.id, claims.version


def _session_still_valid(user_id: uuid.UUID, version: int) -> bool:
    """One indexed read: false once the account signed out everywhere or changed its password."""
    with SessionLocal() as db:
        user = auth_service.get_user(db, user_id)
        return user is not None and user.token_version == version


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
    try:
        authorized = await anyio.to_thread.run_sync(_authorize, token, workspace_id)
    except _Revoked:
        await ws.close(code=4401)
        return
    if authorized is None:
        await ws.close(code=4403)
        return
    user_id, version = authorized

    await anyio.to_thread.run_sync(presence.touch, user_id)
    sub = hub.subscribe(workspace_id, user_id)
    await ws.send_json({"type": "ready", "workspace_id": str(workspace_id)})

    last_check = time.monotonic()

    async def still_valid() -> bool:
        """Re-checks the stored token version at most every REVALIDATE_INTERVAL seconds."""
        nonlocal last_check
        if time.monotonic() - last_check < REVALIDATE_INTERVAL:
            return True
        last_check = time.monotonic()
        return await anyio.to_thread.run_sync(_session_still_valid, user_id, version)

    async def pump() -> None:
        while True:
            try:
                event = await asyncio.wait_for(sub.queue.get(), PING_INTERVAL)
            except TimeoutError:
                if not await still_valid():
                    await ws.close(code=4401)
                    return
                await ws.send_json({"type": "ping"})
                continue
            if not await still_valid():  # a busy stream never times out, so check here too
                await ws.close(code=4401)
                return
            if sub.overflowed:
                sub.overflowed = False
                await ws.send_json({"type": "resync"})
                continue
            await ws.send_json({"type": "event", "event": event})

    async def reader() -> None:
        while True:
            text = await ws.receive_text()  # raises on disconnect
            if text == "ping":
                if not await still_valid():
                    await ws.close(code=4401)
                    return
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
