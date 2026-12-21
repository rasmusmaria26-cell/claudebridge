import json
import tomllib
import xml.etree.ElementTree as ET
from pathlib import Path
from types import SimpleNamespace

import pytest

from claude_bridge_runner import config_writer, status_file
from claude_bridge_runner.config import build_config
from claude_bridge_runner.service_base import (
    TASK_NAME,
    ServiceError,
    build_task_xml,
    launch_arguments,
)
from claude_bridge_runner.service_windows import WindowsService

NS = {"t": "http://schemas.microsoft.com/windows/2004/02/mit/task"}
TOKEN = "cbht_never_in_these_files"


# ---- config_writer ---------------------------------------------------------------------------

TOP = {
    "server_url": "https://x.example",
    "host_name": "lap",
    "allowed_executors": ["claude"],
    "max_parallel_jobs": 1,
}
EXE = {"claude": {"command": ["C:/bin/claude.cmd"]}}


def test_fresh_file_has_both_blocks_and_parses():
    r = config_writer.merge_config(
        None, top=TOP, executors=EXE, projects=[{"id": "p1", "path": "C:/w/a"}]
    )
    data = tomllib.loads(r.text)
    assert data["host_name"] == "lap" and data["executors"]["claude"]["command"] == [
        "C:/bin/claude.cmd"
    ]
    assert data["projects"] == [{"id": "p1", "path": "C:/w/a"}]
    assert (
        r.text.index(config_writer.TOP_BEGIN)
        < r.text.index("[[projects]]")
        < r.text.index(config_writer.END_BEGIN)
    )


def test_rerun_preserves_user_edits_comments_and_projects_byte_for_byte():
    first = config_writer.merge_config(
        None, top=TOP, executors=EXE, projects=[{"id": "p1", "path": "C:/w/a"}]
    ).text
    edited = first.replace(
        'path = "C:/w/a"',
        'path = "C:/w/a"\ngithub = true\ngithub_merge_on_approve = false  # keep off while testing',
    )
    edited = '# my own note\nchild_env_deny = ["MY_SECRET"]\n' + edited
    again = config_writer.merge_config(
        edited,
        top={**TOP, "allowed_executors": ["claude", "codex"]},
        executors=EXE,
        projects=[{"id": "p1", "path": "C:/other"}, {"id": "p2", "path": "C:/w/b"}],
    )
    data = tomllib.loads(again.text)
    assert "# my own note" in again.text and "keep off while testing" in again.text
    assert data["child_env_deny"] == ["MY_SECRET"]
    p1 = next(p for p in data["projects"] if p["id"] == "p1")
    assert p1["path"] == "C:/w/a" and p1["github"] is True  # the existing project was not rewritten
    assert [p["id"] for p in data["projects"]] == ["p1", "p2"]
    assert again.added_projects == ["p2"] and again.skipped_projects == ["p1"]
    assert data["allowed_executors"] == ["claude", "codex"]  # managed keys do update


def test_user_defined_keys_and_tables_win_over_the_managed_ones():
    mine = 'host_name = "custom"\n[executors.claude]\ncommand = ["D:/mine/claude"]\n'
    r = config_writer.merge_config(mine, top=TOP, executors=EXE, projects=[])
    data = tomllib.loads(r.text)
    assert data["host_name"] == "custom" and data["executors"]["claude"]["command"] == [
        "D:/mine/claude"
    ]
    assert set(r.kept) == {"host_name", "executors.claude"}
    assert r.text.count("[executors.claude]") == 1


def test_invalid_user_toml_is_refused_not_overwritten():
    with pytest.raises(config_writer.ConfigWriteError):
        config_writer.merge_config("this = = bad", top=TOP, executors=EXE, projects=[])


def test_windows_paths_with_backslashes_survive_a_round_trip():
    r = config_writer.merge_config(
        None, top={"worktrees_dir": "C:\\Users\\me\\wt"}, executors={}, projects=[]
    )
    assert tomllib.loads(r.text)["worktrees_dir"] == "C:\\Users\\me\\wt"


