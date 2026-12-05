"""`python -m claude_bridge_runner register ...`: register an agent from the terminal.

Uses YOUR login (an agent credential cannot register agents here), creates the agent, optionally puts it
under a commander and into projects, and saves its one-time token to a private file instead of printing
it, so the token never lands in a terminal scrollback or a chat transcript unless you ask for that.

CLI syntax in the connect hints was verified against `claude mcp add`, `codex mcp add` (0.172.0) and
`agy mcp add` on 2026-12-05.
"""

import argparse
import getpass
import json
import os
import sys
from pathlib import Path

import httpx

TOKEN_ENV = "CLAUDEBRIDGE_AGENT_TOKEN"
TOOLS = ("claude", "codex", "agy")


class RegisterError(Exception):
    pass


def _check_server(url: str) -> str:
    url = url.rstrip("/")
    host = url.split("://", 1)[-1].split("/", 1)[0].split(":")[0]
    local = host in ("localhost", "127.0.0.1", "::1")
    if not url.startswith("https://") and not (url.startswith("http://") and local):
        raise RegisterError(
            "The server URL must use https:// (plain http is only allowed for localhost)"
        )
    return url


def _api(client: httpx.Client, method: str, path: str, *, token: str | None = None, **kw):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    try:
        res = client.request(method, f"/api/v1{path}", headers=headers, **kw)
    except httpx.HTTPError as exc:
        raise RegisterError(f"Could not reach the server: {exc}") from None
    if res.status_code >= 400:
        try:
            message = res.json()["error"]["message"]
        except (ValueError, KeyError, TypeError):
            message = res.text[:200]
        raise RegisterError(f"{method} {path} failed ({res.status_code}): {message}")
    return res.json() if res.content else None


def _pick(items: list[dict], name: str | None, what: str) -> dict:
    if name is None:
        if len(items) == 1:
            return items[0]
        raise RegisterError(
            f"You have {len(items)} {what}s; choose one with --{what}. Options: "
            + ", ".join(i["name"] for i in items)
        )
    for item in items:
        if item["name"] == name:
            return item
    raise RegisterError(
        f"No {what} named '{name}'. Options: " + ", ".join(i["name"] for i in items)
    )


def register(client: httpx.Client, args: argparse.Namespace, email: str, password: str) -> dict:
    login = _api(client, "POST", "/auth/login", json={"email": email, "password": password})
    token = login["access_token"]
    me = _api(client, "GET", "/auth/me", token=token)
    workspace = _pick(me["workspaces"], args.workspace, "workspace")
    ws = workspace["id"]

    commander_id = None
    if args.commander:
        agents = _api(client, "GET", "/agents", token=token, params={"workspace_id": ws})
        commander = _pick(agents, args.commander, "commander")
        if commander.get("commander_id"):
            raise RegisterError(
                f"'{args.commander}' is itself commanded; choose the lead of its unit"
            )
        commander_id = commander["id"]

    projects = []
    if args.project:
        listed = _api(client, "GET", "/projects", token=token, params={"workspace_id": ws})
        projects = [_pick(listed, name, "project") for name in args.project]

    body = {"workspace_id": ws, "name": args.name, "role": args.role}
    if args.description:
        body["description"] = args.description
    if commander_id:
        body["commander_id"] = commander_id
    created = _api(client, "POST", "/agents/register", token=token, json=body)
    agent, agent_token = created["agent"], created["token"]
    for project in projects:
        _api(
            client,
            "POST",
            f"/projects/{project['id']}/agents",
            token=token,
            json={"agent_id": agent["id"]},
        )
    return {
        "agent": agent,
        "token": agent_token,
        "workspace": workspace["name"],
        "commander": args.commander,
        "projects": [p["name"] for p in projects],
    }


def save_token(path: Path, token: str, force: bool) -> None:
    flags = os.O_WRONLY | os.O_CREAT | (os.O_TRUNC if force else os.O_EXCL)
    try:
        fd = os.open(path, flags, 0o600)
    except FileExistsError:
        raise RegisterError(
            f"{path} already exists; choose another --token-file or pass --force"
        ) from None
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(token + "\n")


