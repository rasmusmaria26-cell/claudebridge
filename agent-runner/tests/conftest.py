import json
import subprocess
import sys
import uuid
from pathlib import Path

import pytest

from claude_bridge_runner.config import TOKEN_ENV, RunnerConfig, build_config

FAKE_CLAUDE = Path(__file__).parent / "fake_claude.py"
TOKEN = "cbat_test_token_value_123"
PROJECT_ID = str(uuid.UUID(int=1))


def run_git(cwd: Path, *args: str) -> str:
    out = subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return out.stdout.strip()


def init_repo(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    run_git(path, "init", "-b", "main")
    (path / "README.md").write_text("# demo\n", encoding="utf-8")
    run_git(path, "add", "-A")
    run_git(path, "commit", "-m", "init")
    return path


def make_config(root: Path, **overrides) -> RunnerConfig:
    raw = {
        "server_url": "http://127.0.0.1:9",
        "agent_name": "beta",
        "claude_command": [sys.executable, str(FAKE_CLAUDE)],
        "approved_roots": [str(root)],
        "worktrees_dir": str(root / "worktrees"),
        "state_dir": str(root / "state"),
        "backoff_base_seconds": 0.01,
        "backoff_max_seconds": 0.05,
        "max_retry_attempts": 3,
        "request_timeout_seconds": 5,
        "kill_grace_seconds": 1,
        "projects": [{"id": PROJECT_ID, "path": str(root / "repo")}],
        **overrides,
    }
    return build_config(raw, {TOKEN_ENV: TOKEN})


@pytest.fixture
def root(tmp_path: Path) -> Path:
    base = tmp_path / "work"
    base.mkdir()
    return base.resolve()


@pytest.fixture(autouse=True)
def _claude_supports_isolation(monkeypatch):
    """The fake `claude` has no --help; pretend it has the isolation flags (probe tested separately)."""
    monkeypatch.setattr(
        "claude_bridge_runner.claude_executor.claude_supports_isolation", lambda command: True
    )


@pytest.fixture
def repo(root: Path) -> Path:
    return init_repo(root / "repo")


@pytest.fixture
def config(root: Path, repo: Path) -> RunnerConfig:
    return make_config(root)


@pytest.fixture
def fake_log(tmp_path: Path, monkeypatch) -> Path:
    path = tmp_path / "fake_claude_log.jsonl"
    monkeypatch.setenv("FAKE_CLAUDE_LOG", str(path))
    # the runner strips this from the child's environment; set it to prove that
    monkeypatch.setenv(TOKEN_ENV, TOKEN)
    return path


def read_log(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]
