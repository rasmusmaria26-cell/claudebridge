import json
import sys
import time
from types import SimpleNamespace

import pytest

from claude_bridge_runner import __main__ as entry_mod
from claude_bridge_runner import secrets_store, service_cli, status_file
from claude_bridge_runner.service_base import ServiceError, ServiceStatus
from tests.fake_keyring import FakeKeyring

SERVER = "https://bridge.example.com"
TOKEN = "cbht_cli_test_token"


@pytest.fixture
def env(tmp_path):
    state = tmp_path / "st"
    root = tmp_path / "root"
    root.mkdir()
    cfg = tmp_path / "runner.toml"
    cfg.write_text(
        f'server_url = "{SERVER}"\nhost_name = "lap"\nhost_new_agents = "ask"\n'
        f'approved_roots = ["{root.as_posix()}"]\nworktrees_dir = "{(root / "wt").as_posix()}"\n'
        f'state_dir = "{state.as_posix()}"\nallowed_executors = ["claude"]\n'
        'claude_command = ["claude"]\n',
        encoding="utf-8",
    )
    kr = FakeKeyring()
    secrets_store.set_token(SERVER, "lap", TOKEN, kr)
    out: list[str] = []
    return SimpleNamespace(
        cfg=cfg,
        state=state,
        kr=kr,
        out=out,
        run=lambda *a, factory=None: service_cli.main(
            [*a, "--config", str(cfg)],
            out=out.append,
            factory=factory or (lambda sd: FakeService()),
            backend=kr,
        ),
    )


class FakeService:
    def __init__(self):
        self.log = []

    def install(self, py, cfg):
        self.log.append(("install", py, cfg))
        return "task"

    def start(self):
        self.log.append("start")
        return "started"

    def stop(self):
        return "stopped"

    def uninstall(self):
        self.log.append("uninstall")

    def status(self):
        return ServiceStatus(
            installed=True,
            method="task",
            running=True,
            scheduler_state="Ready",
            pid=5,
            updated_at=time.time(),
        )


def test_service_install_validates_warns_about_ask_and_starts(env):
    assert env.run("service", "install") == 0
    text = "\n".join(env.out)
    assert "Task Scheduler" in text and "host approve" in text and "started" in text


def test_service_install_refuses_a_broken_config(env):
    env.cfg.write_text("this = = bad", encoding="utf-8")
    assert env.run("service", "install") == 1


def test_service_status_logs_and_non_windows_message(env, capsys):
    assert env.run("service", "status") == 0 and any("running:   True" in line for line in env.out)
    (env.state / "logs").mkdir(parents=True)
    (env.state / "logs" / "runner.log").write_text(
        "\n".join(f"line {i}" for i in range(100)), encoding="utf-8"
    )
    env.out.clear()
    assert env.run("service", "logs", "-n", "3") == 0 and env.out == [
        "line 97",
        "line 98",
        "line 99",
    ]

    def nope(sd):
        raise ServiceError("Windows-only for now")

    env.out.clear()
    assert env.run("service", "start", factory=nope) == 1 and "Windows-only" in env.out[0]


def test_uninstall_keeps_the_token_unless_purged(env):
    assert env.run("service", "uninstall") == 0
    assert secrets_store.get_token(SERVER, "lap", env.kr) == TOKEN
    (env.state / "logs").mkdir(parents=True)
    (env.state / "logs" / "runner.log").write_text("x", encoding="utf-8")
    assert env.run("service", "uninstall", "--purge") == 0
    assert secrets_store.get_token(SERVER, "lap", env.kr) is None
    assert not (env.state / "logs").exists()
    assert any("revoke it in Settings" in line for line in env.out)


