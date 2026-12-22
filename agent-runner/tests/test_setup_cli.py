import json
import os
import re
import sys
import tomllib
from types import SimpleNamespace

import httpx
import pytest

from claude_bridge_runner import secrets_store, setup_cli
from claude_bridge_runner.config import load_config
from tests.fake_keyring import FakeKeyring

SERVER = "https://bridge.example.com"
PROJECT_ID = "11111111-1111-4111-8111-111111111111"
PASSWORD = "correct horse battery staple 99"
HOST_TOKEN = "cbht_issued_by_the_server_1"


class World:
    """A tiny fake ClaudeBridge API plus a fake machine, wired into run_setup."""

    def __init__(self, tmp_path, *, keyring=None, hosts=None):
        self.tmp = tmp_path
        self.kr = keyring or FakeKeyring()
        self.calls: list[tuple[str, str]] = []
        self.hosts = hosts if hosts is not None else []
        self.next_id = len(self.hosts) + 1
        self.fail_delete = False
        self.out: list[str] = []
        self.root = tmp_path / "projects"
        (self.root / "InspectFirst" / ".git").mkdir(parents=True)
        self.state = tmp_path / "state"
        self.installed = []
        self.client = httpx.Client(base_url=SERVER, transport=httpx.MockTransport(self.handle))
        self.passwords = [PASSWORD]
        self.pasted = "cbht_pasted_by_user_2"
        # browser pairing fake: the "browser" delivers the bind via the real loopback listener
        self.pair_body: dict = {}
        self.pair_polls = 0
        self.bind_seen: list[str] = []
        self.pair_error: tuple[int, str] | None = None
        self.deliver_bind = True
        self.opened: list[str] = []

    def handle(self, req: httpx.Request) -> httpx.Response:
        path = req.url.path.removeprefix("/api/v1")
        self.calls.append((req.method, path))
        if path == "/hosts/pair/start":
            self.pair_body = json.loads(req.content)
            return httpx.Response(
                201,
                json={
                    "device_secret": "devsecret-1",
                    "user_code": "ABCD-EFGH",
                    "verification_uri": SERVER + "/pair",
                    "verification_uri_complete": SERVER + "/pair?code=ABCD-EFGH",
                    "expires_in": 600,
                    "interval": 3,
                },
            )
        if path == "/hosts/pair/token":
            self.pair_polls += 1
            body = json.loads(req.content)
            assert body["device_secret"] == "devsecret-1"
            if self.pair_error:
                status, code = self.pair_error
                return httpx.Response(status, json={"error": {"code": code, "message": "m"}})
            if "bind" not in body:
                return httpx.Response(202, json={"status": "pending", "interval": 3})
            self.bind_seen.append(body["bind"])
            hid = f"h{self.next_id}"
            self.next_id += 1
            self.hosts = [h for h in self.hosts if h["name"] != self.pair_body["host_name"]]
            self.hosts.append({"id": hid, "name": self.pair_body["host_name"]})
            return httpx.Response(200, json={"host": {"id": hid}, "token": HOST_TOKEN})
        if path == "/auth/login":
            assert json.loads(req.content)["password"] == PASSWORD
            return httpx.Response(200, json={"access_token": "user-access"})
        assert req.headers.get("authorization") == "Bearer user-access"
        if path == "/auth/me":
            return httpx.Response(200, json={"workspaces": [{"id": "w1", "name": "Acme"}]})
        if path == "/projects":
            return httpx.Response(
                200,
                json=[
                    {
                        "id": PROJECT_ID,
                        "name": "InspectFirst",
                        "repository_url": "https://github.com/o/inspectfirst",
                    },
                    {
                        "id": "22222222-2222-4222-8222-222222222222",
                        "name": "Elsewhere",
                        "repository_url": "https://github.com/o/none",
                    },
                ],
            )
        if path == "/hosts/register":
            body = json.loads(req.content)
            if any(
                h["name"] == body["name"] for h in self.hosts
            ):  # real server: unique active name
                return httpx.Response(
                    409,
                    json={
                        "error": {"message": "A host with this name already exists for you here"}
                    },
                )
            hid = f"h{self.next_id}"
            self.next_id += 1
            self.hosts.append({"id": hid, "name": body["name"]})
            return httpx.Response(201, json={"host": {"id": hid}, "token": HOST_TOKEN})
        if path == "/hosts" and req.method == "GET":
            return httpx.Response(200, json=list(self.hosts))
        if path.startswith("/hosts/") and req.method == "DELETE":
            if self.fail_delete:
                return httpx.Response(500, json={"error": {"message": "cannot revoke"}})
            self.hosts = [h for h in self.hosts if h["id"] != path.rsplit("/", 1)[1]]
            return httpx.Response(200, json={})
        return httpx.Response(404, json={"error": {"message": f"no route {path}"}})

    def open_browser(self, url):
        """Plays the signed-in browser: approve, then land on the runner's loopback page."""
        self.opened.append(url)
        if not self.deliver_bind or self.pair_error:
            return
        port = self.pair_body["loopback_port"]
        with httpx.Client(base_url=f"http://127.0.0.1:{port}") as local:
            page = local.get("/approved").text
            csrf = re.search(r'csrf: "([^"]+)"', page).group(1)
            r = local.post("/bind", json={"bind": "bind-secret-xyz", "csrf": csrf})
            assert r.status_code == 204

    def run(self, *extra, service=False, pair=False):
        if not pair and "--paste-token" not in extra:
            extra = ("--login", *extra)
        argv = [
            "--server",
            SERVER,
            "--email",
            "me@example.com",
            "--host-name",
            "lap",
            "--state-dir",
            str(self.state),
            "--root",
            str(self.root),
            "--yes",
            "--service" if service else "--no-service",
            *extra,
        ]
        io = setup_cli.IO(
            input_fn=lambda p: "",
            getpass_fn=lambda p: self.pasted if "token" in p else self.passwords[0],
            out=self.out.append,
            yes=True,
        )
        svc = SimpleNamespace(
            install=lambda py, cfg: self.installed.append((py, cfg)) or "task",
            start=lambda: "started",
        )
        return setup_cli.run_setup(
            argv,
            io=io,
            client=self.client,
            backend=self.kr,
            detect=lambda kinds: {
                "claude": str(self.tmp / "claude.cmd"),
                "codex": None,
                "agy": None,
            },
            git_run=lambda argv, **kw: SimpleNamespace(
                returncode=0, stdout="git@github.com:O/InspectFirst.git\n"
            ),
            service_factory=lambda sd: svc,
            hostname=lambda: "lap",
            pairing_opts={"open_browser": self.open_browser, "sleep": lambda s: None},
        )

    @property
    def cfg_path(self):
        return self.state / "runner.toml"

    def registers(self):
        return [c for c in self.calls if c == ("POST", "/hosts/register")]


