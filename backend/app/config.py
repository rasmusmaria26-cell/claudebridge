from functools import lru_cache

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=("../.env", ".env"), env_file_encoding="utf-8", extra="ignore"
    )

    app_env: str = "development"
    app_name: str = "ClaudeBridge"
    log_level: str = "INFO"
    database_url: str = Field(
        default="postgresql+psycopg://claudebridge:change-me-dev-only@127.0.0.1:5433/claudebridge"
    )
    jwt_secret: str = "change-me-generate-a-long-random-string"
    access_token_ttl_minutes: int = 15
    refresh_token_ttl_days: int = 14
    agent_offline_after_seconds: int = 90
    # A unit's commander may register its own sub-agents through MCP (register_subagent).
    # Set false to make registration a dashboard/CLI-only (human) action.
    agent_self_registration_enabled: bool = True
    max_subagents_per_commander: int = 10
    max_subagent_registrations_per_hour: int = 30
    subagent_token_fallback_enabled: bool = False
    cors_origins: str = "http://localhost:5173"
    # Comma-separated Host headers accepted by the MCP endpoint (DNS-rebinding protection).
    # Empty disables the check (development only).
    mcp_allowed_hosts: str = ""

    # Sign-ups. On a public server turn these down after creating your accounts.
    signup_enabled: bool = True
    signup_invite_code: str = ""  # when set, sign-up requires this code

    # Hardening
    rate_limit_enabled: bool | None = None  # None: on, except when APP_ENV=test
    rate_limit_auth_per_minute: int = 20  # login/signup/refresh per client IP
    rate_limit_register_per_minute: int = 30
    rate_limit_default_per_minute: int = 600  # per credential (or IP when anonymous)
    max_request_bytes: int = 2_000_000
    trust_proxy_headers: bool = False  # honour X-Forwarded-For (only behind one trusted proxy)
    hsts_enabled: bool | None = None  # None: on in production
    docs_enabled: bool | None = None  # None: off in production
    metrics_token: str = ""  # empty disables /api/v1/metrics

    # Runner dispatch (see services/runner_service.py)
    runner_poll_interval_seconds: int = 5
    runner_heartbeat_interval_seconds: int = 15
    runner_stale_after_seconds: int = 120
    runner_max_stale_recoveries: int = 3

    @model_validator(mode="after")
    def _require_real_secret_in_production(self) -> "Settings":
        weak = self.jwt_secret.startswith("change-me") or len(self.jwt_secret) < 32
        if self.app_env == "production" and weak:
            raise ValueError("JWT_SECRET must be a random value of at least 32 chars in production")
        if self.app_env == "production" and not self.mcp_allowed_host_list:
            raise ValueError("MCP_ALLOWED_HOSTS must list the public host(s) in production")
        return self

    @property
    def mcp_allowed_host_list(self) -> list[str]:
        return [h.strip() for h in self.mcp_allowed_hosts.split(",") if h.strip()]

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()
