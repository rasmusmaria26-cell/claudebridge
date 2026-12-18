"""Response compression for the REST API (the MCP mount and streams are left alone)."""

from starlette.middleware.gzip import GZipMiddleware
from starlette.types import Receive, Scope, Send

_SKIP_PREFIXES = ("/mcp",)


class ApiGZipMiddleware(GZipMiddleware):
    """GZip for HTTP JSON responses over `minimum_size` bytes.

    Starlette already skips `text/event-stream` and non-HTTP scopes; the MCP mount is excluded
    explicitly so its streamable-HTTP framing can never be buffered or altered.
    """

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope.get("path", "").startswith(_SKIP_PREFIXES):
            await self.app(scope, receive, send)
            return
        await super().__call__(scope, receive, send)
