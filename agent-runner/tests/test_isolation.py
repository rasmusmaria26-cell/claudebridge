"""Untrusted-repository isolation: argv flags, scrubbed environment, git hook neutralisation."""

import dataclasses
import subprocess
import threading

import pytest

from claude_bridge_runner import claude_executor
from claude_bridge_runner.claude_executor import (
    ClaudeExecutor,
    ExecRequest,
    build_argv,
    child_env,
    claude_supports_isolation,
)
from claude_bridge_runner.config import HOST_TOKEN_ENV, TOKEN_ENV, ProjectConfig
from claude_bridge_runner.permission_manager import PLATFORM_RULES, build_policy
from tests.conftest import PROJECT_ID, read_log


@pytest.fixture
def make_req(config, repo):
    def build(**over) -> ExecRequest:
        base = dict(
            prompt="p",
            system_append=PLATFORM_RULES,
            cwd=repo,
            timeout_seconds=30,
            max_turns=20,
            max_budget_usd=1.0,
            policy=build_policy(config, config.projects[PROJECT_ID]),
        )
        base.update(over)
        return ExecRequest(**base)

    return build


def test_claude_ignores_repository_settings_and_mcp_by_default(config, make_req):
    argv = build_argv(config, make_req())
    assert argv[argv.index("--setting-sources") + 1] == "user"
    assert "--strict-mcp-config" in argv
    assert "--bare" not in argv  # would break OAuth logins
    assert "--dangerously-skip-permissions" not in argv


def test_trusted_project_keeps_its_own_config(config, make_req):
    argv = build_argv(config, make_req(trust_project_config=True))
    assert "--setting-sources" not in argv and "--strict-mcp-config" not in argv


def test_isolation_flags_are_omitted_when_the_cli_lacks_them(config, make_req):
    argv = build_argv(config, make_req(), isolate=False)
    assert "--setting-sources" not in argv


def test_project_config_parses_trust_flag_default_false():
    assert ProjectConfig(id="x", path=None).trust_project_config is False  # type: ignore[arg-type]


def test_child_env_hides_every_secret_and_keeps_windows_variables(monkeypatch, config):
    for name, value in {
        TOKEN_ENV: "a",
        HOST_TOKEN_ENV: "b",
        "CLAUDEBRIDGE_ANYTHING": "c",
        "claudebridge_lower": "c2",
        "GH_TOKEN": "d",
        "GITHUB_TOKEN": "e",
        "MY_CUSTOM_SECRET": "f",
        "USERPROFILE": r"C:\Users\me",
        "APPDATA": r"C:\Users\me\AppData\Roaming",
        "SystemRoot": r"C:\Windows",
        "COMSPEC": r"C:\Windows\system32\cmd.exe",
        "PATHEXT": ".COM;.EXE;.CMD",
    }.items():
        monkeypatch.setenv(name, value)
    cfg = dataclasses.replace(config, child_env_deny=("my_custom_secret",))
    env = child_env(cfg)
    upper = {k.upper() for k in env}
    for gone in (TOKEN_ENV, HOST_TOKEN_ENV, "GH_TOKEN", "GITHUB_TOKEN", "MY_CUSTOM_SECRET"):
        assert gone.upper() not in upper
    assert not any(k.startswith("CLAUDEBRIDGE_") for k in upper)
    for kept in ("USERPROFILE", "APPDATA", "SYSTEMROOT", "COMSPEC", "PATHEXT"):
        assert kept in upper  # Windows CLIs need these; a whitelist would break them


def test_child_env_points_git_hooks_at_an_empty_real_directory(config, monkeypatch):
    monkeypatch.delenv("GIT_CONFIG_COUNT", raising=False)
    env = child_env(config)
    assert env["GIT_CONFIG_COUNT"] == "2"
    assert env["GIT_CONFIG_KEY_0"] == "core.hooksPath"
    hooks = env["GIT_CONFIG_VALUE_0"]
    assert hooks.endswith("no-hooks") and config.state_dir.joinpath("no-hooks").is_dir()
    assert list(config.state_dir.joinpath("no-hooks").iterdir()) == []
    assert (env["GIT_CONFIG_KEY_1"], env["GIT_CONFIG_VALUE_1"]) == ("core.fsmonitor", "false")


