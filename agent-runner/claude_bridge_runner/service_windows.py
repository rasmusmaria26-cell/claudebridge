"""Windows autostart: a per-user Task Scheduler logon task, with a Startup-folder fallback.

Everything that touches the system goes through the injected `run` (schtasks, taskkill, wscript), so
the whole module is testable without Windows. The runner is stopped gracefully through the `runner.stop`
sentinel; `schtasks /End` and `taskkill` are only the fallback after a grace period.
"""

import json
import os
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path

from . import status_file, winproc
from .service_base import (
    TASK_NAME,
    ServiceError,
    ServiceStatus,
    build_task_xml,
    launch_arguments,
)

_DENIED = ("access is denied", "access denied", "0x80070005")


class WindowsService:
    METHOD_FILE = "service.json"

    def __init__(
        self,
        state_dir: Path,
        *,
        run: Callable = winproc.run,
        startup_dir: Path | None = None,
        user: str | None = None,
        sleep: Callable[[float], None] = time.sleep,
        monotonic: Callable[[], float] = time.monotonic,
        stop_grace: float = 20.0,
    ) -> None:
        self.state_dir = state_dir
        self._run = run
        self._startup = startup_dir
        self._user = user
        self._sleep = sleep
        self._mono = monotonic
        self.stop_grace = stop_grace

    # ---- helpers --------------------------------------------------------------------------

    def _schtasks(self, *args: str):
        return self._run(
            ["schtasks", *args], capture_output=True, text=True, timeout=30, check=False
        )

    def _user_name(self) -> str:
        if self._user:
            return self._user
        domain, name = os.environ.get("USERDOMAIN"), os.environ.get("USERNAME", "")
        return f"{domain}\\{name}" if domain else name

    def _startup_dir(self) -> Path:
        if self._startup is not None:
            return self._startup
        appdata = os.environ.get("APPDATA")
        if not appdata:
            raise ServiceError("APPDATA is not set; cannot locate the Startup folder")
        return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"

    def _vbs(self) -> Path:
        return self._startup_dir() / f"{TASK_NAME}.vbs"

    def _meta_path(self) -> Path:
        return self.state_dir / self.METHOD_FILE

    def _meta(self) -> dict:
        try:
            return json.loads(self._meta_path().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    @staticmethod
    def windowless_python(python_exe: str) -> str:
        p = Path(python_exe)
        w = p.with_name("pythonw.exe")
        return str(w) if w.exists() else str(p)

    # ---- install / uninstall --------------------------------------------------------------

    def install(self, python_exe: str, config_path: Path) -> str:
        """Returns the method used: "task" or "startup"."""
        exe = self.windowless_python(python_exe)
        args = launch_arguments(config_path)
        xml = build_task_xml(
            command=exe, arguments=args, workdir=str(self.state_dir), user=self._user_name()
        )
        self.state_dir.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile("w", suffix=".xml", delete=False, encoding="utf-16") as fh:
            fh.write(xml)
            xml_path = fh.name
        try:
            out = self._schtasks("/Create", "/TN", TASK_NAME, "/XML", xml_path, "/F")
        finally:
            try:
                os.unlink(xml_path)
            except OSError:
                pass
        method = "task"
        if out.returncode != 0:
            text = ((out.stdout or "") + (out.stderr or "")).lower()
            if not any(d in text for d in _DENIED):
                raise ServiceError(
                    f"schtasks could not create the task: {(out.stderr or out.stdout).strip()}"
                )
            self._write_startup(exe, args)
            method = "startup"
        else:
            self._remove_startup()  # never leave both launchers behind
        self._meta_path().write_text(
            json.dumps({"method": method, "python": exe, "config": str(config_path)}),
            encoding="utf-8",
        )
        return method

    def _write_startup(self, exe: str, args: str) -> None:
        d = self._startup_dir()
        d.mkdir(parents=True, exist_ok=True)
        cmd = f'"{exe}" {args}'.replace('"', '""')
        self._vbs().write_text(
            f'Set s = CreateObject("WScript.Shell")\r\ns.Run "{cmd}", 0, False\r\n',
            encoding="utf-8",
        )

    def _remove_startup(self) -> None:
        try:
            self._vbs().unlink()
        except (OSError, ServiceError):
            pass

    def uninstall(self) -> None:
        self.stop()
        self._schtasks("/Delete", "/TN", TASK_NAME, "/F")  # absent is fine
        self._remove_startup()
        try:
            self._meta_path().unlink()
        except OSError:
            pass

    # ---- start / stop / status ------------------------------------------------------------

    def start(self) -> str:
        method = self._meta().get("method")
        if method is None:
            raise ServiceError(
                "the service is not installed; run `claude-bridge-runner service install`"
            )
        if status_file.is_fresh(status_file.read_status(self.state_dir)):
            return "already running"
        if method == "task":
            out = self._schtasks("/Run", "/TN", TASK_NAME)
            if out.returncode != 0:
                raise ServiceError(
                    f"schtasks could not start the task: {(out.stderr or out.stdout).strip()}"
                )
        else:
            self._run(
                ["wscript.exe", "//B", str(self._vbs())],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
        return "started"

    def stop(self) -> str:
        st = status_file.read_status(self.state_dir)
        if not status_file.is_fresh(st):
            return "not running"
        status_file.request_stop(self.state_dir)
        deadline = self._mono() + self.stop_grace
        while self._mono() < deadline:
            if not status_file.is_fresh(status_file.read_status(self.state_dir)):
                return "stopped"
            self._sleep(0.5)
        # Graceful stop did not finish: hard stop, which may orphan a running coding CLI.
        if self._meta().get("method") == "task":
            self._schtasks("/End", "/TN", TASK_NAME)
        pid = (st or {}).get("pid")
        if isinstance(pid, int):
            self._run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
        status_file.clear_status(self.state_dir)
        return "force-stopped"

    def status(self) -> ServiceStatus:
        meta = self._meta()
        st = status_file.read_status(self.state_dir)
        running = status_file.is_fresh(st)
        method = meta.get("method")
        state = None
        detail = ""
        if method == "task":
            out = self._schtasks("/Query", "/TN", TASK_NAME, "/FO", "LIST", "/V")
            if out.returncode != 0:
                detail = "the scheduled task is missing; run `service install` again"
            else:
                for line in (out.stdout or "").splitlines():
                    k, _, v = line.partition(":")
                    if k.strip().lower() == "status":
                        state = v.strip()
        python = meta.get("python")
        if method and python and not Path(python).exists():
            detail = f"{python} no longer exists (was the virtual environment moved?); run `service install` again"
        return ServiceStatus(
            installed=bool(method),
            method=method,
            running=running,
            scheduler_state=state,
            pid=(st or {}).get("pid") if running else None,
            updated_at=(st or {}).get("updated_at") if st else None,
            detail=detail,
        )


def default_python() -> str:
    return sys.executable
