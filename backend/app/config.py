from functools import lru_cache
from urllib.parse import urlsplit

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_LOCAL_DASHBOARD_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def _safe_origin(raw: str) -> str | None:
    """Return a clean scheme://host[:port] origin for https or local http, or None."""
    s = raw.strip()
    if not s:
        return None
    try:
        u = urlsplit(s)
    except ValueError:
        return None
    if u.username or u.password or not u.hostname:
        return None
    scheme = u.scheme.lower()
    if scheme == "https" or (scheme == "http" and u.hostname.lower() in _LOCAL_DASHBOARD_HOSTS):
        return f"{scheme}://{u.netloc}"
    return None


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
    # Optional session-mode / direct URL for the few features a transaction pooler cannot serve
    # (the migration advisory lock and the LISTEN thread). Unset = use DATABASE_URL for everything.
    direct_database_url: str | None = None
    # Set only when DATABASE_URL points at a transaction pooler (Supavisor port 6543): turns off
    # psycopg's automatic prepared statements, which such poolers do not support.
    db_transaction_pooler: bool = False
    db_pool_size: int = Field(default=5, ge=1, le=100)
    db_max_overflow: int = Field(default=10, ge=0, le=100)
    db_pool_recycle: int = Field(default=1800, ge=-1)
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
    # Public origin of the web dashboard when hosted separately from the API (e.g. Render Static Site).
    dashboard_url: str = ""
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
    # Per-account login attempts (hash of the email), so guessing spread over many IPs is throttled too.
    rate_limit_login_per_account: int = Field(default=10, ge=1)
    rate_limit_login_window_seconds: int = Field(default=600, ge=1)
    # Chat anti-flood: messages per sender per channel inside the window (agents included).
    rate_limit_chat_per_channel: int = Field(default=15, ge=1)
    rate_limit_chat_window_seconds: int = Field(default=10, ge=1)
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
    def direct_url(self) -> str:
        """URL for session-level features (advisory lock, LISTEN, migrations)."""
        return self.direct_database_url or self.database_url

    @property
    def db_connect_args(self) -> dict:
        # libpq TCP keepalives drop dead connections (NAT/pooler idle cuts) instead of hanging.
        args: dict = {
            "keepalives": 1,
            "keepalives_idle": 30,
            "keepalives_interval": 10,
            "keepalives_count": 5,
        }
        if self.db_transaction_pooler:
            args["prepare_threshold"] = None
        return args

    @property
    def mcp_allowed_host_list(self) -> list[str]:
        return [h.strip() for h in self.mcp_allowed_hosts.split(",") if h.strip()]

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def resolved_dashboard_url(self) -> str | None:
        """Public web dashboard origin for clients like the ORCA panel, or None when same-host."""
        if self.dashboard_url.strip():
            return _safe_origin(self.dashboard_url)
        https_origins = [
            origin
            for raw in self.cors_origin_list
            if raw != "*" and (origin := _safe_origin(raw)) and origin.startswith("https://")
        ]
        return https_origins[0] if len(https_origins) == 1 else None


@lru_cache
def get_settings() -> Settings:
    return Settings()
