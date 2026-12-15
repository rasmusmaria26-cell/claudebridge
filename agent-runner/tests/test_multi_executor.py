import json
import subprocess

import pytest

from claude_bridge_runner.claude_executor import ClaudeExecutor, child_env
from claude_bridge_runner.cli_executor import CliExecutor, make_executor
from claude_bridge_runner.config import HOST_TOKEN_ENV, TOKEN_ENV, ConfigError, build_config
from claude_bridge_runner.executor_probe import probe_installed_executors


def _base_raw(tmp_path, **extra):
    repo = tmp_path / "repo"
    wt = tmp_path / "wt"
    repo.mkdir(exist_ok=True)
    wt.mkdir(exist_ok=True)
    raw = {
        "server_url": "http://127.0.0.1:8010",
        "agent_name": "host-1",
        "approved_roots": [str(tmp_path)],
        "worktrees_dir": str(wt),
        "state_dir": str(tmp_path / "state"),
        "projects": [{"id": "11111111-1111-4111-8111-111111111111", "path": str(repo)}],
    }
    raw.update(extra)
    return raw


def test_build_config_supports_host_token_and_per_executor_tables(tmp_path):
    cfg = build_config(
        _base_raw(
            tmp_path,
            allowed_executors=["claude", "codex"],
            max_parallel_jobs=2,
            max_hosted_agents=6,
            host_new_agents="auto",
            executors={
                "codex": {"command": ["custom-codex"], "allow": ["git status"]},
                "agy": {"command": ["custom-agy"], "allow": ["command(git diff*)"]},
            },
        ),
        {HOST_TOKEN_ENV: "cbht_secret_123"},
    )
    assert cfg.host_token == "cbht_secret_123"
    assert cfg.agent_token == ""
    assert cfg.effective_allowed_executors() == ("claude", "codex")
    assert cfg.command_for("codex") == ("custom-codex",)
    assert cfg.allow_for("agy") == ("command(git diff*)",)
    assert cfg.max_parallel_jobs == 2
    assert cfg.max_hosted_agents == 6
    assert cfg.host_new_agents == "auto"


def test_build_config_rejects_catchall_in_per_executor_allow_and_bad_policy(tmp_path):
    with pytest.raises(ConfigError):
        build_config(
            _base_raw(tmp_path, executors={"agy": {"allow": ["command(*)"]}}),
            {TOKEN_ENV: "cbat_x"},
        )
    with pytest.raises(ConfigError):
        build_config(
            _base_raw(tmp_path, host_new_agents="always"),
            {HOST_TOKEN_ENV: "cbht_x"},
        )
    with pytest.raises(ConfigError):
        build_config(_base_raw(tmp_path), {})


def test_make_executor_accepts_explicit_kind(tmp_path):
    cfg = build_config(
        _base_raw(tmp_path, executor="claude", allowed_executors=["claude", "codex", "agy"]),
        {TOKEN_ENV: "cbat_x"},
    )
    assert isinstance(make_executor(cfg, None), ClaudeExecutor)
    assert isinstance(make_executor(cfg, None, kind="codex"), CliExecutor)
    assert isinstance(make_executor(cfg, None, kind="agy"), CliExecutor)


def test_child_env_scrubs_agent_and_host_tokens(monkeypatch):
    monkeypatch.setenv(TOKEN_ENV, "cbat_secret")
    monkeypatch.setenv(HOST_TOKEN_ENV, "cbht_secret")
    env = child_env()
    assert TOKEN_ENV not in env
    assert HOST_TOKEN_ENV not in env


def test_probe_installed_executors_intersects_orca_and_which_with_allowlist(tmp_path, monkeypatch):
    cfg = build_config(
        _base_raw(tmp_path, allowed_executors=["claude", "agy"]),
        {HOST_TOKEN_ENV: "cbht_x"},
    )
    monkeypatch.setattr(
        "claude_bridge_runner.executor_probe.shutil.which",
        lambda name: f"/bin/{name}" if name in ("orca", "claude") else None,
    )

    def fake_run(argv, **_kw):
        if "agent" in argv:
            # ORCA reports codex + agy installed, but codex is NOT in allowed_executors!
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(["codex", "agy"]), stderr="")
        return subprocess.CompletedProcess(argv, 0, stdout="2.1.0", stderr="")

    found = probe_installed_executors(cfg, run=fake_run, use_orca=True)
    assert found == ("claude", "agy")