# ---- task XML --------------------------------------------------------------------------------


def test_task_xml_is_least_privilege_restartable_and_secret_free():
    args = launch_arguments(Path("C:/Users/me/.claudebridge-runner/runner.toml"))
    xml = build_task_xml(
        command=r"C:\py\pythonw.exe", arguments=args, workdir=r"C:\Users\me\st", user=r"PC\me"
    )
    root = ET.fromstring(xml.split("?>", 1)[1])
    assert root.find("t:Principals/t:Principal/t:RunLevel", NS).text == "LeastPrivilege"
    assert root.find("t:Principals/t:Principal/t:LogonType", NS).text == "InteractiveToken"
    assert root.find("t:Triggers/t:LogonTrigger/t:UserId", NS).text == r"PC\me"
    s = "t:Settings/"
    assert root.find(s + "t:ExecutionTimeLimit", NS).text == "PT0S"
    assert root.find(s + "t:RestartOnFailure/t:Count", NS).text == "999"
    assert root.find(s + "t:MultipleInstancesPolicy", NS).text == "IgnoreNew"
    assert root.find("t:Actions/t:Exec/t:Command", NS).text == r"C:\py\pythonw.exe"
    cmd = root.find("t:Actions/t:Exec/t:Arguments", NS).text
    assert cmd == args
    assert cmd.startswith("-m claude_bridge_runner run --config ") and cmd.endswith("runner.toml")
    assert launch_arguments(Path("C:/Users/Ann Lee/st/runner.toml")).endswith(
        '"C:\\Users\\Ann Lee\\st\\runner.toml"'
    )
    assert "cbht_" not in xml and "Bearer" not in xml


def test_xml_escapes_hostile_paths():
    xml = build_task_xml(
        command="C:\\a&b\\p.exe", arguments='--config "<x>"', workdir="C:\\w", user="PC\\me"
    )
    ET.fromstring(xml.split("?>", 1)[1])  # still well-formed


# ---- WindowsService (fake schtasks) ------------------------------------------------------------


class FakeRun:
    def __init__(self, deny_create=False, query_status="Ready"):
        self.calls = []
        self.deny_create = deny_create
        self.query_status = query_status
        self.xml_seen = None

    def __call__(self, argv, **kw):
        self.calls.append(argv)
        out = SimpleNamespace(returncode=0, stdout="", stderr="")
        if argv[0] == "schtasks":
            if argv[1] == "/Create":
                self.xml_seen = Path(argv[argv.index("/XML") + 1]).read_bytes()
                if self.deny_create:
                    out.returncode, out.stderr = 1, "ERROR: Access is denied."
            elif argv[1] == "/Query":
                out.stdout = f"TaskName: \\{TASK_NAME}\nStatus:   {self.query_status}\n"
        return out

    def verbs(self):
        return [" ".join(a[:2]) for a in self.calls]


def svc(tmp_path, run, **kw):
    return WindowsService(
        tmp_path / "st",
        run=run,
        startup_dir=tmp_path / "Startup",
        user="PC\\me",
        sleep=lambda s: None,
        **kw,
    )


def test_install_start_status_stop_uninstall_via_task(tmp_path):
    run = FakeRun()
    s = svc(tmp_path, run)
    cfg = tmp_path / "st" / "runner.toml"
    py = tmp_path / "venv" / "python.exe"
    py.parent.mkdir()
    py.write_text("")
    (py.parent / "pythonw.exe").write_text("")
    assert s.install(str(py), cfg) == "task"
    assert run.xml_seen.startswith(b"\xff\xfe")  # UTF-16 with BOM, which schtasks requires
    assert b"p\x00y\x00t\x00h\x00o\x00n\x00w\x00" in run.xml_seen  # the windowless interpreter
    assert s.start() == "started" and "schtasks /Run" in run.verbs()
    status_file.write_status(
        tmp_path / "st", {"pid": 4242, "updated_at": __import__("time").time(), "mode": "host"}
    )
    st = s.status()
    assert (
        st.installed
        and st.method == "task"
        and st.running
        and st.pid == 4242
        and st.scheduler_state == "Ready"
    )
    assert s.start() == "already running"
    # graceful stop: sentinel is written and, once the runner stops publishing, we do NOT hard-kill
    import threading

    def runner_exits():
        while not status_file.stop_path(tmp_path / "st").exists():
            pass
        status_file.clear_status(tmp_path / "st")

    t = threading.Thread(target=runner_exits)
    t.start()
    assert s.stop() == "stopped"
    t.join()
    assert not any(v.startswith("schtasks /End") or v.startswith("taskkill") for v in run.verbs())
    s.uninstall()
    assert "schtasks /Delete" in run.verbs()
    assert s.status().installed is False


