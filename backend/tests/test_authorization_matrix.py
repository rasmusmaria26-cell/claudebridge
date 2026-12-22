"""Systematic authorization review.

Every route of the app must have a probe here (a coverage test fails otherwise), and every probe is
replayed as: no credentials, a stranger (another workspace) as a user, a stranger as an agent, and
a read-only workspace viewer. Strangers must never get data or even confirmation that a resource
exists: 403/404 only, and A's identifiers/secrets must never appear in the response.
"""

import re
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select

from app.main import app
from app.models import User, WorkspaceMember
from app.models.enums import WorkspaceRole
from tests.helpers import PW, make_world

API = "/api/v1"
PUBLIC = {
    ("GET", "/health"),
    ("GET", "/health/live"),
    ("GET", "/metrics"),
    ("POST", "/auth/signup"),
    ("POST", "/auth/login"),
    ("POST", "/auth/refresh"),
    ("POST", "/auth/logout"),
    ("GET", "/auth/config"),
    ("GET", "/invites/{token}"),
    # browser pairing: anonymous by design (device secret / IP throttle); see test_host_pairing.py
    ("POST", "/hosts/pair/start"),
    ("POST", "/hosts/pair/token"),
}


# Revoke the caller's own tokens, which would break every later probe that shares them; their
# authorization (401 anonymous, 403 agent, viewers allowed) is tested in test_session_revocation.py.
SELF_SESSION_ROUTES = {("POST", "/auth/logout-all"), ("POST", "/auth/change-password")}


def P(
    method,
    path,
    body=None,
    query=None,
    *,
    self_ok=False,
    write=False,
    agent_only=False,
    agent_self_ok=False,
    viewer_status=None,
):
    """`viewer_status` overrides what a viewer must get (default: 403 for writes, 200 for reads)."""
    return {
        "viewer_status": viewer_status,
        "method": method,
        "path": path,
        "body": body,
        "query": query,
        "self_ok": self_ok,
        "write": write,
        "agent_only": agent_only,
        "agent_self_ok": agent_self_ok,
    }