def test_first_setup_registers_stores_the_token_in_the_keyring_and_writes_a_secret_free_config(
    tmp_path,
):
    w = World(tmp_path)
    assert w.run(service=True) == 0
    assert secrets_store.get_token(SERVER, "lap", w.kr) == HOST_TOKEN
    text = w.cfg_path.read_text(encoding="utf-8")
    data = tomllib.loads(text)
    assert data["host_new_agents"] == "auto"  # a project got mapped
    assert data["projects"][0]["id"] == PROJECT_ID and data["projects"][0]["path"].endswith(
        "projects/InspectFirst"
    )
    assert data["allowed_executors"] == ["claude"] and data["executors"]["claude"]["command"][
        0
    ].endswith("claude.cmd")
    assert (
        "Bash(cmdkey *)" in data["extra_denied_tools"]
        and "Bash(python *keyring*)" in data["extra_denied_tools"]
    )
    # No secret on disk, in output, or anywhere under the state dir.
    blob = (
        text
        + "\n".join(w.out)
        + "".join(p.read_text(errors="ignore") for p in w.state.rglob("*") if p.is_file())
    )
    assert HOST_TOKEN not in blob and PASSWORD not in blob
    cfg = load_config(w.cfg_path, env={}, keyring_backend=w.kr)
    assert cfg.host_token == HOST_TOKEN and cfg.host_new_agents == "auto"
    assert w.installed == [(sys.executable, w.cfg_path)]


def test_rerun_keeps_the_token_and_the_users_edits_and_does_not_register_twice(tmp_path):
    w = World(tmp_path)
    w.run()
    edited = (
        w.cfg_path.read_text(encoding="utf-8").replace("path = ", "github = true\npath = ", 1)
        + "\n# my note\n"
    )
    w.cfg_path.write_text(edited, encoding="utf-8")
    assert w.run() == 0
    assert len(w.registers()) == 1
    again = w.cfg_path.read_text(encoding="utf-8")
    assert "# my note" in again and "github = true" in again
    assert (w.state / "runner.toml.bak").read_text(encoding="utf-8") == edited
    assert tomllib.loads(again)["projects"][0]["github"] is True
    assert len(tomllib.loads(again)["projects"]) == 1


