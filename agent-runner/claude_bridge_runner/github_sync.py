"""Delivers a task's commits as a GitHub pull request and reads CI back, using the `gh` CLI.

Security model (see docs/SECURITY.md):
- Only this trusted runner pushes and talks to GitHub. Claude Code is never given `git push` or `gh`
  (both stay on its denylist); it only commits to the task branch.
- Everything is opt-in per project in the *local* runner config (`github = true`). The server's
  `repository_url` is advisory: the runner pushes only when it names the same GitHub repository as
  the project checkout's own `origin` remote, so a teammate who edits `repository_url` cannot make
  the runner send code somewhere else. Pull requests it is later asked to watch must live in that
  same repository.
- Every call is an argument list (never a shell) with a timeout, a scrubbed environment (no agent
  token, no prompts), an explicit `--repo OWNER/NAME`, and no force-push. Free text goes through
  stdin (`--body-file -`) or `--flag=value`, so it cannot be parsed as an option.
- Nothing here ever raises into the task flow: a missing/unauthenticated `gh`, a non-GitHub remote
  or a network error just means "no pull request", recorded in the result's metadata.
"""

import hashlib
import json
import logging
import os
import re
import subprocess
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from . import winproc
from .config import ProjectConfig, RunnerConfig
from .workspace_manager import Workspace, WorkspaceError, WorkspaceManager

log = logging.getLogger("claudebridge.runner.github")

GH_TIMEOUT = 90
FEEDBACK_FILE = "github-feedback.json"
MERGE_FAILED_FILE = "github-merge-failed.json"
MAX_CHECKS = 200
REVIEW_DECISIONS = {
    "APPROVED": "approved",
    "CHANGES_REQUESTED": "changes_requested",
    "REVIEW_REQUIRED": "review_required",
}
BUCKETS = {"pass", "fail", "pending", "skipping", "cancel"}
_REPO_PART = r"[A-Za-z0-9_.-]+"
_REMOTE_RES = (
    re.compile(rf"^https://(?:[^@/]+@)?github\.com/({_REPO_PART})/({_REPO_PART}?)(?:\.git)?/?$"),
    re.compile(rf"^git@github\.com:({_REPO_PART})/({_REPO_PART}?)(?:\.git)?/?$"),
    re.compile(rf"^ssh://git@github\.com(?::\d+)?/({_REPO_PART})/({_REPO_PART}?)(?:\.git)?/?$"),
)


def parse_repo(url: str | None) -> str | None:
    """`owner/name` for a github.com remote in https/ssh form, else None (case-normalised)."""
    for rx in _REMOTE_RES:
        m = rx.match((url or "").strip())
        if m:
            return f"{m.group(1)}/{m.group(2)}".lower()
    return None


class GitHubError(Exception):
    """A GitHub step failed; the message is safe to show to a reviewer."""


@dataclass
class Delivery:
    """What `publish` learned. `pull_request` is None when nothing was delivered."""

    pull_request: dict | None = None
    ci_checks: list[dict] = field(default_factory=list)
    status: str = "skipped"  # published | skipped | error
    reason: str = ""

    def metadata(self) -> dict:
        return {"status": self.status, **({"reason": self.reason} if self.reason else {})}


def _bucket(raw: dict) -> str:
    bucket = str(raw.get("bucket") or "").lower()
    if bucket in BUCKETS:
        return bucket
    state = str(raw.get("state") or "").upper()
    if state in ("SUCCESS", "PASS", "PASSED"):
        return "pass"
    if state in ("FAILURE", "FAIL", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"):
        return "fail"
    if state in ("CANCELLED", "CANCEL"):
        return "cancel"
    if state in ("SKIPPED", "NEUTRAL", "SKIPPING"):
        return "skipping"
    return "pending"  # unknown means "not proven green"


def normalize_checks(raw: object) -> list[dict]:
    out = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict) or not item.get("name"):
            continue
        link = str(item.get("link") or "")
        out.append(
            {
                "name": str(item["name"])[:300],
                "state": str(item.get("state") or "")[:64],
                "bucket": _bucket(item),
                "link": link[:1000] if link.startswith("https://") else None,
                "workflow": (str(item["workflow"])[:300] if item.get("workflow") else None),
            }
        )
    return out[:MAX_CHECKS]


