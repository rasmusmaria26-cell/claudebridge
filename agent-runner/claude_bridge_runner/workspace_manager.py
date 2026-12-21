"""Prepares an isolated, confined workspace for each task.

Security properties:
- The task never supplies a filesystem path: the project id maps to a path in the *local* config.
- Every path is resolved (symlinks followed) and must stay inside an approved root.
- Git projects run in a dedicated worktree on a dedicated branch (`agent/<agent>/<task>`), so the
  user's own checkout and any uncommitted work in it are never touched. Claude never merges or
  pushes. Only the runner pushes, via `push_branch` after the task, and only for projects that
  opted in to GitHub delivery (see github_sync.py).
"""

import fnmatch
import os
import re
import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path

from . import winproc
from .config import ProjectConfig, RunnerConfig, within

# Files the runner never commits on its own: credentials are not project memory or history.
SENSITIVE_PATTERNS = (
    ".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "id_rsa*", "id_ed25519*",
    "id_ecdsa*", "credentials*", "*.keystore", ".netrc", ".npmrc", ".pypirc", "secrets.*",
)


def is_sensitive(path: str) -> bool:
    name = path.replace("\\", "/").rsplit("/", 1)[-1].lower()
    return any(fnmatch.fnmatch(name, pat) for pat in SENSITIVE_PATTERNS)


class WorkspaceError(Exception):
    """A workspace problem that retrying will not fix (misconfiguration, confinement violation)."""


@dataclass(frozen=True)
class Workspace:
    path: Path
    project_path: Path
    is_git: bool
    branch: str | None = None
    base_commit: str | None = None


@dataclass(frozen=True)
class FinalizeResult:
    branch: str | None
    commit: str | None
    changed: bool
    committed_by_runner: bool
    skipped_sensitive: tuple[str, ...] = ()


def _slug(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "-", value).strip("-.") or "x"


