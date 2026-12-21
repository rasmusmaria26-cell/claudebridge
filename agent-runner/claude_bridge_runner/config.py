"""Runner configuration: TOML file + environment. Secrets come only from the environment."""

import os
import tomllib
import uuid
from dataclasses import dataclass, field
from pathlib import Path

TOKEN_ENV = "CLAUDEBRIDGE_AGENT_TOKEN"
HOST_TOKEN_ENV = "CLAUDEBRIDGE_HOST_TOKEN"

DEFAULT_ALLOWED_TOOLS = (
    "Read",
    "Glob",
    "Grep",
    "Edit",
    "Write",
    "Bash(git status *)",
    "Bash(git diff *)",
    "Bash(git log *)",
    "Bash(git add *)",
    "Bash(git commit *)",
)
DEFAULT_DENIED_TOOLS = (
    "Bash(git push *)",
    "Bash(gh *)",  # only the runner talks to GitHub, after Claude has finished
    "Bash(rm *)",
    "Bash(curl *)",
    "Bash(wget *)",
    "WebFetch",
)
# Modes that would let Claude act without any permission checks are never accepted.
FORBIDDEN_PERMISSION_MODES = frozenset({"bypassPermissions"})
EXECUTORS = frozenset({"claude", "codex", "agy"})
HOST_AGENT_POLICIES = frozenset({"auto", "ask", "never"})
ALLOWED_PERMISSION_MODES = frozenset({"acceptEdits", "dontAsk", "plan", "manual", "auto"})


@dataclass(frozen=True)
class ExecutorConfig:
    command: tuple[str, ...] = ()
    allow: tuple[str, ...] = ()


class ConfigError(Exception):
    pass


@dataclass(frozen=True)
class ProjectConfig:
    id: str
    path: Path
    base_branch: str | None = None
    extra_allowed_tools: tuple[str, ...] = ()
    # GitHub delivery (opt-in, local only): push the task branch, open a PR, read CI, mirror reviews.
    github: bool = False
    # After a human approves in ClaudeBridge, also merge the PR (the approved commit only).
    github_merge_on_approve: bool = False
    # By default Claude Code ignores the repository's own `.claude/settings*.json` (hooks, permission
    # rules) and `.mcp.json`, because a task repository is untrusted input. Set true for a repository
    # you control that relies on them.
    trust_project_config: bool = False


@dataclass(frozen=True)
class RunnerConfig:
    server_url: str
    agent_token: str = field(repr=False)  # never printed or logged
    agent_name: str
    approved_roots: tuple[Path, ...]
    worktrees_dir: Path
    state_dir: Path
    projects: dict[str, ProjectConfig]
    claude_command: tuple[str, ...] = ("claude",)
    executor: str = "claude"  # which coding tool this runner drives: claude | codex | agy
    executor_command: tuple[str, ...] = ()  # override the binary for codex/agy; empty = default
    executor_allow: tuple[str, ...] = ()  # agy only: permission rules, e.g. "command(git status*)"
    max_timeout_seconds: int = 3600
    max_turns: int = 40
    max_budget_usd: float | None = 5.0
    permission_mode: str = "acceptEdits"
    allowed_tools: tuple[str, ...] = DEFAULT_ALLOWED_TOOLS
    denied_tools: tuple[str, ...] = DEFAULT_DENIED_TOOLS
    poll_interval_seconds: float = 5.0  # the larger of this and the server's value is used
    request_timeout_seconds: float = 30.0
    max_retry_attempts: int = 5
    backoff_base_seconds: float = 1.0
    backoff_max_seconds: float = 60.0
    require_git: bool = True
    auto_commit: bool = True
    kill_grace_seconds: float = 5.0
    gh_command: tuple[str, ...] = ("gh",)  # the GitHub CLI; only the runner ever calls it
    # Multi-executor Host Runner options (optional; legacy single-agent mode works unchanged).
    host_token: str | None = field(default=None, repr=False)
    host_name: str | None = None
    allowed_executors: tuple[str, ...] | None = None
    executors: dict[str, ExecutorConfig] = field(default_factory=dict)
    max_hosted_agents: int = 10
    max_parallel_jobs: int = 1
    host_new_agents: str = "ask"
    # Extra environment variable names to hide from the coding CLI (on top of the built-in secrets).
    child_env_deny: tuple[str, ...] = ()

    def effective_allowed_executors(self) -> tuple[str, ...]:
        if self.allowed_executors is not None:
            return self.allowed_executors
        return (self.executor,)

    def command_for(self, kind: str) -> tuple[str, ...]:
        ec = self.executors.get(kind)
        if ec and ec.command:
            return ec.command
        if kind == "claude":
            return self.claude_command
        if kind == self.executor and self.executor_command:
            return self.executor_command
        return ()

    def allow_for(self, kind: str) -> tuple[str, ...]:
        ec = self.executors.get(kind)
        if ec and ec.allow:
            return ec.allow
        if kind == self.executor:
            return self.executor_allow
        return ()