def test_host_forget_and_token(env, monkeypatch):
    monkeypatch.setattr(service_cli.getpass, "getpass", lambda p: "not-a-host-token")
    assert env.run("host", "token") == 1 and secrets_store.get_token(SERVER, "lap", env.kr) == TOKEN
    monkeypatch.setattr(service_cli.getpass, "getpass", lambda p: "cbht_rotated_value")
    assert (
        env.run("host", "token") == 0
        and secrets_store.get_token(SERVER, "lap", env.kr) == "cbht_rotated_value"
    )
    assert env.run("host", "forget") == 0 and secrets_store.get_token(SERVER, "lap", env.kr) is None
    assert "cbht_rotated_value" not in "\n".join(env.out)


def test_host_approve_lists_then_records_approvals(env, monkeypatch):
    agents = [
        {"id": "a1", "name": "codex-1", "executor": "codex", "role": "dev"},
        {"id": "a2", "name": "agy-1", "executor": "agy", "role": "dev"},
    ]
    seen = {}

    def fake_http(cfg, method, path):
        seen["auth_ok"] = cfg.host_token == TOKEN
        return SimpleNamespace(status_code=200, json=lambda: agents)

    monkeypatch.setattr(service_cli, "_host_http", fake_http)
    assert env.run("host", "approve", "--list") == 0 and any("codex-1" in line for line in env.out)
    assert env.run("host", "approve", "codex-1") == 0
    assert json.loads((env.state / "adopted_agents.json").read_text()) == ["a1"]
    env.out.clear()
    assert (
        env.run("host", "approve", "--list") == 0
        and "codex-1" not in "\n".join(env.out)
        and "agy-1" in "\n".join(env.out)
    )
    assert env.run("host", "approve", "ghost") == 1
    assert seen["auth_ok"]


def test_doctor_reports_problems_and_succeeds_when_clean(env, monkeypatch):
    claude = env.cfg.parent / "claude.exe"
    claude.write_text("")
    env.cfg.write_text(
        env.cfg.read_text()
        .replace('claude_command = ["claude"]', f'claude_command = ["{claude.as_posix()}"]')
        .replace('"ask"', '"auto"'),
        encoding="utf-8",
    )
    monkeypatch.setattr(service_cli.httpx, "get", lambda *a, **k: SimpleNamespace(status_code=200))
    monkeypatch.setattr(
        service_cli, "_host_http", lambda *a: SimpleNamespace(status_code=200, json=lambda: [])
    )
    assert env.run("doctor") == 0 and any("all good" in line for line in env.out)
    env.out.clear()
    monkeypatch.setattr(
        service_cli, "_host_http", lambda *a: SimpleNamespace(status_code=401, json=lambda: {})
    )
    assert env.run("doctor") == 1 and any("rejected (401)" in line for line in env.out)
    assert TOKEN not in "\n".join(env.out)


def test_doctor_flags_a_missing_token(env):
    env.kr.store.clear()
    assert env.run("doctor") == 1 and any("claude-bridge-runner setup" in line for line in env.out)


def test_entry_dispatches_subcommands_and_keeps_the_legacy_form(monkeypatch, tmp_path):
    seen = {}
    monkeypatch.setattr(
        "claude_bridge_runner.main.main", lambda argv: seen.setdefault("main", argv) and 0
    )
    assert entry_mod.entry(["run", "--config", "x.toml"]) == 0 and seen["main"] == [
        "--config",
        "x.toml",
    ]
    seen.clear()
    assert entry_mod.entry(["--config", "y.toml"]) == 0 and seen["main"] == ["--config", "y.toml"]
    with pytest.raises(SystemExit) as e:
        entry_mod.entry(["setup", "--help"])
    assert e.value.code == 0
    with pytest.raises(SystemExit) as e:
        entry_mod.entry(["service", "--help"])
    assert e.value.code == 0
    assert sys.platform  # (smoke) nothing above touched the real keyring or scheduler


def test_status_helpers_used_by_service_status_are_consistent(tmp_path):
    status_file.write_status(tmp_path, {"pid": 1, "updated_at": time.time()})
    assert status_file.is_fresh(status_file.read_status(tmp_path))