def test_rotate_registers_a_new_host_and_revokes_the_old_one(tmp_path):
    w = World(
        tmp_path, hosts=[{"id": "old", "name": "lap"}, {"id": "other", "name": "different-box"}]
    )
    w.kr.set_password("claudebridge-runner", f"{SERVER}|lap", "cbht_old")
    assert w.run("--rotate") == 0
    assert secrets_store.get_token(SERVER, "lap", w.kr) == HOST_TOKEN
    assert {h["id"] for h in w.hosts} == {"other", "h3"}  # old revoked, unrelated host untouched


def test_rotate_revokes_the_same_named_host_before_registering(tmp_path):
    """Regression: the server 409s a register while an active host has the same name."""
    w = World(tmp_path, hosts=[{"id": "old", "name": "lap"}])
    w.kr.set_password("claudebridge-runner", f"{SERVER}|lap", "cbht_old")
    assert w.run("--rotate") == 0
    assert not any("409" in line for line in w.out)
    methods = [c for c in w.calls if c[0] in ("DELETE", "POST") and c[1].startswith("/hosts")]
    assert methods == [("DELETE", "/hosts/old"), ("POST", "/hosts/register")]
    assert [h["name"] for h in w.hosts] == ["lap"] and w.hosts[0]["id"] != "old"
    assert secrets_store.get_token(SERVER, "lap", w.kr) == HOST_TOKEN


def test_rotate_aborts_cleanly_if_revocation_fails(tmp_path):
    w = World(tmp_path, hosts=[{"id": "old", "name": "lap"}])
    w.kr.set_password("claudebridge-runner", f"{SERVER}|lap", "cbht_old")
    w.fail_delete = True
    assert w.run("--rotate") == 1
    assert any("Could not revoke" in line for line in w.out)
    assert w.registers() == []
    assert not w.cfg_path.exists()
    assert secrets_store.get_token(SERVER, "lap", w.kr) == "cbht_old"  # untouched
    assert [h["id"] for h in w.hosts] == ["old"]


def test_an_unusable_keyring_stops_before_anything_is_registered(tmp_path):
    w = World(tmp_path, keyring=FakeKeyring(fail=RuntimeError("no backend")))
    assert w.run() == 1
    assert w.calls == [] and not w.cfg_path.exists()
    assert any("--token-file" in line for line in w.out)


def test_paste_token_skips_login_and_stores_the_pasted_value(tmp_path):
    w = World(tmp_path)
    assert w.run("--paste-token") == 0
    assert not any(c[1] == "/auth/login" for c in w.calls)
    assert secrets_store.get_token(SERVER, "lap", w.kr) == w.pasted
    assert "cbht_pasted" not in w.cfg_path.read_text(encoding="utf-8")
    assert (
        tomllib.loads(w.cfg_path.read_text(encoding="utf-8"))["host_new_agents"] == "ask"
    )  # no projects mapped


@pytest.mark.skipif(
    sys.platform == "win32", reason="chmod 600 check is POSIX; the Windows ACL path is unit-tested"
)
def test_token_file_option_keeps_the_token_out_of_the_keyring(tmp_path):
    w = World(tmp_path)
    tf = tmp_path / "private" / "host.token"
    assert w.run("--token-file", str(tf)) == 0
    assert tf.read_text().strip() == HOST_TOKEN and not w.kr.store
    assert tomllib.loads(w.cfg_path.read_text(encoding="utf-8"))["token_file"] == tf.as_posix()


def test_explicit_project_mapping_outside_the_roots_is_skipped(tmp_path):
    w = World(tmp_path)
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    assert w.run("--project", f"Elsewhere={outside}") == 0
    assert "outside the approved roots" in "\n".join(w.out)
    ids = [
        p["id"] for p in tomllib.loads(w.cfg_path.read_text(encoding="utf-8")).get("projects", [])
    ]
    assert "22222222-2222-4222-8222-222222222222" not in ids


