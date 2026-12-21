import os
import sys

import pytest

from claude_bridge_runner import secrets_store
from claude_bridge_runner.claude_executor import child_env
from claude_bridge_runner.config import HOST_TOKEN_ENV, TOKEN_ENV, ConfigError, load_config
from tests.fake_keyring import FakeKeyring

SERVER = "https://bridge.example.com"
HOST = "my-laptop"
TOKEN = "cbht_unit_test_token_abc123"


def write_cfg(tmp_path, extra="", host=True):
    lines = [
        f'server_url = "{SERVER}"',
        f'approved_roots = ["{tmp_path.as_posix()}"]',
        f'worktrees_dir = "{(tmp_path / "wt").as_posix()}"',
        f'state_dir = "{(tmp_path / "st").as_posix()}"',
    ]
    lines.append(f'host_name = "{HOST}"' if host else 'agent_name = "a"')
    p = tmp_path / "runner.toml"
    p.write_text("\n".join(lines) + "\n" + extra, encoding="utf-8")
    return p


def kr_with_token():
    kr = FakeKeyring()
    secrets_store.set_token(SERVER, HOST, TOKEN, kr)
    return kr


def test_keyring_roundtrip_uses_origin_scoped_account():
    kr = FakeKeyring()
    secrets_store.set_token(SERVER + "/", HOST, TOKEN, kr)
    assert secrets_store.get_token(SERVER, HOST, kr) == TOKEN
    assert list(kr.store) == [("claudebridge-runner", f"{SERVER}|{HOST}")]
    assert secrets_store.get_token("https://other.example.com", HOST, kr) is None
    assert secrets_store.delete_token(SERVER, HOST, kr) is True
    assert secrets_store.delete_token(SERVER, HOST, kr) is False


def test_load_config_uses_the_keyring_when_the_environment_has_no_token(tmp_path):
    cfg = load_config(write_cfg(tmp_path), env={}, keyring_backend=kr_with_token())
    assert cfg.host_token == TOKEN
    assert TOKEN not in repr(cfg)


def test_environment_token_beats_the_keyring(tmp_path):
    cfg = load_config(
        write_cfg(tmp_path), env={HOST_TOKEN_ENV: "cbht_env"}, keyring_backend=kr_with_token()
    )
    assert cfg.host_token == "cbht_env"


def test_a_keyring_token_never_reaches_os_environ_or_child_env(tmp_path, monkeypatch):
    monkeypatch.delenv(HOST_TOKEN_ENV, raising=False)
    monkeypatch.delenv(TOKEN_ENV, raising=False)
    cfg = load_config(write_cfg(tmp_path), env={}, keyring_backend=kr_with_token())
    assert cfg.host_token == TOKEN
    assert HOST_TOKEN_ENV not in os.environ
    assert TOKEN not in "".join(f"{k}={v}" for k, v in child_env(cfg).items())


def test_unusable_keyring_fails_closed_with_a_clear_message(tmp_path):
    bad = FakeKeyring(fail=RuntimeError("no backend"))
    with pytest.raises(ConfigError, match="not usable.*token_file"):
        load_config(write_cfg(tmp_path), env={}, keyring_backend=bad)


def test_missing_entry_gives_the_setup_hint(tmp_path):
    with pytest.raises(ConfigError, match="claude-bridge-runner setup"):
        load_config(write_cfg(tmp_path), env={}, keyring_backend=FakeKeyring())


def test_legacy_single_agent_config_never_looks_in_the_keyring(tmp_path):
    kr = kr_with_token()
    with pytest.raises(ConfigError):
        load_config(write_cfg(tmp_path, host=False), env={}, keyring_backend=kr)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permission bits")
def test_token_file_must_be_private_and_outside_git(tmp_path):
    f = tmp_path / "secret" / "host.token"
    secrets_store.write_token_file(f, TOKEN)
    assert oct(f.stat().st_mode & 0o777) == "0o600"
    cfg = load_config(
        write_cfg(tmp_path, f'token_file = "{f.as_posix()}"\n'),
        env={},
        keyring_backend=FakeKeyring(),
    )
    assert cfg.host_token == TOKEN
    f.chmod(0o644)
    with pytest.raises(ConfigError, match="group or others"):
        load_config(
            write_cfg(tmp_path, f'token_file = "{f.as_posix()}"\n'),
            env={},
            keyring_backend=FakeKeyring(),
        )
    f.chmod(0o600)
    (tmp_path / "secret" / ".git").mkdir()
    with pytest.raises(ConfigError, match="git work tree"):
        load_config(
            write_cfg(tmp_path, f'token_file = "{f.as_posix()}"\n'),
            env={},
            keyring_backend=FakeKeyring(),
        )


def test_windows_token_file_acl_check(tmp_path):
    f = tmp_path / "host.token"
    f.write_text(TOKEN, encoding="utf-8")

    def acl(*principals):
        class Out:
            stdout = (
                f"{f} "
                + "\n   ".join(f"{p}:(F)" for p in principals)
                + "\n\nSuccessfully processed 1 files"
            )

        return lambda *a, **k: Out()

    ok = acl("DESKTOP\\lumaa", "NT AUTHORITY\\SYSTEM", "BUILTIN\\Administrators")
    assert secrets_store.read_token_file(f, platform="win32", user="lumaa", run=ok) == TOKEN
    leaky = acl("DESKTOP\\lumaa", "BUILTIN\\Users")
    with pytest.raises(secrets_store.SecretsError, match="BUILTIN.Users"):
        secrets_store.read_token_file(f, platform="win32", user="lumaa", run=leaky)


def test_extra_denied_tools_are_additive_and_deduplicated(tmp_path):
    cfg = load_config(
        write_cfg(tmp_path, 'extra_denied_tools = ["Bash(cmdkey *)", "Bash(gh *)"]\n'),
        env={HOST_TOKEN_ENV: TOKEN},
    )
    assert "Bash(cmdkey *)" in cfg.denied_tools
    assert "Bash(git push *)" in cfg.denied_tools  # the built-in defaults still apply
    assert cfg.denied_tools.count("Bash(gh *)") == 1
