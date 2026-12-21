import ast
import logging
import sys
import time
from pathlib import Path

import claude_bridge_runner
from claude_bridge_runner import runlog, status_file, winproc


def test_win_flags_only_on_windows(monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    assert winproc.win_flags() == 0x08000000
    monkeypatch.setattr(sys, "platform", "linux")
    assert winproc.win_flags() == 0


def test_every_subprocess_call_hides_the_console_window():
    """A new subprocess.run/Popen that forgets win_flags() would flash a window under pythonw."""
    pkg = Path(claude_bridge_runner.__file__).parent
    bad = []
    for path in pkg.glob("*.py"):
        if path.name == "winproc.py":
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)):
                continue
            f = node.func
            if (
                isinstance(f.value, ast.Name)
                and f.value.id == "subprocess"
                and f.attr in ("run", "Popen", "call", "check_output")
            ):
                src = ast.get_source_segment(path.read_text(encoding="utf-8"), node) or ""
                if "creationflags" not in src and "**creation" not in src:
                    bad.append(f"{path.name}:{node.lineno}")
    assert bad == []


def test_logs_go_to_a_rotating_file_even_without_a_console(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "stderr", None)  # what pythonw.exe gives us
    path = runlog.setup_logging("INFO", tmp_path)
    log = logging.getLogger("claudebridge.runner.test")
    log.info("hello Bearer abc.def-123 and cbht_secret_value_1 done")
    for h in logging.getLogger().handlers:
        h.flush()
    text = path.read_text(encoding="utf-8")
    assert "hello" in text and "done" in text
    assert "abc.def-123" not in text and "cbht_secret_value_1" not in text and "[redacted]" in text
    runlog.setup_logging("INFO")  # leaves no handler pointing at the temp dir


def test_log_rotation_keeps_five_files(tmp_path, monkeypatch):
    monkeypatch.setattr(runlog, "LOG_BYTES", 2000)
    runlog.setup_logging("INFO", tmp_path)
    log = logging.getLogger("claudebridge.runner.rot")
    for i in range(400):
        log.info("line %d %s", i, "x" * 60)
    for h in logging.getLogger().handlers:
        h.flush()
    files = sorted((tmp_path / "logs").glob("runner.log*"))
    assert 2 <= len(files) <= 5
    runlog.setup_logging("INFO")


def test_stop_sentinel_triggers_graceful_shutdown_and_is_consumed(tmp_path):
    stopped = []
    w = status_file.ControlWatcher(
        tmp_path,
        lambda: stopped.append(1),
        lambda: {"mode": "host"},
        interval=0.02,
        status_every=0.02,
    )
    w.start()
    time.sleep(0.15)
    st = status_file.read_status(tmp_path)
    assert st["mode"] == "host" and status_file.is_fresh(st)
    status_file.request_stop(tmp_path)
    w.join(timeout=3)
    assert stopped == [1]
    assert not status_file.stop_path(tmp_path).exists()


def test_a_stale_sentinel_is_cleared_at_startup(tmp_path):
    status_file.request_stop(tmp_path)
    status_file.clear_status(tmp_path)
    assert not status_file.stop_path(tmp_path).exists()


def test_staleness_window():
    assert status_file.is_fresh({"updated_at": 100.0}, now=120.0)
    assert not status_file.is_fresh({"updated_at": 100.0}, now=200.0)
    assert not status_file.is_fresh(None)