WS = {"workspace_id": "{workspace_id}"}
PROBES = [
    # agents
    P("GET", "/agents", query=WS),
    P(
        "POST",
        "/agents/register",
        {"workspace_id": "{workspace_id}", "name": "intruder"},
        write=True,
    ),
    P("POST", "/agents/heartbeat", {}, self_ok=True, agent_only=True),
    P("POST", "/agents/sync", {}, self_ok=True, agent_only=True),
    P("GET", "/agents/{alpha_id}"),
    P("PATCH", "/agents/{alpha_id}/status", {"status": "busy"}, write=True),
    P("PUT", "/agents/{alpha_id}/commander", {"commander_id": None}, write=True),
    P("POST", "/agents/{alpha_id}/credentials/rotate", write=True),
    P("POST", "/agents/{alpha_id}/credentials/revoke", write=True),
    P("DELETE", "/agents/{alpha_id}", write=True),
    # messages
    P("POST", "/messages", {"recipient_agent_id": "{alpha_id}", "content": "x"}, agent_only=True),
    P("GET", "/messages/inbox", self_ok=True, agent_only=True),
    P("GET", "/messages/{message_id}", agent_only=True),
    P("POST", "/messages/{message_id}/read", agent_only=True),
    P("GET", "/conversations/{alpha_id}", agent_only=True),
    P("GET", "/messages", query=WS),
    # team chat (channels, groups, DMs). Only the public #general is probed here: private groups and
    # DMs are covered by tests/test_channels.py because a viewer legitimately gets 404 for those.
    P("GET", "/channels", query=WS),
    P("POST", "/channels", {"workspace_id": "{workspace_id}", "name": "intruders"}, write=True),
    P(
        "POST",
        "/channels/dm",
        {"workspace_id": "{workspace_id}", "user_id": "{owner_user_id}"},
        write=True,
    ),
    P("GET", "/channels/directory", query=WS),
    P("GET", "/channels/{channel_id}/messages"),
    P("POST", "/channels/{channel_id}/messages", {"text": "classified-channel-text"}, write=True),
    # Moves only the caller's own read cursor, so a viewer may do it (not a write).
    P("POST", "/channels/{channel_id}/read"),
    # live typing signal and scheduled messages (writers only)
    P("POST", "/channels/{channel_id}/typing", {"state": "typing"}, write=True),
    # "has this open" is read-level, so a viewer may send it (204)
    P("POST", "/channels/{channel_id}/viewing", {"state": "viewing"}, viewer_status=204),
    P(
        "POST",
        "/channels/{channel_id}/messages/{channel_message_id}/react",
        {"emoji": "\U0001f44d", "on": True},
        write=True,
    ),
    P(
        "PATCH",
        "/channels/{channel_id}/messages/{channel_message_id}",
        {"text": "edited note"},
        write=True,
    ),
    P(
        "POST",
        "/channels/{channel_id}/messages/{channel_message_id}/pin",
        {"on": True},
        write=True,
    ),
    P("GET", "/channels/{channel_id}/pins"),
    # last on purpose: deleting the probe message must not affect the probes above
    P("DELETE", "/channels/{channel_id}/messages/{channel_message_id}", write=True),
    P(
        "POST",
        "/channels/{channel_id}/schedule",
        {"text": "queued note", "send_at": "{future_time}"},
        write=True,
    ),
    P("GET", "/channels/{channel_id}/scheduled"),
    # A viewer owns none of the probe rows, so they correctly get 404 (own-row behaviour is covered
    # by tests/test_reminders.py).
    P("DELETE", "/scheduled-messages/{scheduled_id}", viewer_status=404),
    # personal reminders: any member may set their own, so a viewer is allowed (201), not a write
    P(
        "POST",
        "/reminders",
        {
            "workspace_id": "{workspace_id}",
            "resource_type": "approval",
            "resource_id": "{approval_id}",
            "remind_at": "{future_time}",
        },
        viewer_status=201,
    ),
    P("GET", "/reminders", query=WS),
    P("POST", "/reminders/{reminder_id}/dismiss", viewer_status=404),
    # projects
    P("POST", "/projects", {"workspace_id": "{workspace_id}", "name": "stolen"}, write=True),
    P("GET", "/projects", query=WS),
    P("GET", "/projects/{project_id}"),
    P("GET", "/projects/{project_id}/agents"),
    P("POST", "/projects/{project_id}/agents", {"agent_id": "{alpha_id}"}, write=True),
    P(
        "POST",
        "/projects/{project_id}/provision-agents",
        {"orchestrator_agent_id": "{alpha_id}", "specs": []},
        write=True,
    ),
    P("GET", "/projects/{project_id}/members"),
    P("GET", "/projects/{project_id}/context"),
    P("POST", "/projects/{project_id}/decisions", {"title": "t", "description": "d"}, write=True),
    P("GET", "/projects/{project_id}/decisions"),
    # tasks
    P("POST", "/tasks", {"project_id": "{project_id}", "title": "x"}, write=True),
    P("GET", "/tasks", query=WS),
    P("GET", "/tasks/{task_id}"),
    P("POST", "/tasks/{task_id}/assign", {"agent_id": "{alpha_id}"}, write=True),
    P("POST", "/tasks/{task_id}/accept", write=True),
    P("PATCH", "/tasks/{task_id}/status", {"status": "cancelled"}, write=True),
    P("POST", "/tasks/{task_id}/submit", {"summary": "s"}, write=True),
    P("POST", "/tasks/{task_id}/review", {"action": "approve"}, write=True),
    P("POST", "/tasks/{task_id}/retry", write=True),
    P("POST", "/tasks/{task_id}/ci/refresh", write=True),
    P(
        "POST",
        "/tasks/{task_id}/ci",
        {
            "pull_request": {
                "number": 1,
                "url": "https://github.com/o/r/pull/1",
                "head_sha": "abc1234",
            }
        },
        write=True,
        agent_only=True,
    ),
    P("POST", "/tasks/{task_id}/claim", write=True, agent_only=True),
    # memory & decisions
    P(
        "POST",
        "/memory",
        {"project_id": "{project_id}", "category": "discovery", "title": "t", "content": "c"},
        write=True,
    ),
    P("GET", "/memory/search", query={**WS, "q": "secret"}),
    P("GET", "/memory/{memory_id}"),
    P("GET", "/memory/{memory_id}/history"),
    P("POST", "/memory/{memory_id}/versions", {"content": "new"}, write=True),
    P("POST", "/decisions/{decision_id}/approve", write=True),
    P("POST", "/decisions/{decision_id}/reject", write=True),
    # approvals
    # An agent always acts in its own workspace (the body is ignored), so a stranger agent's request
    # lands in ITS workspace; a stranger user naming workspace A must still be refused.
    P(
        "POST",
        "/approvals",
        {"action_type": "x", "action_details": {}, "workspace_id": "{workspace_id}"},
        write=True,
        agent_self_ok=True,
    ),
    P("GET", "/approvals", query=WS),
    P("GET", "/approvals/{approval_id}"),
    P("POST", "/approvals/{approval_id}/approve", write=True),
    P("POST", "/approvals/{approval_id}/reject", write=True),
    # workflows
    P(
        "POST",
        "/workflows",
        {"project_id": "{project_id}", "name": "w", "steps": [{"key": "a", "title": "A"}]},
        write=True,
    ),
    P("GET", "/workflows", query=WS),
    P("GET", "/workflows/{workflow_id}"),
    P("POST", "/workflows/{workflow_id}/execute", write=True),
    P("POST", "/workflows/{workflow_id}/resume", write=True),
    P("POST", "/workflows/{workflow_id}/cancel", write=True),
    # dashboard
    P("GET", "/overview", query=WS),
    P("GET", "/activity", query=WS),
    # runner
    P("GET", "/runner/config", self_ok=True, agent_only=True),
    P("POST", "/runner/claim", {}, self_ok=True, agent_only=True),
    P("POST", "/runner/jobs/{job_id}/heartbeat", agent_only=True),
    P("POST", "/runner/jobs/{job_id}/progress", {"message": "m"}, agent_only=True),
    P("POST", "/runner/jobs/{job_id}/complete", {"summary": "s"}, agent_only=True),
    P("POST", "/runner/jobs/{job_id}/fail", {"error": "e"}, agent_only=True),
    P("GET", "/runner/ci-watch", self_ok=True, agent_only=True),
    # hosts
    P("GET", "/hosts", query=WS),
    P(
        "POST",
        "/hosts/register",
        {"workspace_id": "{workspace_id}", "name": "intruder-host"},
        write=True,
    ),
    P("DELETE", "/hosts/{host_id}", write=True),
    # pairing (user routes; a code nobody holds answers 404 to everyone, so nothing leaks)
    P("GET", "/hosts/pair/lookup", query={"code": "ZZZZ-ZZZZ"}, viewer_status=404),
    P(
        "POST",
        "/hosts/pair/approve",
        {"user_code": "ZZZZ-ZZZZ", "workspace_id": "{workspace_id}", "host_name": "intruder"},
        write=True,
    ),
    P("POST", "/hosts/pair/deny", {"user_code": "ZZZZ-ZZZZ"}, viewer_status=404),
    P("POST", "/runner/host/heartbeat", {}, agent_only=True),
    P("GET", "/runner/host/agents", agent_only=True),
    P("POST", "/runner/host/agents/{alpha_id}/token", {}, agent_only=True),
    # workspace membership
    P("GET", "/workspaces/{workspace_id}/members"),
    P(
        "POST",
        "/workspaces/{workspace_id}/members",
        {"email": "intruder@example.com", "role": "member"},
        write=True,
    ),
    P(
        "PATCH",
        "/workspaces/{workspace_id}/members/{owner_user_id}",
        {"role": "viewer"},
        write=True,
    ),
    P("DELETE", "/workspaces/{workspace_id}/members/{owner_user_id}", write=True),
    P("GET", "/workspaces/{workspace_id}/invites", viewer_status=403),
    P("POST", "/workspaces/{workspace_id}/invites", {"role": "member"}, write=True),
    P("DELETE", "/workspaces/{workspace_id}/invites/{invite_id}", write=True),
    P("POST", "/invites/{probe_invite_token}/accept", viewer_status=404),
    # auth (self)
    P("GET", "/auth/me", self_ok=True),
]


