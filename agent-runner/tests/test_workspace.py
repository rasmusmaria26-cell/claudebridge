import os
import uuid

import pytest

from claude_bridge_runner.workspace_manager import WorkspaceError, WorkspaceManager
from tests.conftest import PROJECT_ID, init_repo, make_config, run_git

TASK = str(uuid.uuid4())


def test_creates_isolated_worktree_on_agent_branch(config, repo):
    ws = WorkspaceManager(config).prepare(PROJECT_ID, TASK)
    assert ws.is_git and ws.path != repo and ws.path.is_dir()
    assert ws.branch == f"agent/beta/{TASK[:12]}"
    assert run_git(ws.path, "rev-parse", "--abbrev-ref", "HEAD") == ws.branch
    assert (ws.path / "README.md").exists()
    assert ws.base_commit == run_git(repo, "rev-parse", "HEAD")


def test_users_uncommitted_work_in_main_checkout_is_untouched(config, repo):
    (repo / "wip.txt").write_text("my unsaved work\n", encoding="utf-8")
    (repo / "README.md").write_text("# edited\n", encoding="utf-8")
    ws = WorkspaceManager(config).prepare(PROJECT_ID, TASK)
    assert (repo / "wip.txt").read_text(encoding="utf-8") == "my unsaved work\n"
    assert (repo / "README.md").read_text(encoding="utf-8") == "# edited\n"
    assert not (ws.path / "wip.txt").exists()  # the task never sees the dirty state
    assert (ws.path / "README.md").read_text(encoding="utf-8") == "# demo\n"


def test_second_prepare_reuses_worktree_for_rework(config):
    mgr = WorkspaceManager(config)
    first = mgr.prepare(PROJECT_ID, TASK)
    (first.path / "a.txt").write_text("a", encoding="utf-8")
    mgr.finalize(first, "t", TASK)
    second = mgr.prepare(PROJECT_ID, TASK)
    assert second.path == first.path and (second.path / "a.txt").exists()


def test_existing_branch_without_worktree_is_resumed(config, repo):
    mgr = WorkspaceManager(config)
    first = mgr.prepare(PROJECT_ID, TASK)
    (first.path / "a.txt").write_text("a", encoding="utf-8")
    mgr.finalize(first, "t", TASK)
    run_git(repo, "worktree", "remove", "--force", str(first.path))
    again = mgr.prepare(PROJECT_ID, TASK)
    assert (again.path / "a.txt").exists()


def test_finalize_commits_changes_and_reports_commit(config):
    mgr = WorkspaceManager(config)
    ws = mgr.prepare(PROJECT_ID, TASK)
    (ws.path / "feature.txt").write_text("x", encoding="utf-8")
    final = mgr.finalize(ws, "Add feature", TASK)
    assert final.committed_by_runner and final.changed
    assert final.branch == ws.branch
    assert final.commit == run_git(ws.path, "rev-parse", "HEAD") != ws.base_commit
    assert TASK in run_git(ws.path, "log", "-1", "--format=%B")
    assert run_git(ws.path, "status", "--porcelain") == ""


def test_finalize_without_changes_reports_no_commit(config):
    mgr = WorkspaceManager(config)
    ws = mgr.prepare(PROJECT_ID, TASK)
    final = mgr.finalize(ws, "nothing", TASK)
    assert final.commit is None and not final.changed


def test_finalize_respects_commits_made_by_claude(config):
    mgr = WorkspaceManager(config)
    ws = mgr.prepare(PROJECT_ID, TASK)
    (ws.path / "x.txt").write_text("x", encoding="utf-8")
    run_git(ws.path, "add", "-A")
    run_git(ws.path, "commit", "-m", "by claude")
    final = mgr.finalize(ws, "t", TASK)
    assert not final.committed_by_runner and final.commit == run_git(ws.path, "rev-parse", "HEAD")


def test_never_merges_or_pushes(config, repo):
    mgr = WorkspaceManager(config)
    ws = mgr.prepare(PROJECT_ID, TASK)
    (ws.path / "f.txt").write_text("x", encoding="utf-8")
    mgr.finalize(ws, "t", TASK)
    assert run_git(repo, "rev-parse", "main") == ws.base_commit  # main did not move
    assert run_git(repo, "remote") == ""


def test_unknown_project_is_rejected_task_cannot_choose_a_path(config):
    mgr = WorkspaceManager(config)
    with pytest.raises(WorkspaceError, match="not configured"):
        mgr.prepare(str(uuid.uuid4()), TASK)
    with pytest.raises(WorkspaceError, match="not configured"):
        mgr.prepare("C:/Windows/System32", TASK)
    with pytest.raises(WorkspaceError, match="not configured"):
        mgr.prepare("../../etc", TASK)


def test_hostile_task_ids_cannot_escape_the_worktree_dir(config):
    mgr = WorkspaceManager(config)
    ws = mgr.prepare(PROJECT_ID, "../../../evil")
    assert config.worktrees_dir in ws.path.parents
    assert ".." not in ws.branch


def test_non_git_directory_refused_when_git_required(root):
    plain = root / "plain"
    plain.mkdir()
    cfg = make_config(root, projects=[{"id": PROJECT_ID, "path": str(plain)}])
    with pytest.raises(WorkspaceError, match="not a git repository"):
        WorkspaceManager(cfg).prepare(PROJECT_ID, TASK)
    relaxed = make_config(
        root, require_git=False, projects=[{"id": PROJECT_ID, "path": str(plain)}]
    )
    ws = WorkspaceManager(relaxed).prepare(PROJECT_ID, TASK)
    assert not ws.is_git and ws.path == plain


