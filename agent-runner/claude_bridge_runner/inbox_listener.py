"""Finds work. A durable queue in the database, polled by the runner: nothing wakes Claude by itself."""

import logging

from .api_client import ApiClient, ApiError, NetworkError

log = logging.getLogger("claudebridge.runner.listener")


class TaskListener:
    def __init__(self, api: ApiClient) -> None:
        self._api = api

    def poll_task(self) -> dict | None:
        """Atomically claims the next eligible task. Raises NetworkError if the server is unreachable."""
        return self._api.claim()

    def unread_messages(self) -> int:
        """Number of unread inbox messages (informational: messages never trigger execution)."""
        try:
            resp = self._api.request(
                "GET", "/messages/inbox?unread_only=true&limit=100", attempts=1
            )
            return len(resp.json().get("items", []))
        except (ApiError, NetworkError):
            return 0