def _resolve(p: str | os.PathLike) -> Path:
    return Path(p).expanduser().resolve()


def within(child: Path, root: Path) -> bool:
    return child == root or root in child.parents


def load_config(
    path: str | os.PathLike,
    env: dict[str, str] | None = None,
    *,
    keyring_backend=None,
) -> RunnerConfig:
    """Reads the TOML and resolves the host token (env > token_file > OS keyring).

    The OS keyring is consulted only for a real process (`env is None`) or when a backend is passed,
    so tests that hand in an explicit environment stay hermetic. The token is added to a *copy* of the
    environment passed to `build_config`; `os.environ` is never modified, so child CLIs never see it.
    """
    use_stores = env is None or keyring_backend is not None
    env = dict(os.environ) if env is None else dict(env)
    try:
        raw = tomllib.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise ConfigError(f"Config file not found: {path}") from None
    except tomllib.TOMLDecodeError as exc:
        raise ConfigError(f"Invalid TOML in {path}: {exc}") from None
    if use_stores and not env.get(TOKEN_ENV, "").strip():
        from . import secrets_store

        try:
            found = secrets_store.resolve_host_token(
                raw,
                env,
                token_env=HOST_TOKEN_ENV,
                backend=keyring_backend,
                base_dir=Path(path).resolve().parent,
            )
        except secrets_store.SecretsError as exc:
            raise ConfigError(
                f"Cannot read the host token: {exc}. Fix the keyring, set {HOST_TOKEN_ENV}, "
                "or point token_file at a private file."
            ) from None
        if found:
            env[HOST_TOKEN_ENV] = found
    return build_config(raw, env)


def _parse_allow_rules(raw_rules: object, label: str) -> tuple[str, ...]:
    rules = tuple(str(r).strip() for r in (raw_rules or ()))
    if any(r in ("*", "command(*)") or r.endswith("(*)") for r in rules):
        raise ConfigError(f"{label} must not contain a catch-all rule; list specific commands")
    return rules