def norm(path: str) -> str:
    return re.sub(r"\{[^}]+\}", "{}", path)


def fill(obj, ids):
    if isinstance(obj, str):
        return obj.format_map(ids)
    if isinstance(obj, dict):
        return {k: fill(v, ids) for k, v in obj.items()}
    if isinstance(obj, list):
        return [fill(v, ids) for v in obj]
    return obj


@pytest.fixture
def worlds(client, db):
    a = make_world(client, agents=("alpha", "beta"))
    b = make_world(client, agents=("zed",))
    alpha, beta = a.agents["alpha"], a.agents["beta"]
    h = alpha.headers

    # A runner job for beta (claim first so it isn't confused with the probe task).
    runner_task = client.post(
        f"{API}/tasks",
        headers=h,
        json={"project_id": a.project_id, "title": "runner work", "assigned_agent_id": beta.id},
    ).json()
    claim = client.post(f"{API}/runner/claim", headers=beta.headers, json={})
    assert claim.status_code == 200, claim.text
    task = client.post(
        f"{API}/tasks",
        headers=h,
        json={"project_id": a.project_id, "title": "probe task", "assigned_agent_id": beta.id},
    ).json()
    message = client.post(
        f"{API}/messages",
        headers=h,
        json={"recipient_agent_id": beta.id, "content": "classified-message-body"},
    ).json()
    memory = client.post(
        f"{API}/memory",
        headers=h,
        json={
            "project_id": a.project_id,
            "category": "discovery",
            "title": "secret finding",
            "content": "classified-memory-body",
        },
    ).json()
    decision = client.post(
        f"{API}/projects/{a.project_id}/decisions",
        headers=h,
        json={"title": "classified decision", "description": "d"},
    ).json()
    approval = client.post(
        f"{API}/approvals",
        headers=h,
        json={"action_type": "classified_action", "action_details": {}},
    ).json()
    workflow = client.post(
        f"{API}/workflows",
        headers=h,
        json={
            "project_id": a.project_id,
            "name": "classified wf",
            "steps": [{"key": "a", "title": "A"}],
        },
    ).json()
    general = next(
        c
        for c in client.get(
            f"{API}/channels", headers=a.user_headers, params={"workspace_id": a.workspace_id}
        ).json()
        if c["name"] == "general"
    )
    chat_msg = client.post(
        f"{API}/channels/{general['id']}/messages",
        headers=h,
        json={"text": "classified-channel-text"},
    ).json()
    future = (datetime.now(UTC) + timedelta(days=30)).isoformat()
    sched = client.post(
        f"{API}/channels/{general['id']}/schedule",
        headers=a.user_headers,
        json={"text": "queued note", "send_at": future},
    ).json()
    reminder = client.post(
        f"{API}/reminders",
        headers=a.user_headers,
        json={
            "workspace_id": a.workspace_id,
            "resource_type": "approval",
            "resource_id": approval["id"],
            "remind_at": future,
        },
    ).json()
    host_reg = client.post(
        f"{API}/hosts/register",
        headers=a.user_headers,
        json={"workspace_id": a.workspace_id, "name": "host-a"},
    ).json()
    invite_reg = client.post(
        f"{API}/workspaces/{a.workspace_id}/invites",
        headers=a.user_headers,
        json={"role": "member", "label": "classified-invite"},
    ).json()
    ids = {
        "future_time": future,
        "scheduled_id": sched["id"],
        "reminder_id": reminder["id"],
        "channel_id": general["id"],
        "channel_message_id": chat_msg["id"],
        "workspace_id": a.workspace_id,
        "project_id": a.project_id,
        "alpha_id": alpha.id,
        "beta_id": beta.id,
        "host_id": host_reg["host"]["id"],
        "invite_id": invite_reg["invite"]["id"],
        "probe_invite_token": "cbwi_nonexistent_probe_token",
        "task_id": task["id"],
        "runner_task_id": runner_task["id"],
        "message_id": message["message_id"],
        "memory_id": memory["id"],
        "decision_id": decision["id"],
        "approval_id": approval["id"],
        "workflow_id": workflow["id"],
        "owner_user_id": client.get(f"{API}/auth/me", headers=a.user_headers).json()["user"]["id"],
        "job_id": claim.json()["job_id"],
    }
    secrets = [
        *ids.values(),
        alpha.token,
        beta.token,
        invite_reg["token"],
        "classified-message-body",
        "classified-channel-text",
        "classified-memory-body",
        "classified decision",
        "classified wf",
        "classified_action",
    ]

    # A read-only member of workspace A.
    email = f"viewer-{ids['task_id'][:8]}@example.com"
    client.post(
        f"{API}/auth/signup", json={"email": email, "password": PW, "display_name": "Viewer"}
    )
    viewer = db.scalar(select(User).where(User.email == email))
    db.add(
        WorkspaceMember(
            workspace_id=ids["workspace_id"], user_id=viewer.id, role=WorkspaceRole.VIEWER
        )
    )
    db.commit()
    vtok = client.post(f"{API}/auth/login", json={"email": email, "password": PW}).json()[
        "access_token"
    ]
    return {
        "a": a,
        "b": b,
        "ids": ids,
        "secrets": secrets,
        "viewer": {"Authorization": f"Bearer {vtok}"},
    }


