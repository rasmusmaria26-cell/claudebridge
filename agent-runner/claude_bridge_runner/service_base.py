"""Service-backend interface and the pure (no I/O) Task Scheduler XML builder."""

import subprocess
from dataclasses import dataclass
from pathlib import Path
from xml.sax.saxutils import escape

TASK_NAME = "ClaudeBridge Runner"


class ServiceError(Exception):
    pass


@dataclass
class ServiceStatus:
    installed: bool
    method: str | None  # "task" | "startup" | None
    running: bool  # status.json is fresh: the runner process is alive
    scheduler_state: str | None = None
    pid: int | None = None
    updated_at: float | None = None
    detail: str = ""


def launch_arguments(config_path: Path) -> str:
    """The command-line arguments (never a secret) the scheduled launcher passes to pythonw."""
    return subprocess.list2cmdline(
        ["-m", "claude_bridge_runner", "run", "--config", str(config_path)]
    )


def build_task_xml(*, command: str, arguments: str, workdir: str, user: str) -> str:
    """Task Scheduler definition: per-user logon trigger, no elevation, restart on failure, no time limit.

    Runs as the interactive user (InteractiveToken) only while signed in: that user's Credential Manager,
    gh login and CLI logins are exactly what the runner needs, and a SYSTEM or stored-password task
    could read none of them.
    """
    u, c, a, w = escape(user), escape(command), escape(arguments), escape(workdir)
    return f"""<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Runs the ClaudeBridge host runner while you are signed in.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{u}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{u}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{c}</Command>
      <Arguments>{a}</Arguments>
      <WorkingDirectory>{w}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"""