def test_missing_project_directory(root):
    cfg = make_config(root, projects=[{"id": PROJECT_ID, "path": str(root / "gone")}])
    with pytest.raises(WorkspaceError, match="does not exist"):
        WorkspaceManager(cfg).prepare(PROJECT_ID, TASK)


def test_subdirectory_of_a_repo_is_refused(root, repo):
    sub = repo / "sub"
    sub.mkdir()
    cfg = make_config(root, projects=[{"id": PROJECT_ID, "path": str(sub)}])
    with pytest.raises(WorkspaceError, match="root of its git repository"):
        WorkspaceManager(cfg).prepare(PROJECT_ID, TASK)


@pytest.mark.skipif(os.name == "nt", reason="symlink creation needs privileges on Windows")
def test_symlink_pointing_outside_roots_is_refused(root, tmp_path):
    outside = init_repo(tmp_path / "outside")
    link = root / "link"
    link.symlink_to(outside, target_is_directory=True)
    cfg = make_config(root, projects=[{"id": PROJECT_ID, "path": str(root / "repo")}])
    object.__setattr__(cfg.projects[PROJECT_ID], "path", link)  # simulate a swapped-in symlink
    with pytest.raises(WorkspaceError, match="outside the approved"):
        WorkspaceManager(cfg).prepare(PROJECT_ID, TASK)


def test_base_branch_is_honoured(root, repo):
    run_git(repo, "checkout", "-b", "develop")
    (repo / "dev.txt").write_text("d", encoding="utf-8")
    run_git(repo, "add", "-A")
    run_git(repo, "commit", "-m", "dev")
    run_git(repo, "checkout", "main")
    cfg = make_config(
        root, projects=[{"id": PROJECT_ID, "path": str(repo), "base_branch": "develop"}]
    )
    ws = WorkspaceManager(cfg).prepare(PROJECT_ID, TASK)
    assert (ws.path / "dev.txt").exists()


# ---- hardening: repository-controlled code must never run, credentials must never be committed ----


def test_repository_hooks_are_never_executed_by_the_runner(config, repo):
    marker = repo / "hook-ran.txt"
    hooks = repo / ".git" / "hooks"
    for name in ("pre-commit", "commit-msg", "post-commit", "post-checkout"):
        script = hooks / name
        script.write_text(f"#!/bin/sh\necho {name} >> '{marker.as_posix()}'\nexit 1\n", encoding="utf-8")
        script.chmod(0o755)
    mgr = WorkspaceManager(config)
    ws = mgr.prepare(PROJECT_ID, TASK)  # worktree add would fire post-checkout
    (ws.path / "feature.txt").write_text("x", encoding="utf-8")
    final = mgr.finalize(ws, "Add feature", TASK)  # commit would fire pre-commit (which exits 1)
    assert final.committed_by_runner and final.commit
    assert not marker.exists(), "a repository hook was executed"


def test_fsmonitor_command_in_repo_config_is_not_executed(config, repo):
    marker = repo / "fsmonitor-ran.txt"
    run_git(repo, "config", "core.fsmonitor", f"sh -c 'echo ran > {marker.as_posix()}; exit 1'")
    mgr = WorkspaceManager(config)
    ws = mgr.prepare(PROJECT_ID, TASK)
    (ws.path / "a.txt").write_text("a", encoding="utf-8")
    assert mgr.finalize(ws, "t", TASK).commit
    assert not marker.exists(), "core.fsmonitor from repository config was executed"


def test_credentials_are_never_auto_committed(config):
    mgr = WorkspaceManager(config)
    ws = mgr.prepare(PROJECT_ID, TASK)
    (ws.path / "app.py").write_text("print('ok')", encoding="utf-8")
    (ws.path / ".env").write_text("TOKEN=abc", encoding="utf-8")
    (ws.path / ".env.production").write_text("TOKEN=abc", encoding="utf-8")
    (ws.path / "server.pem").write_text("-----BEGIN PRIVATE KEY-----", encoding="utf-8")
    sub = ws.path / "deploy"
    sub.mkdir()
    (sub / "id_rsa").write_text("key", encoding="utf-8")
    (sub / "credentials.json").write_text("{}", encoding="utf-8")
    final = mgr.finalize(ws, "Add app", TASK)
    assert final.committed_by_runner
    tracked = set(run_git(ws.path, "ls-files").split())
    assert "app.py" in tracked
    assert not {".env", ".env.production", "server.pem", "deploy/id_rsa", "deploy/credentials.json"} & tracked
    assert set(final.skipped_sensitive) == {".env", ".env.production", "server.pem", "deploy/id_rsa", "deploy/credentials.json"}
    assert final.changed  # the uncommitted sensitive files are still visible as leftover work


def test_only_sensitive_changes_means_no_commit_at_all(config):
    mgr = WorkspaceManager(config)
    ws = mgr.prepare(PROJECT_ID, TASK)
    (ws.path / ".env").write_text("TOKEN=abc", encoding="utf-8")
    final = mgr.finalize(ws, "secrets only", TASK)
    assert not final.committed_by_runner and final.commit is None
    assert final.skipped_sensitive == (".env",)


def test_task_id_prefixes_that_collide_at_8_chars_get_separate_worktrees(config):
    mgr = WorkspaceManager(config)
    a = mgr.prepare(PROJECT_ID, "abcdef12-0000-4000-8000-000000000001")
    b = mgr.prepare(PROJECT_ID, "abcdef12-1111-4000-8000-000000000002")
    assert a.path != b.path and a.branch != b.branch