def build_config(raw: dict, env: dict[str, str]) -> RunnerConfig:
    token = env.get(TOKEN_ENV, "").strip()
    host_token = env.get(HOST_TOKEN_ENV, "").strip() or None
    if not token and not host_token:
        raise ConfigError(
            f"Set {TOKEN_ENV} (or {HOST_TOKEN_ENV} for host mode) in the environment, or run "
            "`claude-bridge-runner setup` to store a host token in the OS keyring "
            "(tokens are never kept in runner.toml)"
        )
    required = ("server_url", "approved_roots", "worktrees_dir", "state_dir")
    for key in required:
        if key not in raw:
            raise ConfigError(f"Missing required setting: {key}")
    if "agent_name" not in raw and not host_token:
        raise ConfigError("Missing required setting: agent_name")
    agent_name = str(raw.get("agent_name") or raw.get("host_name") or "host-runner")

    server_url = str(raw["server_url"]).rstrip("/")
    host = server_url.split("://", 1)[-1].split("/", 1)[0].split(":")[0]
    local = host in ("localhost", "127.0.0.1", "::1")
    if not server_url.startswith("https://") and not (server_url.startswith("http://") and local):
        raise ConfigError("server_url must use https:// (plain http is only allowed for localhost)")

    mode = raw.get("permission_mode", "acceptEdits")
    if mode in FORBIDDEN_PERMISSION_MODES or mode not in ALLOWED_PERMISSION_MODES:
        raise ConfigError(f"permission_mode '{mode}' is not allowed")
    allowed = tuple(raw.get("allowed_tools", DEFAULT_ALLOWED_TOOLS))
    if any(t.strip() in ("Bash", "Bash(*)") for t in allowed):
        raise ConfigError(
            "Unrestricted Bash access is not allowed; list specific Bash(...) patterns"
        )

    roots = tuple(_resolve(r) for r in raw["approved_roots"])
    if not roots:
        raise ConfigError("approved_roots must not be empty")
    worktrees = _resolve(raw["worktrees_dir"])
    if not any(within(worktrees, r) for r in roots):
        raise ConfigError("worktrees_dir must be inside an approved root")

    projects: dict[str, ProjectConfig] = {}
    for p in raw.get("projects", []):
        try:
            pid = str(uuid.UUID(str(p["id"])))
        except (KeyError, ValueError):
            raise ConfigError(f"Invalid project id in config: {p.get('id')!r}") from None
        ppath = _resolve(p["path"])
        if not any(within(ppath, r) for r in roots):
            raise ConfigError(f"Project {pid} path {ppath} is outside approved_roots")
        projects[pid] = ProjectConfig(
            id=pid,
            path=ppath,
            base_branch=p.get("base_branch"),
            extra_allowed_tools=tuple(p.get("extra_allowed_tools", ())),
            github=bool(p.get("github", False)),
            github_merge_on_approve=bool(p.get("github_merge_on_approve", False)),
            trust_project_config=bool(p.get("trust_project_config", False)),
        )

    cmd = raw.get("claude_command", ["claude"])
    if isinstance(cmd, str):
        cmd = [cmd]
    executor = str(raw.get("executor", "claude"))
    if executor not in EXECUTORS:
        raise ConfigError(
            f"executor '{executor}' is not supported (use one of {sorted(EXECUTORS)})"
        )
    allow_rules = _parse_allow_rules(raw.get("executor_allow", ()), "executor_allow")
    exec_cmd = raw.get("executor_command", [])
    if isinstance(exec_cmd, str):
        exec_cmd = [exec_cmd]

    allowed_executors_raw = raw.get("allowed_executors")
    allowed_executors: tuple[str, ...] | None = None
    if allowed_executors_raw is not None:
        parsed_ae: list[str] = []
        for item in allowed_executors_raw:
            kind = str(item).strip()
            if kind not in EXECUTORS:
                raise ConfigError(
                    f"allowed_executors entry '{kind}' is not supported (use {sorted(EXECUTORS)})"
                )
            if kind not in parsed_ae:
                parsed_ae.append(kind)
        if not parsed_ae:
            raise ConfigError("allowed_executors must not be empty when set")
        allowed_executors = tuple(parsed_ae)

    executors: dict[str, ExecutorConfig] = {}
    raw_executors = raw.get("executors") or {}
    if not isinstance(raw_executors, dict):
        raise ConfigError("executors must be a table of [executors.<kind>]")
    for kind, cfg_table in raw_executors.items():
        if kind not in EXECUTORS:
            raise ConfigError(
                f"executor section '[executors.{kind}]' is not supported (use {sorted(EXECUTORS)})"
            )
        if not isinstance(cfg_table, dict):
            raise ConfigError(f"[executors.{kind}] must be a table")
        k_cmd = cfg_table.get("command", [])
        if isinstance(k_cmd, str):
            k_cmd = [k_cmd]
        k_allow = _parse_allow_rules(cfg_table.get("allow", ()), f"executors.{kind}.allow")
        executors[kind] = ExecutorConfig(command=tuple(str(x) for x in k_cmd), allow=k_allow)

    max_hosted_agents = int(raw.get("max_hosted_agents", 10))
    if max_hosted_agents < 1:
        raise ConfigError("max_hosted_agents must be at least 1")
    max_parallel_jobs = int(raw.get("max_parallel_jobs", 1))
    if max_parallel_jobs < 1:
        raise ConfigError("max_parallel_jobs must be at least 1")
    host_new_agents = str(raw.get("host_new_agents", "ask")).strip().lower()
    if host_new_agents not in HOST_AGENT_POLICIES:
        raise ConfigError(
            f"host_new_agents '{host_new_agents}' must be one of {sorted(HOST_AGENT_POLICIES)}"
        )

    gh_cmd = raw.get("gh_command", ["gh"])
    if isinstance(gh_cmd, str):
        gh_cmd = [gh_cmd]
    budget = raw.get("max_budget_usd", 5.0)
    return RunnerConfig(
        server_url=server_url,
        agent_token=token,
        agent_name=agent_name,
        approved_roots=roots,
        worktrees_dir=worktrees,
        state_dir=_resolve(raw["state_dir"]),
        projects=projects,
        claude_command=tuple(cmd),
        executor=executor,
        executor_command=tuple(exec_cmd),
        executor_allow=allow_rules,
        max_timeout_seconds=int(raw.get("max_timeout_seconds", 3600)),
        max_turns=int(raw.get("max_turns", 40)),
        max_budget_usd=float(budget) if budget is not None else None,
        permission_mode=mode,
        allowed_tools=allowed,
        denied_tools=tuple(
            dict.fromkeys(
                (*raw.get("denied_tools", DEFAULT_DENIED_TOOLS), *raw.get("extra_denied_tools", ()))
            )
        ),
        poll_interval_seconds=float(raw.get("poll_interval_seconds", 5.0)),
        request_timeout_seconds=float(raw.get("request_timeout_seconds", 30.0)),
        max_retry_attempts=int(raw.get("max_retry_attempts", 5)),
        backoff_base_seconds=float(raw.get("backoff_base_seconds", 1.0)),
        backoff_max_seconds=float(raw.get("backoff_max_seconds", 60.0)),
        require_git=bool(raw.get("require_git", True)),
        auto_commit=bool(raw.get("auto_commit", True)),
        child_env_deny=tuple(str(n) for n in raw.get("child_env_deny", ())),
        kill_grace_seconds=float(raw.get("kill_grace_seconds", 5.0)),
        gh_command=tuple(gh_cmd),
        host_token=host_token,
        host_name=str(raw["host_name"]) if raw.get("host_name") else None,
        allowed_executors=allowed_executors,
        executors=executors,
        max_hosted_agents=max_hosted_agents,
        max_parallel_jobs=max_parallel_jobs,
        host_new_agents=host_new_agents,
    )
