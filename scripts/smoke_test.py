"""Post-deployment smoke test: drives a live ClaudeBridge exactly like two real agents would.

    python scripts/smoke_test.py --base-url https://bridge.example.com
    python scripts/smoke_test.py --base-url https://localhost:8443 --ca-file caddy-root.crt

It creates a throwaway user (unless --email/--password are given), registers two agents, and checks:
HTTPS + health, sign-in, the MCP endpoint (tools, auth, messaging), task delegation through review,
shared memory, the dashboard WebSocket, and that bad credentials are rejected. Exit code 0 = all passed.
Run it with the backend virtualenv (needs httpx, mcp, websockets).
"""

import argparse
import asyncio
import json
import os
import secrets
import ssl
import sys
import time

import httpx

PASS, FAIL = "\033[32mPASS\033[0m", "\033[31mFAIL\033[0m"
results: list[tuple[bool, str]] = []


def check(ok: bool, label: str, detail: str = "") -> bool:
    results.append((ok, label))
    print(f"  [{PASS if ok else FAIL}] {label}" + (f"  ({detail})" if detail and not ok else ""))
    return ok


class Api:
    def __init__(self, base: str, verify) -> None:
        self.base = base.rstrip("/")
        self.http = httpx.Client(base_url=self.base + "/api/v1", verify=verify, timeout=30)

    def call(self, method, path, token=None, **kw):
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        return self.http.request(method, path, headers=headers, **kw)


async def mcp_call(base: str, token: str, tool: str, args: dict, verify):
    from mcp import ClientSession
    from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client

    async with create_mcp_http_client(headers={"Authorization": f"Bearer {token}"}) as http:
        async with streamable_http_client(f"{base}/mcp", http_client=http) as streams:
            async with ClientSession(*streams[:2]) as session:
                await session.initialize()
                res = await session.call_tool(tool, args)
                if res.is_error:
                    raise RuntimeError(res.content[0].text)
                return json.loads(res.content[0].text) if res.structured_content is None else res.structured_content


def mcp(base, token, tool, verify, **args):
    out = asyncio.run(mcp_call(base, token, tool, args, verify))
    return out["result"] if isinstance(out, dict) and set(out) == {"result"} else out


