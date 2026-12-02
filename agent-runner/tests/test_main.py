import pytest

from claude_bridge_runner.config import TOKEN_ENV, ConfigError
from claude_bridge_runner.main import SingleInstance, main


def test_main_reports_config_errors_with_exit_code_2(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv(TOKEN_ENV, raising=False)
    assert main(["--config", str(tmp_path / "missing.toml")]) == 2
    assert "Config file not found" in capsys.readouterr().err

    cfg = tmp_path / "runner.toml"
    cfg.write_text(
        'server_url = "https://x.example"\nagent_name = "a"\n'
        f'approved_roots = ["{tmp_path.as_posix()}"]\n'
        f'worktrees_dir = "{(tmp_path / "wt").as_posix()}"\n'
        f'state_dir = "{(tmp_path / "st").as_posix()}"\n',
        encoding="utf-8",
    )
    assert main(["--config", str(cfg)]) == 2
    assert TOKEN_ENV in capsys.readouterr().err


def test_main_rejects_invalid_toml(tmp_path, capsys):
    bad = tmp_path / "bad.toml"
    bad.write_text("this is = = not toml", encoding="utf-8")
    assert main(["--config", str(bad)]) == 2
    assert "Invalid TOML" in capsys.readouterr().err


def test_a_second_runner_cannot_share_a_state_dir(tmp_path):
    first = SingleInstance(tmp_path / "state")
    with pytest.raises(ConfigError, match="Another runner"):
        SingleInstance(tmp_path / "state")
    first._fh.close()  # releasing (or crashing) frees the lock
    SingleInstance(tmp_path / "state")._fh.close()
