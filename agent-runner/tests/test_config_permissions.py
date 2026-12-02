import pytest

from claude_bridge_runner.config import TOKEN_ENV, ConfigError, build_config
from claude_bridge_runner.permission_manager import (
    build_policy,
    cli_permission_args,
    summarize_denials,
)
from tests.conftest import PROJECT_ID, TOKEN, make_config


def base_raw(root):
    return {
        "server_url": "https://bridge.example.com/",
        "agent_name": "beta",
        "approved_roots": [str(root)],
        "worktrees_dir": str(root / "wt"),
        "state_dir": str(root / "state"),
        "projects": [{"id": PROJECT_ID, "path": str(root / "repo")}],
    }


def test_valid_config_loads_and_hides_token(root):
    cfg = build_config(base_raw(root), {TOKEN_ENV: TOKEN})
    assert cfg.server_url == "https://bridge.example.com"
    assert TOKEN not in repr(cfg)
    assert cfg.permission_mode == "acceptEdits"
    assert PROJECT_ID in cfg.projects


def test_token_must_come_from_environment(root):
    with pytest.raises(ConfigError, match=TOKEN_ENV):
        build_config(base_raw(root), {})
    raw = base_raw(root) | {"agent_token": "cbat_in_file"}
    with pytest.raises(ConfigError):
        build_config(raw, {})


@pytest.mark.parametrize("url", ["http://bridge.example.com", "ftp://x", "bridge.example.com"])
def test_plain_http_to_remote_hosts_is_refused(root, url):
    with pytest.raises(ConfigError, match="https"):
        build_config(base_raw(root) | {"server_url": url}, {TOKEN_ENV: TOKEN})


def test_http_is_allowed_for_localhost_only(root):
    cfg = build_config(base_raw(root) | {"server_url": "http://127.0.0.1:8010"}, {TOKEN_ENV: TOKEN})
    assert cfg.server_url.startswith("http://127.0.0.1")


def test_bypass_permissions_and_unrestricted_bash_are_refused(root):
    with pytest.raises(ConfigError, match="not allowed"):
        build_config(base_raw(root) | {"permission_mode": "bypassPermissions"}, {TOKEN_ENV: TOKEN})
    with pytest.raises(ConfigError, match="Bash"):
        build_config(base_raw(root) | {"allowed_tools": ["Read", "Bash"]}, {TOKEN_ENV: TOKEN})


def test_paths_outside_approved_roots_are_refused(root, tmp_path):
    raw = base_raw(root)
    raw["projects"] = [{"id": PROJECT_ID, "path": str(tmp_path / "elsewhere")}]
    with pytest.raises(ConfigError, match="outside approved_roots"):
        build_config(raw, {TOKEN_ENV: TOKEN})
    with pytest.raises(ConfigError, match="worktrees_dir"):
        build_config(base_raw(root) | {"worktrees_dir": str(tmp_path / "wt")}, {TOKEN_ENV: TOKEN})
    # ".." tricks resolve before the check
    raw = base_raw(root)
    raw["projects"] = [{"id": PROJECT_ID, "path": str(root / ".." / "escape")}]
    with pytest.raises(ConfigError, match="outside approved_roots"):
        build_config(raw, {TOKEN_ENV: TOKEN})


def test_invalid_project_id_is_refused(root):
    raw = base_raw(root)
    raw["projects"] = [{"id": "not-a-uuid", "path": str(root / "repo")}]
    with pytest.raises(ConfigError, match="project id"):
        build_config(raw, {TOKEN_ENV: TOKEN})


def test_policy_args_use_allowlist_and_never_bypass(root):
    cfg = make_config(root)
    args = cli_permission_args(build_policy(cfg, cfg.projects[PROJECT_ID]))
    assert "--dangerously-skip-permissions" not in args
    assert "bypassPermissions" not in args
    assert (
        args[args.index("--permission-prompts") + 1] == "none"
    )  # prompts are denied, not answered
    allowed = args[args.index("--allowedTools") + 1].split(",")
    assert "Bash(git push *)" not in allowed and "Bash" not in allowed
    assert "Bash(git push *)" in args[args.index("--disallowedTools") + 1]


def test_denylist_wins_over_allowlist_and_project_extras_apply(root):
    cfg = make_config(
        root,
        allowed_tools=["Read", "Bash(curl *)"],
        denied_tools=["Bash(curl *)"],
        projects=[
            {
                "id": PROJECT_ID,
                "path": str(root / "repo"),
                "extra_allowed_tools": ["Bash(pytest *)"],
            }
        ],
    )
    policy = build_policy(cfg, cfg.projects[PROJECT_ID])
    assert "Bash(curl *)" not in policy.allowed_tools
    assert "Bash(pytest *)" in policy.allowed_tools


def test_summarize_denials_truncates_and_tolerates_junk():
    out = summarize_denials([{"tool_name": "Bash", "tool_input": "x" * 1000}, "junk", None])
    assert out == [{"tool": "Bash", "input": "x" * 300}]
    assert summarize_denials(None) == []