def connect_hints(tool: str, server: str, token_file: str | None, name: str) -> list[str]:
    mcp = f"{server}/mcp"
    load = f"$env:{TOKEN_ENV} = (Get-Content {token_file}) " if token_file else ""
    lines = []
    if tool == "codex":
        lines += [
            f"codex mcp add claudebridge --url {mcp} --bearer-token-env-var {TOKEN_ENV}",
            f"# then, in the terminal that starts Codex, set {TOKEN_ENV} to the token (PowerShell: {load.strip()})",
        ]
    elif tool == "agy":
        lines += [
            f'agy mcp add --header "Authorization: Bearer $env:{TOKEN_ENV}" claudebridge {mcp}   # PowerShell',
            f'agy mcp add --header "Authorization: Bearer ${TOKEN_ENV}" claudebridge {mcp}       # bash',
        ]
    else:
        lines += [
            f'claude mcp add --transport http claudebridge {mcp} --header "Authorization: Bearer $env:{TOKEN_ENV}"   # PowerShell',
            f'claude mcp add --transport http claudebridge {mcp} --header "Authorization: Bearer ${TOKEN_ENV}"       # bash',
        ]
    lines += [
        "",
        "To let the runner execute tasks for this agent, put this in its runner.toml:",
        f'  agent_name = "{name}"',
        f'  executor = "{tool}"',
        f"  (and set {TOKEN_ENV} in the environment)",
    ]
    return lines


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(
        prog="claude-bridge-runner register",
        description="Register an agent with ClaudeBridge using your own login.",
    )
    p.add_argument(
        "--server",
        default=os.environ.get("CLAUDEBRIDGE_URL"),
        help="server URL (or CLAUDEBRIDGE_URL)",
    )
    p.add_argument(
        "--email",
        default=os.environ.get("CLAUDEBRIDGE_EMAIL"),
        help="your login (or CLAUDEBRIDGE_EMAIL)",
    )
    p.add_argument("--name", required=True)
    p.add_argument("--role", default="developer")
    p.add_argument("--tool", choices=TOOLS, default="claude", help="which tool will run this agent")
    p.add_argument("--commander", help="name of the agent that directs this one (a unit's lead)")
    p.add_argument(
        "--project", action="append", help="project name to add the agent to (repeatable)"
    )
    p.add_argument("--workspace", help="workspace name, if you have more than one")
    p.add_argument("--description")
    p.add_argument("--token-file", help="where to save the token (default ./<name>.token)")
    p.add_argument("--force", action="store_true", help="overwrite an existing token file")
    p.add_argument(
        "--print-token", action="store_true", help="print the token instead of saving it"
    )
    p.add_argument("--json", action="store_true", help="machine-readable output")
    args = p.parse_args(argv)

    try:
        if not args.server:
            raise RegisterError("Give the server with --server or CLAUDEBRIDGE_URL")
        if not args.email:
            raise RegisterError("Give your login with --email or CLAUDEBRIDGE_EMAIL")
        server = _check_server(args.server)
        password = os.environ.get("CLAUDEBRIDGE_PASSWORD") or getpass.getpass(
            "ClaudeBridge password: "
        )
        with httpx.Client(base_url=server, timeout=30) as client:
            result = register(client, args, args.email, password)
        token_file = None
        if not args.print_token:
            token_file = Path(args.token_file or f"{args.name}.token")
            save_token(token_file, result["token"], args.force)
    except RegisterError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    if args.json:
        out = {k: v for k, v in result.items() if k != "token"}
        out["token_file"] = str(token_file) if token_file else None
        if args.print_token:
            out["token"] = result["token"]
        print(json.dumps(out, indent=2))
        return 0
    agent = result["agent"]
    where = f" under commander '{result['commander']}'" if result["commander"] else ""
    print(
        f"Registered '{agent['name']}' ({args.tool}) in workspace '{result['workspace']}'{where}."
    )
    if result["projects"]:
        print("Added to project(s): " + ", ".join(result["projects"]))
    if token_file:
        print(f"Token saved to {token_file} (shown only once; keep it private).")
    else:
        print(f"Token (shown only once): {result['token']}")
    print("\nConnect it:")
    for line in connect_hints(
        args.tool, server, str(token_file) if token_file else None, agent["name"]
    ):
        print("  " + line if line else "")
    return 0
