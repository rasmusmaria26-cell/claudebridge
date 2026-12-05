import json
import os

import httpx
import pytest

from claude_bridge_runner import register_cli
from claude_bridge_runner.register_cli import RegisterError, connect_hints, main, save_token

TOKEN = "cbat_new_agent_token_value"


class FakeServer:
    """Just enough of the ClaudeBridge API for the CLI, recording every request."""

    def __init__(self, *, agents=None, workspaces=None, fail_login=False):
        self.calls = []
        self.agents = (
            agents
            if agents is not None
            else [
                {"id": "lead-id", "name": "lead", "commander_id": None},
                {"id": "sub-id", "name": "sub", "commander_id": "lead-id"},
            ]
        )
        self.workspaces = workspaces or [{"id": "ws-1", "name": "Acme"}]
        self.fail_login = fail_login

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/api/v1")
        body = json.loads(request.content) if request.content else None
        self.calls.append((request.method, path, body, request.headers.get("authorization")))
        if path == "/auth/login":
            if self.fail_login:
                return httpx.Response(401, json={"error": {"message": "Invalid email or password"}})
            return httpx.Response(200, json={"access_token": "user-jwt"})
        if path == "/auth/me":
            return httpx.Response(200, json={"workspaces": self.workspaces})
        if path == "/agents" and request.method == "GET":
            return httpx.Response(200, json=self.agents)
        if path == "/projects" and request.method == "GET":
            return httpx.Response(
                200, json=[{"id": "p1", "name": "InspectFirst"}, {"id": "p2", "name": "Other"}]
            )
        if path == "/agents/register":
            if body["name"] == "taken":
                return httpx.Response(
                    409, json={"error": {"message": "An agent with this name already exists"}}
                )
            return httpx.Response(
                201, json={"agent": {"id": "new-id", "name": body["name"]}, "token": TOKEN}
            )
        if path.endswith("/agents") and request.method == "POST":
            return httpx.Response(204)
        return httpx.Response(404, json={"error": {"message": f"unexpected {path}"}})


@pytest.fixture
def server(monkeypatch):
    fake = FakeServer()
    real = httpx.Client

    def make(*a, **kw):
        return real(*a, transport=httpx.MockTransport(fake), **kw)

    monkeypatch.setattr(register_cli.httpx, "Client", make)
    monkeypatch.setenv("CLAUDEBRIDGE_PASSWORD", "pw-123456")
    monkeypatch.setenv("CLAUDEBRIDGE_URL", "https://bridge.example.com")
    monkeypatch.setenv("CLAUDEBRIDGE_EMAIL", "me@example.com")
    return fake


def run(argv, tmp_path, capsys):
    code = main(
        [*argv, "--token-file", str(tmp_path / "t.token")] if "--print-token" not in argv else argv
    )
    out = capsys.readouterr()
    return code, out.out, out.err


def test_registers_under_a_commander_and_into_projects_and_saves_the_token_privately(
    server, tmp_path, capsys
):
    code, out, err = run(
        [
            "--name",
            "codex-research",
            "--role",
            "researcher",
            "--tool",
            "codex",
            "--commander",
            "lead",
            "--project",
            "InspectFirst",
        ],
        tmp_path,
        capsys,
    )
    assert code == 0, err
    reg = next(c for c in server.calls if c[1] == "/agents/register")
    assert reg[2] == {
        "workspace_id": "ws-1",
        "name": "codex-research",
        "role": "researcher",
        "commander_id": "lead-id",
    }
    assert reg[3] == "Bearer user-jwt"
    assert any(
        c[1] == "/projects/p1/agents" and c[2] == {"agent_id": "new-id"} for c in server.calls
    )
    assert TOKEN not in out and TOKEN not in err  # never printed unless asked
    assert (tmp_path / "t.token").read_text().strip() == TOKEN
    assert (
        "codex mcp add claudebridge --url https://bridge.example.com/mcp --bearer-token-env-var"
        in out
    )
    assert 'executor = "codex"' in out and "under commander 'lead'" in out
    if os.name != "nt":
        assert oct((tmp_path / "t.token").stat().st_mode & 0o777) == "0o600"


def test_the_password_is_never_in_arguments_or_output(server, tmp_path, capsys):
    run(["--name", "x"], tmp_path, capsys)
    assert "pw-123456" not in capsys.readouterr().out


def test_print_token_and_json_output(server, capsys):
    assert main(["--name", "x", "--print-token", "--json"]) == 0
    data = json.loads(capsys.readouterr().out)
    assert data["token"] == TOKEN and data["token_file"] is None and data["agent"]["name"] == "x"


def test_refuses_to_overwrite_a_token_file_without_force(server, tmp_path, capsys):
    (tmp_path / "t.token").write_text("keep me")
    code, _, err = run(["--name", "x"], tmp_path, capsys)
    assert code == 1 and "already exists" in err
    assert (tmp_path / "t.token").read_text() == "keep me"
    assert main(["--name", "x", "--token-file", str(tmp_path / "t.token"), "--force"]) == 0
    assert (tmp_path / "t.token").read_text().strip() == TOKEN


@pytest.mark.parametrize(
    "argv,message",
    [
        (["--name", "x", "--commander", "sub"], "itself commanded"),
        (["--name", "x", "--commander", "ghost"], "No commander named 'ghost'"),
        (["--name", "x", "--project", "Nope"], "No project named 'Nope'"),
        (["--name", "taken"], "already exists"),
    ],
)
def test_clear_errors_and_nothing_saved(server, tmp_path, capsys, argv, message):
    code, _, err = run(argv, tmp_path, capsys)
    assert code == 1 and message in err
    assert not (tmp_path / "t.token").exists()


def test_bad_login_and_unsafe_server_and_missing_settings(server, tmp_path, capsys, monkeypatch):
    server.fail_login = True
    code, _, err = run(["--name", "x"], tmp_path, capsys)
    assert code == 1 and "Invalid email or password" in err
    code, _, err = run(["--name", "x", "--server", "http://bridge.example.com"], tmp_path, capsys)
    assert code == 1 and "https://" in err
    monkeypatch.delenv("CLAUDEBRIDGE_EMAIL")
    code, _, err = run(["--name", "x"], tmp_path, capsys)
    assert code == 1 and "--email" in err


def test_several_workspaces_need_a_choice(server, tmp_path, capsys):
    server.workspaces = [{"id": "w1", "name": "A"}, {"id": "w2", "name": "B"}]
    code, _, err = run(["--name", "x"], tmp_path, capsys)
    assert code == 1 and "--workspace" in err and "A, B" in err
    assert run(["--name", "x", "--workspace", "B"], tmp_path, capsys)[0] == 0


def test_localhost_http_is_allowed(server, tmp_path, capsys):
    assert run(["--name", "x", "--server", "http://127.0.0.1:8010"], tmp_path, capsys)[0] == 0


def test_save_token_is_exclusive(tmp_path):
    save_token(tmp_path / "a", "t", False)
    with pytest.raises(RegisterError):
        save_token(tmp_path / "a", "t2", False)


@pytest.mark.parametrize(
    "tool,needle",
    [
        ("claude", "claude mcp add --transport http claudebridge"),
        ("codex", "--bearer-token-env-var CLAUDEBRIDGE_AGENT_TOKEN"),
        ("agy", "agy mcp add --header"),
    ],
)
def test_connect_hints_per_tool_never_contain_a_token(tool, needle):
    text = "\n".join(connect_hints(tool, "https://b.example.com", "x.token", "x"))
    assert needle in text and "cbat_" not in text