class WorkspaceManager:
    _repo_locks_guard = threading.Lock()
    _repo_locks: dict[Path, threading.RLock] = {}

    def __init__(self, config: RunnerConfig, *, agent_name: str | None = None) -> None:
        self._c = config
        self._agent_name = agent_name or config.agent_name

    @classmethod
    def _lock_for(cls, project_path: Path) -> threading.RLock:
        resolved = project_path.resolve()
        with cls._repo_locks_guard:
            lock = cls._repo_locks.get(resolved)
            if lock is None:
                lock = threading.RLock()
                cls._repo_locks[resolved] = lock
            return lock

    # ---- git helper -----------------------------------------------------------------------

    def _git(self, cwd: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
        env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
        env.pop("CLAUDEBRIDGE_AGENT_TOKEN", None)
        env.pop("CLAUDEBRIDGE_HOST_TOKEN", None)
        # The runner's own git calls must never execute code that lives in the repository:
        # hooks (pre-commit, post-checkout, ...) and core.fsmonitor are both attacker-controllable.
        hooks = self._c.state_dir / "no-hooks"
        hooks.mkdir(parents=True, exist_ok=True)
        proc = winproc.run(
            [
                "git",
                "-c",
                f"core.hooksPath={hooks}",
                "-c",
                "core.fsmonitor=false",
                "-C",
                str(cwd),
                *args,
            ],
            capture_output=True,
            text=True,
            timeout=120,
            env=env,
            shell=False,
        )
        if check and proc.returncode != 0:
            raise WorkspaceError(f"git {' '.join(args[:2])} failed: {proc.stderr.strip()[:300]}")
        return proc

    # ---- confinement ----------------------------------------------------------------------

    def _confined(self, path: Path, what: str) -> Path:
        resolved = path.resolve()
        if not any(within(resolved, root) for root in self._c.approved_roots):
            raise WorkspaceError(f"{what} {resolved} is outside the approved workspace roots")
        return resolved

    def project_for(self, project_id: str) -> ProjectConfig:
        project = self._c.projects.get(str(project_id))
        if project is None:
            raise WorkspaceError(f"Project {project_id} is not configured on this runner")
        return project

    # ---- prepare --------------------------------------------------------------------------

    def prepare(self, project_id: str, task_id: str) -> Workspace:
        project = self.project_for(project_id)
        project_path = self._confined(project.path, "Project path")
        if not project_path.is_dir():
            raise WorkspaceError(f"Project path {project_path} does not exist")

        top = self._git(project_path, "rev-parse", "--show-toplevel", check=False)
        is_git = top.returncode == 0
        if not is_git:
            if self._c.require_git:
                raise WorkspaceError(f"{project_path} is not a git repository (require_git is on)")
            return Workspace(path=project_path, project_path=project_path, is_git=False)
        if Path(top.stdout.strip()).resolve() != project_path:
            raise WorkspaceError("Project path must be the root of its git repository")

        base_ref = project.base_branch or "HEAD"
        base = self._git(project_path, "rev-parse", "--verify", f"{base_ref}^{{commit}}")
        base_commit = base.stdout.strip()

        branch = f"agent/{_slug(self._agent_name)}/{_slug(task_id)[:12]}"
        worktree = self._confined(
            self._c.worktrees_dir / _slug(project_id)[:8] / _slug(task_id)[:12], "Worktree path"
        )
        with self._lock_for(project_path):
            if worktree.exists():
                current = self._git(worktree, "rev-parse", "--abbrev-ref", "HEAD", check=False)
                if current.returncode != 0 or current.stdout.strip() != branch:
                    raise WorkspaceError(
                        f"{worktree} exists but is not the worktree for {branch}"
                    )
                # Rework or retry: continue on the same branch, keeping earlier commits.
            else:
                worktree.parent.mkdir(parents=True, exist_ok=True)
                exists = self._git(
                    project_path, "show-ref", "--verify", "--quiet", f"refs/heads/{branch}", check=False
                )
                if exists.returncode == 0:
                    self._git(project_path, "worktree", "add", str(worktree), branch)
                else:
                    self._git(project_path, "worktree", "add", "-b", branch, str(worktree), base_commit)
        # Re-check after creation: guards against a symlink swapped in underneath us.
        self._confined(worktree, "Worktree path")
        return Workspace(
            path=worktree,
            project_path=project_path,
            is_git=True,
            branch=branch,
            base_commit=base_commit,
        )

    # ---- publishing -----------------------------------------------------------------------

    def origin_url(self, project_path: Path) -> str | None:
        proc = self._git(project_path, "remote", "get-url", "origin", check=False)
        return proc.stdout.strip() if proc.returncode == 0 else None

    def push_branch(self, ws: Workspace) -> None:
        """Pushes the task branch to `origin`: explicit refspec, never forced, hooks disabled."""
        if not ws.is_git or not ws.branch:
            raise WorkspaceError("nothing to push: not a git workspace")
        ref = f"refs/heads/{ws.branch}"
        self._git(ws.path, "push", "--no-verify", "origin", f"{ref}:{ref}")

    # ---- finalize -------------------------------------------------------------------------

    def finalize(self, ws: Workspace, title: str, task_id: str) -> FinalizeResult:
        """Commits leftover changes (if enabled) and reports the branch and resulting commit."""
        if not ws.is_git:
            return FinalizeResult(None, None, False, False)
        committed = False
        skipped: list[str] = []
        status = self._git(ws.path, "status", "--porcelain").stdout.strip()
        if status and self._c.auto_commit:
            self._git(ws.path, "add", "-A")
            staged = self._git(ws.path, "diff", "--cached", "--name-only", "-z").stdout
            for path in filter(None, staged.split("\0")):
                if is_sensitive(path):
                    self._git(ws.path, "reset", "-q", "--", path)
                    skipped.append(path)
            identity: list[str] = []
            if not self._git(ws.path, "config", "user.name", check=False).stdout.strip():
                identity += ["-c", f"user.name=ClaudeBridge ({self._c.agent_name})"]
            if not self._git(ws.path, "config", "user.email", check=False).stdout.strip():
                identity += ["-c", "user.email=runner@claudebridge.local"]
            message = f"ClaudeBridge task: {title[:120]}\n\nTask-Id: {task_id}"
            staged_now = self._git(ws.path, "diff", "--cached", "--name-only").stdout.strip()
            if staged_now:  # everything may have been sensitive: nothing to commit then
                self._git(ws.path, *identity, "commit", "--no-verify", "-m", message)
                committed = True
        head = self._git(ws.path, "rev-parse", "HEAD").stdout.strip()
        changed = head != ws.base_commit
        leftover = bool(self._git(ws.path, "status", "--porcelain").stdout.strip())
        return FinalizeResult(
            branch=ws.branch,
            commit=head if changed else None,
            changed=changed or leftover,
            committed_by_runner=committed,
            skipped_sensitive=tuple(skipped),
        )
