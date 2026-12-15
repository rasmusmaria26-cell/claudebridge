"""Authenticated ClaudeBridge client with exponential backoff on transient failures."""

import random
import time
from collections.abc import Callable

import httpx

from . import __version__
from .config import RunnerConfig


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(f"{status} {code}: {message}")
        self.status = status
        self.code = code
        self.message = message


class NetworkError(Exception):
    """The server stayed unreachable/unhealthy through all retry attempts."""


class ApiClient:
    def __init__(
        self,
        config: RunnerConfig,
        *,
        token: str | None = None,
        transport: httpx.BaseTransport | None = None,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self._config = config
        self._sleep = sleep
        bearer = config.agent_token if token is None else token
        self._http = httpx.Client(
            base_url=f"{config.server_url}/api/v1",
            headers={
                "Authorization": f"Bearer {bearer}",
                "User-Agent": f"claudebridge-runner/{__version__}",
            },
            timeout=config.request_timeout_seconds,
            transport=transport,
        )

    def close(self) -> None:
        self._http.close()

    def _delay(self, attempt: int) -> float:
        base = min(self._config.backoff_max_seconds, self._config.backoff_base_seconds * 2**attempt)
        return random.uniform(base / 2, base)  # jitter avoids synchronized retries

    def request(self, method: str, path: str, *, json=None, attempts: int | None = None):
        """Retries network errors, 429 and 5xx. Other 4xx are final and raise ApiError."""
        attempts = attempts or self._config.max_retry_attempts
        last: Exception | None = None
        for attempt in range(attempts):
            try:
                resp = self._http.request(method, path, json=json)
            except httpx.TransportError as exc:
                last = exc
            else:
                if resp.status_code < 400:
                    return resp
                if resp.status_code == 429 or resp.status_code >= 500:
                    last = ApiError(resp.status_code, "server_error", resp.text[:200])
                else:
                    raise self._error(resp)
            if attempt < attempts - 1:
                self._sleep(self._delay(attempt))
        raise NetworkError(f"{method} {path} failed after {attempts} attempts: {last}")

    @staticmethod
    def _error(resp: httpx.Response) -> ApiError:
        try:
            err = resp.json()["error"]
            return ApiError(resp.status_code, err.get("code", "error"), err.get("message", ""))
        except Exception:
            return ApiError(resp.status_code, "error", resp.text[:200])

    # ---- endpoints -------------------------------------------------------------------

    def runner_config(self) -> dict:
        return self.request("GET", "/runner/config").json()

    def agent_heartbeat(self, status: str, health: dict) -> None:
        self.request(
            "POST",
            "/agents/heartbeat",
            json={"status": status, "runner_version": __version__, "health": health},
            attempts=2,
        )

    def claim(self) -> dict | None:
        resp = self.request("POST", "/runner/claim")
        return None if resp.status_code == 204 else resp.json()

    def job_heartbeat(self, job_id: str) -> dict:
        return self.request("POST", f"/runner/jobs/{job_id}/heartbeat", attempts=2).json()

    def job_progress(self, job_id: str, message: str, percent: int | None = None) -> dict:
        body = {"message": message[:2000], "percent": percent}
        return self.request("POST", f"/runner/jobs/{job_id}/progress", json=body, attempts=2).json()

    def job_complete(self, job_id: str, body: dict) -> dict:
        return self.request("POST", f"/runner/jobs/{job_id}/complete", json=body).json()

    def job_fail(self, job_id: str, body: dict) -> dict:
        return self.request("POST", f"/runner/jobs/{job_id}/fail", json=body).json()

    def ci_watch(self) -> list[dict]:
        """Pull requests of this agent's submitted tasks that need to be re-read from GitHub."""
        return self.request("GET", "/runner/ci-watch", attempts=2).json().get("items", [])

    def report_ci(self, task_id: str, pull_request: dict, ci_checks: list[dict]) -> dict:
        body = {"pull_request": pull_request, "ci_checks": ci_checks}
        return self.request("POST", f"/tasks/{task_id}/ci", json=body, attempts=2).json()

    # ---- host endpoints ---------------------------------------------------------------

    def host_heartbeat(
        self,
        installed_executors: list[str],
        configured_project_ids: list[str],
    ) -> dict:
        return self.request(
            "POST",
            "/runner/host/heartbeat",
            json={
                "installed_executors": installed_executors,
                "configured_project_ids": configured_project_ids,
                "runner_version": __version__,
            },
            attempts=2,
        ).json()

    def list_hosted_agents(self) -> list[dict]:
        return self.request("GET", "/runner/host/agents", attempts=2).json()

    def mint_hosted_agent_token(self, agent_id: str) -> dict:
        return self.request(
            "POST", f"/runner/host/agents/{agent_id}/token", json={}, attempts=2
        ).json()