def test_stop_escalates_to_taskkill_when_the_runner_ignores_the_sentinel(tmp_path):
    run = FakeRun()
    s = svc(tmp_path, run, stop_grace=0.0)
    s.install(str(tmp_path / "python.exe"), tmp_path / "st" / "runner.toml")
    status_file.write_status(tmp_path / "st", {"pid": 77, "updated_at": __import__("time").time()})
    assert s.stop() == "force-stopped"
    assert "schtasks /End" in run.verbs() and ["taskkill", "/PID", "77", "/T", "/F"] in run.calls


def test_access_denied_falls_back_to_the_startup_folder(tmp_path):
    run = FakeRun(deny_create=True)
    s = svc(tmp_path, run)
    assert s.install(str(tmp_path / "python.exe"), tmp_path / "st" / "runner.toml") == "startup"
    vbs = (tmp_path / "Startup" / f"{TASK_NAME}.vbs").read_text(encoding="utf-8")
    assert "WScript.Shell" in vbs and ", 0, False" in vbs and "cbht_" not in vbs
    assert s.start() == "started" and any(a[0] == "wscript.exe" for a in run.calls)
    assert s.status().method == "startup"
    s.uninstall()
    assert not (tmp_path / "Startup" / f"{TASK_NAME}.vbs").exists()


def test_other_schtasks_failures_are_reported_not_hidden(tmp_path):
    class Boom(FakeRun):
        def __call__(self, argv, **kw):
            out = super().__call__(argv, **kw)
            if argv[:2] == ["schtasks", "/Create"]:
                out.returncode, out.stderr = 1, "ERROR: The task XML is malformed."
            return out

    with pytest.raises(ServiceError, match="malformed"):
        svc(tmp_path, Boom()).install(str(tmp_path / "python.exe"), tmp_path / "c.toml")


def test_status_flags_a_missing_interpreter(tmp_path):
    run = FakeRun()
    s = svc(tmp_path, run)
    s.install(str(tmp_path / "gone" / "python.exe"), tmp_path / "c.toml")
    assert "no longer exists" in s.status().detail


def test_generated_setup_config_loads_in_the_runner(tmp_path):
    r = config_writer.merge_config(
        None,
        top={
            "server_url": "https://x.example",
            "host_name": "lap",
            "allowed_executors": ["claude"],
            "approved_roots": [tmp_path.as_posix()],
            "worktrees_dir": (tmp_path / "wt").as_posix(),
            "state_dir": (tmp_path / "st").as_posix(),
            "host_new_agents": "auto",
            "extra_denied_tools": ["Bash(cmdkey *)"],
        },
        executors=EXE,
        projects=[],
    )
    cfg = build_config(tomllib.loads(r.text), {"CLAUDEBRIDGE_HOST_TOKEN": TOKEN})
    assert cfg.host_name == "lap" and "Bash(cmdkey *)" in cfg.denied_tools and TOKEN not in r.text
    assert (
        json.dumps(cfg.command_for("claude"))
        == json.dumps(("C:/bin/claude.cmd",)).replace("(", "[").replace(")", "]")
        or cfg.command_for("claude")[0] == "C:/bin/claude.cmd"
    )