class GitHubSync:
    def __init__(
        self,
        config: RunnerConfig,
        workspaces: WorkspaceManager,
        run: Callable[..., subprocess.CompletedProcess] = winproc.run,
    ) -> None:
        self._c = config
        self._ws = workspaces
        self._run = run

    # ---- low level --------------------------------------------------------------------------

    def _gh(self, *args: str, input_text: str | None = None, cwd: Path | None = None):
        env = {
            **os.environ,
            "GH_PROMPT_DISABLED": "1",
            "NO_COLOR": "1",
            "GH_NO_UPDATE_NOTIFIER": "1",
        }
        env.pop("CLAUDEBRIDGE_AGENT_TOKEN", None)
        try:
            return self._run(
                [*self._c.gh_command, *args],
                input=input_text,
                capture_output=True,
                text=True,
                timeout=GH_TIMEOUT,
                env=env,
                cwd=cwd,
                shell=False,
            )
        except FileNotFoundError:
            raise GitHubError("the GitHub CLI (gh) is not installed") from None
        except subprocess.TimeoutExpired:
            raise GitHubError("the GitHub CLI timed out") from None
        except OSError as exc:
            raise GitHubError(f"could not run the GitHub CLI: {exc}") from None

    def _gh_ok(self, *args: str, input_text: str | None = None, cwd: Path | None = None) -> str:
        proc = self._gh(*args, input_text=input_text, cwd=cwd)
        if proc.returncode != 0:
            msg = (proc.stderr or proc.stdout or "").strip().splitlines()
            raise GitHubError(f"gh {args[0]} {args[1]} failed: {(msg[-1] if msg else '')[:200]}")
        return proc.stdout

    def _authenticated(self, cwd: Path | None) -> None:
        proc = self._gh("auth", "status", cwd=cwd)
        if proc.returncode != 0:
            raise GitHubError(
                "the GitHub CLI is not logged in (run `gh auth login` as the runner user)"
            )

    def _repo_of_checkout(self, project: ProjectConfig) -> str | None:
        return parse_repo(self._ws.origin_url(project.path))

    # ---- publishing --------------------------------------------------------------------------

    def publish(
        self,
        project: ProjectConfig | None,
        workspace: Workspace,
        repository_url: str | None,
        title: str,
        body: str,
    ) -> Delivery:
        """Pushes the task branch and opens (or reuses) its pull request. Never raises."""
        if project is None or not project.github:
            return Delivery(reason="github delivery is not enabled for this project on this runner")
        if not workspace.is_git or not workspace.branch:
            return Delivery(reason="the project is not a git repository")
        configured = parse_repo(repository_url)
        if configured is None:
            return Delivery(reason="the project has no github.com repository_url")
        if self._repo_of_checkout(project) != configured:
            return Delivery(
                reason="repository_url does not match the checkout's origin remote; not pushing"
            )
        try:
            self._authenticated(workspace.path)
            self._ws.push_branch(workspace)
            number = self._open_pr_number(configured, workspace.branch, workspace.path)
            if number is None:
                self._gh_ok(
                    "pr", "create", f"--repo={configured}", f"--head={workspace.branch}",
                    *( [f"--base={project.base_branch}"] if project.base_branch and project.base_branch != "HEAD" else []),
                    f"--title={title.replace(chr(10), ' ')[:200]}", "--body-file", "-",
                    input_text=body, cwd=workspace.path,
                )  # fmt: skip
                number = self._open_pr_number(configured, workspace.branch, workspace.path)
            if number is None:
                raise GitHubError("the pull request was created but could not be found")
            pr = self.read_pull_request(configured, number, workspace.path)
        except (GitHubError, WorkspaceError) as exc:
            log.warning("GitHub delivery skipped: %s", exc)
            return Delivery(status="error", reason=str(exc)[:300])
        return Delivery(pull_request=pr, status="published")

    def _open_pr_number(self, repo: str, branch: str, cwd: Path | None) -> int | None:
        out = self._gh_ok(
            "pr", "list", f"--repo={repo}", f"--head={branch}", "--state=open",
            "--json=number", "--limit=1", cwd=cwd,
        )  # fmt: skip
        try:
            items = json.loads(out or "[]")
        except json.JSONDecodeError:
            raise GitHubError("gh pr list returned unreadable output") from None
        return int(items[0]["number"]) if items else None

    # ---- reading -----------------------------------------------------------------------------

    def read_pull_request(self, repo: str, number: int, cwd: Path | None = None) -> dict:
        out = self._gh_ok(
            "pr", "view", str(number), f"--repo={repo}",
            "--json=number,url,headRefOid,state,reviewDecision", cwd=cwd,
        )  # fmt: skip
        try:
            data = json.loads(out)
            return {
                "number": int(data["number"]),
                "url": str(data["url"]),
                "head_sha": str(data["headRefOid"]),
                "state": str(data["state"]).lower(),
                "repo": repo,
                "review_decision": REVIEW_DECISIONS.get(str(data.get("reviewDecision") or "")),
            }
        except (ValueError, KeyError, TypeError):
            raise GitHubError("gh pr view returned unreadable output") from None

    def read_checks(self, repo: str, number: int, cwd: Path | None = None) -> list[dict]:
        """`gh pr checks` exits 8 while checks are pending and 1 on failure or when there are none,
        so the exit code is not an error signal: the JSON on stdout is."""
        proc = self._gh(
            "pr", "checks", str(number), f"--repo={repo}",
            "--json=name,state,bucket,link,workflow", cwd=cwd,
        )  # fmt: skip
        text = (proc.stdout or "").strip()
        if text:
            try:
                return normalize_checks(json.loads(text))
            except json.JSONDecodeError:
                pass
        if proc.returncode in (0, 1, 8) and "no checks reported" in (proc.stderr or "").lower():
            return []
        if proc.returncode == 0 and not text:
            return []
        raise GitHubError(f"gh pr checks failed: {(proc.stderr or '').strip()[:200]}")

    def snapshot(self, repo: str, number: int, cwd: Path | None = None) -> tuple[dict, list[dict]]:
        """The pull request and its checks, read back to back."""
        return self.read_pull_request(repo, number, cwd), self.read_checks(repo, number, cwd)

    # ---- two-way sync --------------------------------------------------------------------------

    def watch_target(self, item: dict) -> tuple[ProjectConfig, str] | None:
        """Validates a server-supplied watch item against local config. Returns (project, repo)."""
        project = self._c.projects.get(str(item.get("project_id")))
        if project is None or not project.github:
            return None
        repo = self._repo_of_checkout(project)
        number = item.get("pr_number")
        if repo is None or not isinstance(number, int):
            return None
        # The server chooses which PR to read, but never which repository: that is our origin.
        if str(item.get("pr_url", "")).lower() != f"https://github.com/{repo}/pull/{number}":
            log.warning(
                "ignoring watch item for task %s: PR is not in %s", item.get("task_id"), repo
            )
            return None
        return project, repo

    def process_watch_item(self, item: dict) -> tuple[dict, list[dict]] | None:
        """Reads (and, after approval, merges) a pull request. None means nothing to report."""
        target = self.watch_target(item)
        if target is None:
            return None
        project, repo = target
        number = int(item["pr_number"])
        try:
            if item.get("reason") == "merge":
                if not project.github_merge_on_approve:
                    return None
                key = f"{item.get('task_id')}:{item['head_sha']}"
                if key in self._remembered(MERGE_FAILED_FILE):
                    return None  # already refused for this exact commit: do not retry every cycle
                try:
                    self.merge(repo, number, str(item["head_sha"]), project.path)
                except GitHubError:
                    self._remember(MERGE_FAILED_FILE, key)
                    raise
            return self.snapshot(repo, number, project.path)
        except GitHubError as exc:
            log.warning("could not sync PR #%s: %s", number, exc)
            return None

    def _remembered(self, name: str) -> set[str]:
        try:
            return set(json.loads((self._c.state_dir / name).read_text(encoding="utf-8")))
        except (OSError, ValueError):
            return set()

    def _remember(self, name: str, key: str) -> None:
        keys = self._remembered(name) | {key}
        try:
            self._c.state_dir.mkdir(parents=True, exist_ok=True)
            (self._c.state_dir / name).write_text(json.dumps(sorted(keys)[-500:]), encoding="utf-8")
        except OSError:
            pass

    def merge(self, repo: str, number: int, head_sha: str, cwd: Path | None) -> None:
        """Merges the approved commit only: `--match-head-commit` refuses if anything was pushed since."""
        try:  # a review is nice to have; GitHub refuses it on one's own PR, which is fine
            self._gh_ok(
                "pr", "review", str(number), f"--repo={repo}", "--approve",
                "--body-file", "-", input_text="Approved in ClaudeBridge.", cwd=cwd,
            )  # fmt: skip
        except GitHubError as exc:
            log.info("approval review not posted: %s", exc)
        self._gh_ok(
            "pr", "merge", str(number), f"--repo={repo}", "--squash",
            f"--match-head-commit={head_sha}", cwd=cwd,
        )  # fmt: skip

    def post_feedback(
        self, project: ProjectConfig | None, branch: str | None, task_id: str, feedback: str
    ) -> str:
        """Mirrors a ClaudeBridge rejection onto the task's open pull request. Never raises."""
        if project is None or not project.github or not branch or not feedback.strip():
            return "skipped"
        key = hashlib.sha256(f"{task_id}\0{feedback}".encode()).hexdigest()[:20]
        if key in self._remembered(FEEDBACK_FILE):
            return "already_posted"
        repo = self._repo_of_checkout(project)
        if repo is None:
            return "skipped"
        text = f"**Changes requested in ClaudeBridge**\n\n{feedback.strip()[:4000]}"
        try:
            self._authenticated(project.path)
            number = self._open_pr_number(repo, branch, project.path)
            if number is None:
                return "no_pull_request"
            try:  # a formal review when allowed, else (own PR) a plain comment
                self._gh_ok(
                    "pr", "review", str(number), f"--repo={repo}", "--request-changes",
                    "--body-file", "-", input_text=text, cwd=project.path,
                )  # fmt: skip
            except GitHubError:
                self._gh_ok(
                    "pr", "comment", str(number), f"--repo={repo}", "--body-file", "-",
                    input_text=text, cwd=project.path,
                )  # fmt: skip
        except GitHubError as exc:
            log.warning("could not mirror the rejection to GitHub: %s", exc)
            return "error"
        self._remember(FEEDBACK_FILE, key)
        return "posted"