def test_child_env_appends_to_existing_git_config_env(config, monkeypatch):
    monkeypatch.setenv("GIT_CONFIG_COUNT", "1")
    monkeypatch.setenv("GIT_CONFIG_KEY_0", "user.name")
    monkeypatch.setenv("GIT_CONFIG_VALUE_0", "Bot")
    env = child_env(config)
    assert env["GIT_CONFIG_COUNT"] == "3" and env["GIT_CONFIG_KEY_0"] == "user.name"
    assert env["GIT_CONFIG_KEY_1"] == "core.hooksPath"


def test_git_hooks_in_the_repository_do_not_run_under_the_child_env(config, repo):
    hook = repo / ".git" / "hooks" / "pre-commit"
    marker = repo / "hook-ran"
    hook.write_text(f"#!/bin/sh\ntouch '{marker.as_posix()}'\n", encoding="utf-8")
    hook.chmod(0o755)
    (repo / "f.txt").write_text("x", encoding="utf-8")
    env = child_env(config)
    subprocess.run(
        ["git", "-C", str(repo), "add", "f.txt"], env=env, check=True, capture_output=True
    )
    subprocess.run(
        ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "x"],
        env=env,
        check=True,
        capture_output=True,
    )
    assert not marker.exists()


def test_executor_passes_flags_and_scrubbed_env_to_the_process(
    config, make_req, monkeypatch, fake_log
):
    monkeypatch.setenv("GH_TOKEN", "ghp_secret")
    monkeypatch.setenv("CLAUDEBRIDGE_HOST_TOKEN", "cbht_secret")
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "ok")
    ClaudeExecutor(config).run(make_req(), threading.Event())
    (call,) = read_log(fake_log)
    assert "--setting-sources" in call["argv"] and "--strict-mcp-config" in call["argv"]
    assert "GH_TOKEN" not in call["env"] and "CLAUDEBRIDGE_HOST_TOKEN" not in call["env"]
    assert call["env"]["GIT_CONFIG_KEY_0"] == "core.hooksPath"


def test_executor_skips_flags_and_warns_when_cli_lacks_support(
    config, make_req, monkeypatch, fake_log, caplog
):
    monkeypatch.setattr(claude_executor, "claude_supports_isolation", lambda command: False)
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "ok")
    with caplog.at_level("WARNING"):
        ClaudeExecutor(config).run(make_req(), threading.Event())
    (call,) = read_log(fake_log)
    assert "--setting-sources" not in call["argv"]
    assert "NOT isolated" in caplog.text


def test_capability_probe_reads_help_output(monkeypatch):
    claude_executor._isolation_cache.clear()

    seen = {}

    def fake_run(argv, **kw):
        seen["cwd"] = kw.get("cwd")
        return subprocess.CompletedProcess(
            argv, 0, stdout="--setting-sources <s>\n--strict-mcp-config", stderr=""
        )

    monkeypatch.setattr(claude_executor.subprocess, "run", fake_run)
    assert claude_supports_isolation(("claude-x",)) is True
    # Never inside a repository: the probe runs in an empty scratch directory.
    assert seen["cwd"] and "cb-probe-" in str(seen["cwd"])
    claude_executor._isolation_cache.clear()
    monkeypatch.setattr(
        claude_executor.subprocess,
        "run",
        lambda argv, **kw: subprocess.CompletedProcess(argv, 0, stdout="--print", stderr=""),
    )
    assert claude_supports_isolation(("claude-y",)) is False
    claude_executor._isolation_cache.clear()
