import asyncio
import itertools
import json
from dataclasses import dataclass, field

from mcp import ClientSession
from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client

PW = "correct-horse-battery"
_counter = itertools.count(1)


@dataclass
class AgentCtx:
    id: str
    token: str
    name: str

    @property
    def headers(self) -> dict:
        return {"Authorization": f"Bearer {self.token}"}


@dataclass
class World:
    client: object
    user_headers: dict
    workspace_id: str
    project_id: str | None = None
    agents: dict[str, AgentCtx] = field(default_factory=dict)

    def add_agent(self, name: str, in_project: bool = True) -> AgentCtx:
        r = self.client.post(
            "/api/v1/agents/register",
            headers=self.user_headers,
            json={"workspace_id": self.workspace_id, "name": name, "role": "dev"},
        )
        assert r.status_code == 201, r.text
        ctx = AgentCtx(id=r.json()["agent"]["id"], token=r.json()["token"], name=name)
        self.agents[name] = ctx
        if in_project and self.project_id:
            r = self.client.post(
                f"/api/v1/projects/{self.project_id}/agents",
                headers=self.user_headers,
                json={"agent_id": ctx.id},
            )
            assert r.status_code == 204, r.text
        return ctx


def make_world(client, *, agents=("alpha", "beta"), project=True) -> World:
    n = next(_counter)
    email = f"user{n}@example.com"
    client.post(
        "/api/v1/auth/signup",
        json={"email": email, "password": PW, "display_name": f"U{n}"},
    )
    tok = client.post("/api/v1/auth/login", json={"email": email, "password": PW}).json()
    headers = {"Authorization": f"Bearer {tok['access_token']}"}
    ws = client.get("/api/v1/auth/me", headers=headers).json()["workspaces"][0]["id"]
    world = World(client, headers, ws)
    if project:
        r = client.post(
            "/api/v1/projects", headers=headers, json={"workspace_id": ws, "name": f"proj{n}"}
        )
        assert r.status_code == 201, r.text
        world.project_id = r.json()["id"]
    for name in agents:
        world.add_agent(name)
    return world


class McpToolError(Exception):
    pass


class Mcp:
    """Tiny MCP client over real Streamable HTTP (one session per call; the server is stateless)."""

    def __init__(self, url: str, token: str | None):
        self.url = url
        self.token = token

    async def _with_session(self, fn):
        headers = {"Authorization": f"Bearer {self.token}"} if self.token else {}
        async with create_mcp_http_client(headers=headers) as http:
            async with streamable_http_client(self.url, http_client=http) as streams:
                async with ClientSession(*streams[:2]) as session:
                    await session.initialize()
                    return await fn(session)

    def call(self, tool: str, **args):
        async def go(session):
            return await session.call_tool(tool, args)

        res = asyncio.run(self._with_session(go))
        if res.is_error:
            raise McpToolError(res.content[0].text)
        sc = res.structured_content
        if sc is None:  # plain-dict tool results arrive as JSON text
            return json.loads(res.content[0].text)
        return sc["result"] if set(sc) == {"result"} else sc

    def tools(self) -> list[str]:
        async def go(session):
            return [t.name for t in (await session.list_tools()).tools]

        return asyncio.run(self._with_session(go))