def websocket_check(base: str, token: str, workspace_id: str, verify, trigger) -> bool:
    from websockets.sync.client import connect

    url = base.replace("https://", "wss://").replace("http://", "ws://") + "/api/v1/ws"
    ctx = ssl.create_default_context(cafile=verify if isinstance(verify, str) else None) if url.startswith("wss") else None
    if url.startswith("wss") and verify is False:
        ctx = ssl.create_default_context()
        ctx.check_hostname, ctx.verify_mode = False, ssl.CERT_NONE
    with connect(url, ssl=ctx, open_timeout=10) as sock:
        sock.send(json.dumps({"type": "auth", "token": token, "workspace_id": workspace_id}))
        if json.loads(sock.recv(timeout=10)).get("type") != "ready":
            return False
        trigger()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                msg = json.loads(sock.recv(timeout=2))
            except TimeoutError:
                continue
            if msg.get("type") == "event":
                return True
    return False


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--ca-file", help="trust this CA certificate (e.g. Caddy's local root)")
    ap.add_argument("--insecure", action="store_true", help="skip TLS verification (testing only)")
    ap.add_argument("--invite-code", default="")
    ap.add_argument("--email")
    ap.add_argument("--password")
    ap.add_argument("--metrics-token", default="")
    args = ap.parse_args()

    verify = False if args.insecure else (args.ca_file or True)
    if args.ca_file:
        os.environ["SSL_CERT_FILE"] = args.ca_file  # picked up by the MCP client's HTTP stack
    if args.insecure:
        print("WARNING: TLS verification disabled; the MCP step needs a trusted cert and may fail.")
    base = args.base_url.rstrip("/")
    api = Api(base, verify)
    suffix = secrets.token_hex(3)
    email = args.email or f"smoke-{suffix}@example.com"
    password = args.password or secrets.token_urlsafe(18)

    print(f"Smoke test against {base}")
    print("\n1. Transport and health")
    check(base.startswith("https://") or "localhost" in base, "served over HTTPS (or localhost)")
    r = api.call("GET", "/health")
    check(r.status_code == 200 and r.json().get("database") == "ok", "GET /health (database ok)", r.text)
    hdr = r.headers
    check(hdr.get("x-content-type-options") == "nosniff" and "x-request-id" in hdr, "security headers + request id")
    if base.startswith("https://"):
        check("strict-transport-security" in hdr, "HSTS header present")
    page = httpx.get(base + "/", verify=verify, timeout=30)
    check(page.status_code == 200 and "<div id=\"root\">" in page.text, "dashboard is served")
    check(api.call("GET", "/auth/me").status_code == 401, "unauthenticated request is rejected")

    print("\n2. Accounts and agents")
    cfg = api.call("GET", "/auth/config").json()
    if not args.email:
        body = {"email": email, "password": password, "display_name": "Smoke Test"}
        if cfg.get("invite_code_required"):
            body["invite_code"] = args.invite_code
        r = api.call("POST", "/auth/signup", json=body)
        if not check(r.status_code == 201, "sign up a throwaway user", f"{r.status_code} {r.text}"):
            print("  (sign-ups may be closed: pass --email/--password for an existing account)")
            return 1
    r = api.call("POST", "/auth/login", json={"email": email, "password": password})
    if not check(r.status_code == 200, "sign in", r.text):
        return 1
    user_token = r.json()["access_token"]
    me = api.call("GET", "/auth/me", user_token).json()
    ws = me["workspaces"][0]["id"]
    agents = {}
    for name in (f"alpha-{suffix}", f"beta-{suffix}"):
        r = api.call("POST", "/agents/register", user_token, json={"workspace_id": ws, "name": name})
        check(r.status_code == 201 and r.json()["token"].startswith("cbat_"), f"register agent {name}", r.text)
        agents[name.split("-")[0]] = (r.json()["agent"]["id"], r.json()["token"])
    proj = api.call("POST", "/projects", user_token, json={"workspace_id": ws, "name": f"smoke-{suffix}"}).json()
    for aid, _ in agents.values():
        api.call("POST", f"/projects/{proj['id']}/agents", user_token, json={"agent_id": aid})
    (a_id, a_tok), (b_id, b_tok) = agents["alpha"], agents["beta"]
    check(api.call("GET", "/messages/inbox", "cbat_" + "x" * 43).status_code == 401, "a forged agent token is rejected")

    print("\n3. MCP over Streamable HTTP")
    try:
        tools = asyncio.run(_tools(base, a_tok))
        check({"send_message", "get_inbox", "delegate_task", "get_task", "save_project_memory"} <= set(tools), f"MCP lists {len(tools)} tools")
        sent = mcp(base, a_tok, "send_message", verify, recipient_agent_id=b_id, content="hello from alpha", subject="smoke")
        check(sent["delivery_status"] == "queued", "alpha -> beta message persisted")
        inbox = mcp(base, b_tok, "get_inbox", verify)
        check(any(m["subject"] == "smoke" for m in inbox["items"]), "beta receives it")
        try:
            asyncio.run(mcp_call(base, "cbat_" + "y" * 43, "list_agents", {}, verify))
            check(False, "MCP rejects a bad token")
        except Exception:
            check(True, "MCP rejects a bad token")

        print("\n4. Delegation, execution evidence and review")
        task = mcp(base, a_tok, "delegate_task", verify, project_id=proj["id"], agent_id=b_id, title="Smoke task", description="x")
        mcp(base, b_tok, "accept_task", verify, task_id=task["id"])
        mcp(base, b_tok, "update_task_status", verify, task_id=task["id"], status="running")
        mcp(base, b_tok, "submit_task_result", verify, task_id=task["id"], summary="done", branch="agent/beta/smoke", commit_hash="abc1234", tests={"passed": 1, "failed": 0})
        got = mcp(base, a_tok, "get_task", verify, task_id=task["id"])
        check(got["status"] == "submitted" and got["results"][0]["git_commit"] == "abc1234", "alpha retrieves beta's submitted result")
        mcp(base, a_tok, "request_review", verify, task_id=task["id"])
        done = mcp(base, a_tok, "approve_task", verify, task_id=task["id"])
        check(done["status"] == "completed", "alpha reviews and approves")

        print("\n5. Shared memory")
        mcp(base, a_tok, "save_project_memory", verify, project_id=proj["id"], title="Smoke note", content="shared knowledge for both agents")
        found = mcp(base, b_tok, "search_project_memory", verify, query="shared knowledge")
        check(bool(found) and found[0]["title"] == "Smoke note", "beta finds alpha's memory")
    except Exception as exc:  # noqa: BLE001
        check(False, "MCP flow", f"{type(exc).__name__}: {exc}")

    print("\n6. Dashboard real-time")
    try:
        ok = websocket_check(base, user_token, ws, verify, lambda: api.call("POST", "/agents/heartbeat", a_tok, json={"status": "online"}))
        check(ok, "WebSocket streams live events")
    except Exception as exc:  # noqa: BLE001
        check(False, "WebSocket", f"{type(exc).__name__}: {exc}")
    ov = api.call("GET", "/overview", user_token, params={"workspace_id": ws}).json()
    project_tasks = api.call(
        "GET", "/tasks", user_token, params={"workspace_id": ws, "project_id": proj["id"]}
    ).json().get("items", [])
    check(
        ov.get("tasks_by_status", {}).get("completed", 0) >= 1
        and any(t.get("id") == task["id"] and t.get("status") == "completed" for t in project_tasks),
        "overview reflects the completed task",
    )

    if args.metrics_token:
        m = api.call("GET", "/metrics", args.metrics_token)
        check(m.status_code == 200 and "claudebridge_http_requests_total" in m.text, "metrics endpoint")

    failed = [label for ok, label in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    if failed:
        print("FAILED:", *failed, sep="\n  - ")
    return 1 if failed else 0


async def _tools(base: str, token: str) -> list[str]:
    from mcp import ClientSession
    from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client

    async with create_mcp_http_client(headers={"Authorization": f"Bearer {token}"}) as http:
        async with streamable_http_client(f"{base}/mcp", http_client=http) as streams:
            async with ClientSession(*streams[:2]) as session:
                await session.initialize()
                return [t.name for t in (await session.list_tools()).tools]


if __name__ == "__main__":
    sys.exit(main())