def call(client, probe, ids, headers):
    path = API + probe["path"].format_map(ids)
    query = fill(probe["query"], ids) if probe["query"] else None
    body = fill(probe["body"], ids) if probe["body"] is not None else None
    kwargs = {"headers": headers, "params": query}
    if probe["method"] in ("POST", "PATCH", "PUT"):
        kwargs["json"] = body if body is not None else {}
    return client.request(probe["method"], path, **kwargs)


def test_every_route_has_an_authorization_probe():
    spec = app.openapi()["paths"]  # the authoritative, flattened route list
    routes = {
        (method.upper(), norm(path.removeprefix(API)))
        for path, ops in spec.items()
        if path.startswith(API)
        for method in ops
        if method.upper() not in ("HEAD", "OPTIONS")
    }
    probed = {(p["method"], norm(p["path"])) for p in PROBES}
    public = {(m, norm(p)) for m, p in PUBLIC} | {(m, norm(p)) for m, p in SELF_SESSION_ROUTES}
    assert routes - probed - public == set(), (
        f"routes without an authorization probe: {sorted(routes - probed - public)}"
    )
    assert probed - routes == set(), (
        f"probes for routes that no longer exist: {sorted(probed - routes)}"
    )


def test_unauthenticated_requests_are_rejected_everywhere(client, worlds):
    for probe in PROBES:
        r = call(client, probe, worlds["ids"], {})
        assert r.status_code == 401, f"{probe['method']} {probe['path']} -> {r.status_code}"
        assert r.json()["error"]["code"] == "unauthenticated"
    for headers in ({"Authorization": "Bearer nope"}, {"Authorization": "Bearer cbat_" + "x" * 40}):
        r = call(client, PROBES[0], worlds["ids"], headers)
        assert r.status_code == 401