def test_no_cli_installed_is_a_clear_error(tmp_path):
    w = World(tmp_path)
    io = setup_cli.IO(
        input_fn=lambda p: "", getpass_fn=lambda p: PASSWORD, out=w.out.append, yes=True
    )
    rc = setup_cli.run_setup(
        [
            "--server",
            SERVER,
            "--login",
            "--email",
            "e@x.y",
            "--host-name",
            "lap",
            "--state-dir",
            str(w.state),
            "--root",
            str(w.root),
            "--yes",
            "--no-service",
        ],
        io=io,
        client=w.client,
        backend=w.kr,
        detect=lambda k: dict.fromkeys(k),
        service_factory=None,
        hostname=lambda: "lap",
        git_run=lambda *a, **k: None,
    )
    assert rc == 1 and any("No coding CLI" in line for line in w.out)


@pytest.mark.parametrize(
    "url",
    [
        "https://github.com/O/Repo.git",
        "git@github.com:O/Repo.git",
        "https://GitHub.com/o/repo/",
        "ssh://git@github.com/o/repo.git",
        "https://tok@github.com/o/repo",
    ],
)
def test_remote_url_normalisation(url):
    assert setup_cli.norm_remote(url) == "github.com/o/repo"


# ---- browser pairing (default) ----------------------------------------------------------------


def test_pairing_is_the_default_and_stores_the_token_only_in_the_keyring(tmp_path, caplog):
    w = World(tmp_path)
    assert w.run(pair=True, service=True) == 0
    assert not any(c[1] in ("/auth/login", "/hosts/register") for c in w.calls)
    assert w.pair_body["host_name"] == "lap" and w.pair_body["loopback_port"] >= 1024
    assert w.opened == [SERVER + "/pair?code=ABCD-EFGH"]
    assert w.bind_seen == ["bind-secret-xyz"]
    assert secrets_store.get_token(SERVER, "lap", w.kr) == HOST_TOKEN
    blob = (
        "\n".join(w.out)
        + caplog.text
        + repr(sorted(os.environ.items()))
        + "".join(p.read_text(errors="ignore") for p in w.state.rglob("*") if p.is_file())
    )
    assert HOST_TOKEN not in blob and "bind-secret-xyz" not in blob
    assert "ABCD-EFGH" in "\n".join(w.out)  # printed for headless users
    assert tomllib.loads(w.cfg_path.read_text(encoding="utf-8"))["host_new_agents"] == "ask"
    assert w.installed == [(sys.executable, w.cfg_path)]


def test_pairing_rerun_keeps_the_existing_token_without_pairing(tmp_path):
    w = World(tmp_path)
    w.kr.set_password("claudebridge-runner", f"{SERVER}|lap", "cbht_old")
    assert w.run(pair=True) == 0
    assert w.calls == [] and secrets_store.get_token(SERVER, "lap", w.kr) == "cbht_old"


def test_pairing_rotate_replaces_the_token(tmp_path):
    w = World(tmp_path, hosts=[{"id": "old", "name": "lap"}])
    w.kr.set_password("claudebridge-runner", f"{SERVER}|lap", "cbht_old")
    assert w.run("--rotate", pair=True) == 0
    assert secrets_store.get_token(SERVER, "lap", w.kr) == HOST_TOKEN
    assert not any(c[0] == "DELETE" for c in w.calls)  # replacing is the approval page's job
    assert "choose Replace" in "\n".join(w.out)


@pytest.mark.parametrize(
    ("status", "code", "text"),
    [
        (400, "access_denied", "denied"),
        (400, "expired_token", "expired"),
        (409, "name_taken", "already exists"),
    ],
)
def test_pairing_errors_are_clear_and_leave_nothing_behind(tmp_path, status, code, text):
    w = World(tmp_path)
    w.pair_error = (status, code)
    assert w.run(pair=True) == 1
    assert any(text in line for line in w.out)
    assert not w.kr.store and not w.cfg_path.exists()


def test_pairing_with_a_hostile_verification_url_is_refused(tmp_path):
    w = World(tmp_path)
    orig = w.handle

    def evil(req):
        res = orig(req)
        if req.url.path.endswith("/pair/start"):
            data = json.loads(res.content)
            data["verification_uri_complete"] = "http://evil.example.com/pair?code=X"
            return httpx.Response(201, json=data)
        return res

    w.client = httpx.Client(base_url=SERVER, transport=httpx.MockTransport(evil))
    assert w.run(pair=True) == 1
    assert w.opened == [] and any("not https" in line for line in w.out)