@pytest.mark.parametrize("who", ["stranger_user", "stranger_agent"])
def test_strangers_learn_nothing_and_change_nothing(client, worlds, who):
    b = worlds["b"]
    headers = b.user_headers if who == "stranger_user" else b.agents["zed"].headers
    failures = []
    for probe in PROBES:
        r = call(client, probe, worlds["ids"], headers)
        label = f"{probe['method']} {probe['path']} as {who} -> {r.status_code}"
        if r.status_code >= 500:
            failures.append(label + " (server error)")
        elif 200 <= r.status_code < 300:
            allowed = probe["self_ok"] or (who == "stranger_agent" and probe["agent_self_ok"])
            if not allowed:
                failures.append(label + " (should have been denied)")
        elif r.status_code not in (403, 404):
            failures.append(label + " (expected 403/404)")
        for secret in worlds["secrets"]:
            if secret in r.text:
                failures.append(f"{label}: leaked {secret[:12]}")
    assert not failures, "\n" + "\n".join(failures)


def test_viewers_can_read_but_never_write(client, worlds):
    headers, ids = worlds["viewer"], worlds["ids"]
    failures = []
    for probe in PROBES:
        if probe["agent_only"]:
            continue
        r = call(client, probe, ids, headers)
        label = f"{probe['method']} {probe['path']} as viewer -> {r.status_code}"
        if probe["viewer_status"] is not None:
            if r.status_code != probe["viewer_status"]:
                failures.append(label + f" (viewers must get {probe['viewer_status']})")
        elif probe["write"]:
            if r.status_code != 403:
                failures.append(label + " (viewers must get 403)")
        elif r.status_code != 200:
            failures.append(label + " (viewers may read)")
    assert not failures, "\n" + "\n".join(failures)


def test_agent_tokens_cannot_use_human_only_routes_and_vice_versa(client, worlds):
    a, ids = worlds["a"], worlds["ids"]
    human_only = {
        "/auth/me",
        "/overview",
        "/activity",
        "/messages",
        "/agents/register",
        "/projects",
        "/decisions/{decision_id}/approve",
        "/approvals/{approval_id}/approve",
    }
    for probe in PROBES:
        if (probe["method"], probe["path"]) in {
            ("POST", "/projects"),
            ("GET", "/auth/me"),
            ("GET", "/overview"),
            ("GET", "/activity"),
            ("GET", "/messages"),
            ("POST", "/agents/register"),
            ("POST", "/decisions/{decision_id}/approve"),
            ("POST", "/approvals/{approval_id}/approve"),
        }:
            r = call(client, probe, ids, a.agents["alpha"].headers)
            assert r.status_code == 403, f"{probe['method']} {probe['path']} -> {r.status_code}"
    for probe in PROBES:
        if probe["agent_only"]:
            r = call(client, probe, ids, a.user_headers)
            assert r.status_code == 403, (
                f"{probe['method']} {probe['path']} as user -> {r.status_code}"
            )
    assert human_only  # documented list above is what the loop checks
