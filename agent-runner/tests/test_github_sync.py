"""GitHub delivery by the trusted runner. `gh` is replaced by a recording fake: no network, no real PR."""

import json
import subprocess
import uuid

import httpx
import pytest

from claude_bridge_runner.api_client import ApiClient, ApiError
from claude_bridge_runner.github_sync import GitHubSync, normalize_checks, parse_repo
from claude_bridge_runner.heartbeat import RunnerState
from claude_bridge_runner.main import Runner
from claude_bridge_runner.result_reporter import ResultReporter
from claude_bridge_runner.task_executor import TaskExecutor
from claude_bridge_runner.workspace_manager import WorkspaceManager
from tests.conftest import PROJECT_ID, make_config, read_log, run_git
from tests.test_task_executor import TASK_ID, make_claim

REPO = "acme/app"
URL = f"https://github.com/{REPO}.git"
SHA = "a" * 40


class FakeGh:
    """Stands in for subprocess.run. Routes by the `gh` subcommand and records every call."""

    def __init__(self, *, checks=None, checks_rc=0, existing_pr=None, state="OPEN",
                 authed=True, missing=False, review_ok=True, merge_ok=True, checks_err="",
                 review_decision=""):  # fmt: skip
        self.calls: list[dict] = []
        self.checks = [{"name": "build", "state": "SUCCESS", "bucket": "pass", "link": "https://ci/1",
                        "workflow": "CI"}] if checks is None else checks  # fmt: skip
        self.checks_rc, self.checks_err = checks_rc, checks_err
        self.pr = existing_pr
        self.state, self.authed, self.missing = state, authed, missing
        self.review_ok, self.merge_ok = review_ok, merge_ok
        self.review_decision = review_decision

    def __call__(self, argv, **kw):
        if self.missing:
            raise FileNotFoundError("gh")
        self.calls.append({"argv": list(argv), "input": kw.get("input"), "env": kw.get("env"),
                           "shell": kw.get("shell"), "timeout": kw.get("timeout")})  # fmt: skip
        sub = argv[1:3]
        out, rc, err = "", 0, ""
        if sub == ["auth", "status"]:
            rc = 0 if self.authed else 1
        elif sub == ["pr", "list"]:
            out = json.dumps([{"number": self.pr}] if self.pr else [])
        elif sub == ["pr", "create"]:
            self.pr = 12
            out = f"https://github.com/{REPO}/pull/12\n"
        elif sub == ["pr", "view"]:
            out = json.dumps({"number": self.pr, "url": f"https://github.com/{REPO}/pull/{self.pr}",
                              "headRefOid": SHA, "state": self.state,
                              "reviewDecision": self.review_decision})  # fmt: skip
        elif sub == ["pr", "checks"]:
            out, rc, err = json.dumps(self.checks) if self.checks != "" else "", self.checks_rc, self.checks_err  # fmt: skip
        elif sub == ["pr", "review"]:
            rc = (
                0
                if self.review_ok or "--approve" not in argv and "--request-changes" not in argv
                else 1
            )
            if not self.review_ok and ("--request-changes" in argv or "--approve" in argv):
                rc, err = 1, "Can not approve your own pull request"
        elif sub == ["pr", "merge"]:
            rc = 0 if self.merge_ok else 1
        return subprocess.CompletedProcess(argv, rc, out, err)

    def verbs(self):
        return [" ".join(c["argv"][1:3]) for c in self.calls]


def setup(root, repo, *, github=True, merge=False, origin=URL, **gh):
    if origin:
        run_git(repo, "remote", "add", "origin", origin)
    cfg = make_config(
        root,
        projects=[{"id": PROJECT_ID, "path": str(root / "repo"), "base_branch": "main",
                   "github": github, "github_merge_on_approve": merge}],
    )  # fmt: skip
    fake = FakeGh(**gh)
    ws = WorkspaceManager(cfg)
    sync = GitHubSync(cfg, ws, run=fake)
    # Pushing needs a real remote: a local bare repository stands in for GitHub's.
    return cfg, ws, sync, fake


@pytest.fixture
def bare(root):
    path = root / "origin.git"
    subprocess.run(
        ["git", "init", "--bare", "-b", "main", str(path)], check=True, capture_output=True
    )
    return path


def workspace_with_commit(cfg, ws, repo, bare):
    run_git(repo, "remote", "set-url", "--push", "origin", str(bare))
    w = ws.prepare(PROJECT_ID, TASK_ID)
    (w.path / "f.txt").write_text("x", encoding="utf-8")
    run_git(w.path, "add", "-A")
    run_git(w.path, "commit", "-m", "work")
    return w


# ---- pure helpers -------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("https://github.com/Acme/App.git", "acme/app"),
        ("https://github.com/acme/app", "acme/app"),
        ("https://github.com/acme/app/", "acme/app"),
        ("https://user@github.com/acme/app.git", "acme/app"),  # userinfo does not change the repo
        ("git@github.com:acme/app.git", "acme/app"),
        ("ssh://git@github.com/acme/app.git", "acme/app"),
        ("https://gitlab.com/acme/app.git", None),
        ("https://github.com.evil.io/acme/app.git", None),
        ("https://evil.io/github.com/acme/app", None),
        ("--upload-pack=x", None),
        ("", None),
        (None, None),
    ],
)
def test_parse_repo(url, expected):
    assert parse_repo(url) == expected


def test_checks_are_normalised_defensively():
    out = normalize_checks(
        [
            {"name": "a", "state": "SUCCESS", "bucket": "pass", "link": "javascript:x"},
            {"name": "b", "state": "FAILURE"},  # no bucket: derived from state
            {"name": "c", "state": "WHATEVER", "bucket": "mystery"},  # unknown: not proven green
            {"state": "SUCCESS"},  # no name: dropped
        ]
    )
    assert [(c["name"], c["bucket"], c["link"]) for c in out] == [
        ("a", "pass", None),
        ("b", "fail", None),
        ("c", "pending", None),
    ]
    assert normalize_checks("nope") == []


# ---- publish ------------------------------------------------------------------------------------


def test_publish_pushes_opens_a_pr_and_reads_it_back(root, repo, bare):
    cfg, ws, sync, fake = setup(root, repo)
    w = workspace_with_commit(cfg, ws, repo, bare)
    d = sync.publish(cfg.projects[PROJECT_ID], w, URL, "Add login", "body text")
    assert d.status == "published" and d.pull_request["number"] == 12
    assert d.pull_request == {"number": 12, "url": f"https://github.com/{REPO}/pull/12",
                              "head_sha": SHA, "state": "open", "repo": REPO, "review_decision": None}  # fmt: skip
    assert fake.verbs() == ["auth status", "pr list", "pr create", "pr list", "pr view"]
    pushed = run_git(bare, "rev-parse", w.branch)
    assert pushed == run_git(
        w.path, "rev-parse", "HEAD"
    )  # the task branch really reached the remote
    create = next(c for c in fake.calls if c["argv"][1:3] == ["pr", "create"])
    assert f"--repo={REPO}" in create["argv"] and f"--head={w.branch}" in create["argv"]
    assert "--title=Add login" in create["argv"] and "--base=main" in create["argv"]
    assert create["input"] == "body text"  # free text goes through stdin, not argv


def test_every_gh_call_is_hardened(root, repo, bare):
    cfg, ws, sync, fake = setup(root, repo)
    w = workspace_with_commit(cfg, ws, repo, bare)
    sync.publish(cfg.projects[PROJECT_ID], w, URL, "-t evil --web", "b")
    for c in fake.calls:
        assert c["shell"] is False and c["timeout"] and c["argv"][0] == "gh"
        assert "CLAUDEBRIDGE_AGENT_TOKEN" not in c["env"] and c["env"]["GH_PROMPT_DISABLED"] == "1"
        assert "--force" not in c["argv"] and "-f" not in c["argv"]
    create = next(c for c in fake.calls if c["argv"][1:3] == ["pr", "create"])
    assert "--title=-t evil --web" in create["argv"]  # a hostile title is one inert argument


def test_an_existing_open_pr_is_reused(root, repo, bare):
    cfg, ws, sync, fake = setup(root, repo, existing_pr=5)
    w = workspace_with_commit(cfg, ws, repo, bare)
    d = sync.publish(cfg.projects[PROJECT_ID], w, URL, "t", "b")
    assert d.pull_request["number"] == 5 and "pr create" not in fake.verbs()


def test_publish_is_a_noop_when_not_opted_in(root, repo, bare):
    cfg, ws, sync, fake = setup(root, repo, github=False)
    w = workspace_with_commit(cfg, ws, repo, bare)
    d = sync.publish(cfg.projects[PROJECT_ID], w, URL, "t", "b")
    assert d.pull_request is None and d.status == "skipped" and fake.calls == []


@pytest.mark.parametrize(
    ("repository_url", "origin", "why"),
    [
        (None, URL, "no github.com repository_url"),
        ("https://gitlab.com/acme/app.git", URL, "no github.com repository_url"),
        ("https://github.com/attacker/loot.git", URL, "does not match"),  # teammate edited it
        (URL, "https://github.com/other/app.git", "does not match"),
    ],
)
def test_nothing_is_pushed_unless_repository_url_matches_origin(
    root, repo, bare, repository_url, origin, why
):
    cfg, ws, sync, fake = setup(root, repo, origin=origin)
    w = workspace_with_commit(cfg, ws, repo, bare)
    d = sync.publish(cfg.projects[PROJECT_ID], w, repository_url, "t", "b")
    assert d.pull_request is None and why in d.reason and fake.calls == []
    assert run_git(bare, "branch", "--list") == ""  # nothing reached the remote


def test_missing_gh_is_a_graceful_noop(root, repo, bare):
    cfg, ws, sync, _ = setup(root, repo, missing=True)
    w = workspace_with_commit(cfg, ws, repo, bare)
    d = sync.publish(cfg.projects[PROJECT_ID], w, URL, "t", "b")
    assert d.pull_request is None and d.status == "error" and "not installed" in d.reason
    assert run_git(bare, "branch", "--list") == ""  # nothing is pushed without a working gh


def test_unauthenticated_gh_is_a_graceful_noop(root, repo, bare):
    cfg, ws, sync, fake = setup(root, repo, authed=False)
    w = workspace_with_commit(cfg, ws, repo, bare)
    d = sync.publish(cfg.projects[PROJECT_ID], w, URL, "t", "b")
    assert d.pull_request is None and "not logged in" in d.reason
    assert fake.verbs() == ["auth status"]


def test_a_failed_push_is_reported_not_raised(root, repo):
    cfg, ws, sync, _ = setup(root, repo)
    run_git(repo, "remote", "set-url", "--push", "origin", str(root / "does-not-exist.git"))
    w = ws.prepare(PROJECT_ID, TASK_ID)
    (w.path / "f.txt").write_text("x", encoding="utf-8")
    run_git(w.path, "add", "-A")
    run_git(w.path, "commit", "-m", "work")
    d = sync.publish(cfg.projects[PROJECT_ID], w, URL, "t", "b")
    assert d.pull_request is None and d.status == "error" and "push" in d.reason


# ---- reading checks -----------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("rc", "err", "checks", "n"),
    [
        (0, "", None, 1),
        (8, "", None, 1),
        (1, "", None, 1),
    ],  # pending/failing exit non-zero but carry JSON
)
def test_checks_exit_codes_are_not_errors(root, repo, bare, rc, err, checks, n):
    cfg, ws, sync, _ = setup(root, repo, checks_rc=rc, checks_err=err)
    assert len(sync.read_checks(REPO, 3)) == n


def test_no_checks_reported_means_an_empty_list(root, repo, bare):
    cfg, ws, sync, _ = setup(root, repo, checks="", checks_rc=1, checks_err="no checks reported on the 'x' branch")  # fmt: skip
    fake = sync._run
    assert sync.read_checks(REPO, 3) == [] and fake.calls


def test_unreadable_checks_raise_instead_of_looking_green(root, repo, bare):
    cfg, ws, sync, _ = setup(root, repo, checks="", checks_rc=4, checks_err="HTTP 502")
    from claude_bridge_runner.github_sync import GitHubError

    with pytest.raises(GitHubError):
        sync.read_checks(REPO, 3)


# ---- two-way sync -------------------------------------------------------------------------------


def item(number=12, reason="pending", url=None, project=PROJECT_ID):
    return {"task_id": TASK_ID, "project_id": project, "reason": reason, "pr_number": number,
            "pr_url": url or f"https://github.com/{REPO}/pull/{number}", "head_sha": SHA, "branch": "b"}  # fmt: skip


def test_watch_reads_the_pr_and_its_checks(root, repo):
    cfg, ws, sync, fake = setup(root, repo, existing_pr=12)
    pr, checks = sync.process_watch_item(item())
    assert pr["number"] == 12 and checks[0]["bucket"] == "pass"
    assert "pr merge" not in fake.verbs()


def test_a_server_cannot_point_the_runner_at_another_repository(root, repo):
    cfg, ws, sync, fake = setup(root, repo, existing_pr=12)
    assert sync.process_watch_item(item(url="https://github.com/attacker/loot/pull/12")) is None
    assert sync.process_watch_item(item(project=str(uuid.uuid4()))) is None
    assert fake.calls == []


def test_watch_is_ignored_for_projects_that_did_not_opt_in(root, repo):
    cfg, ws, sync, fake = setup(root, repo, github=False, existing_pr=12)
    assert sync.process_watch_item(item()) is None and fake.calls == []


def test_approved_pr_is_merged_only_when_configured(root, repo):
    cfg, ws, sync, fake = setup(root, repo, existing_pr=12, merge=False)
    assert sync.process_watch_item(item(reason="merge")) is None
    assert "pr merge" not in fake.verbs()


def test_merge_is_pinned_to_the_approved_commit(root, repo):
    cfg, ws, sync, fake = setup(root, repo, existing_pr=12, merge=True, state="MERGED")
    pr, _ = sync.process_watch_item(item(reason="merge"))
    merge = next(c for c in fake.calls if c["argv"][1:3] == ["pr", "merge"])
    assert f"--match-head-commit={SHA}" in merge["argv"] and "--squash" in merge["argv"]
    assert pr["state"] == "merged"


def test_merge_survives_a_refused_approval_review(root, repo):
    cfg, ws, sync, fake = setup(root, repo, existing_pr=12, merge=True, review_ok=False)
    assert (
        sync.process_watch_item(item(reason="merge")) is not None
    )  # own-PR approval is refused: fine
    assert "pr merge" in fake.verbs()


def test_a_refused_merge_reports_nothing_and_does_not_raise(root, repo):
    cfg, ws, sync, _ = setup(root, repo, existing_pr=12, merge=True, merge_ok=False)
    assert sync.process_watch_item(item(reason="merge")) is None


# ---- mirroring a rejection ----------------------------------------------------------------------


def test_rejection_is_posted_once_as_a_review(root, repo):
    cfg, ws, sync, fake = setup(root, repo, existing_pr=12)
    project = cfg.projects[PROJECT_ID]
    assert sync.post_feedback(project, "agent/beta/x", TASK_ID, "Please add tests") == "posted"
    review = next(c for c in fake.calls if c["argv"][1:3] == ["pr", "review"])
    assert "--request-changes" in review["argv"] and "Please add tests" in review["input"]
    assert (
        sync.post_feedback(project, "agent/beta/x", TASK_ID, "Please add tests") == "already_posted"
    )
    assert fake.verbs().count("pr review") == 1


def test_rejection_falls_back_to_a_comment_on_ones_own_pr(root, repo):
    cfg, ws, sync, fake = setup(root, repo, existing_pr=12, review_ok=False)
    assert sync.post_feedback(cfg.projects[PROJECT_ID], "b", TASK_ID, "fix it") == "posted"
    assert "pr comment" in fake.verbs()


def test_rejection_without_a_pr_or_opt_in_does_nothing(root, repo):
    cfg, ws, sync, fake = setup(root, repo)  # no open PR
    assert sync.post_feedback(cfg.projects[PROJECT_ID], "b", TASK_ID, "x") == "no_pull_request"
    cfg2, _, sync2, fake2 = setup(root, repo, github=False, origin=None)
    assert sync2.post_feedback(cfg2.projects[PROJECT_ID], "b", TASK_ID, "x") == "skipped"
    assert fake2.calls == []


# ---- end to end through the executor and the runner loop ---------------------------------------


class Harness:
    def __init__(self, cfg, gh):
        self.calls: list[tuple[str, str, dict]] = []
        self.watch_items: list[dict] = []

        def handler(req: httpx.Request):
            body = json.loads(req.content) if req.content else {}
            self.calls.append((req.method, req.url.path, body))
            if req.url.path.endswith("/runner/ci-watch"):
                return httpx.Response(200, json={"items": self.watch_items})
            return httpx.Response(200, json={"cancel_requested": False})

        self.api = ApiClient(cfg, transport=httpx.MockTransport(handler), sleep=lambda s: None)
        self.sync = GitHubSync(cfg, WorkspaceManager(cfg), run=gh)
        self.executor = TaskExecutor(cfg, self.api, RunnerState(), ResultReporter(self.api, cfg.state_dir),
                                     github=self.sync)  # fmt: skip

    def completed(self):
        return next(b for m, p, b in self.calls if p.endswith("/complete"))


def test_completion_carries_the_pr_and_claude_never_saw_gh(root, repo, bare, monkeypatch, fake_log):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "edit")
    cfg, _, _, gh = setup(root, repo)
    run_git(repo, "remote", "set-url", "--push", "origin", str(bare))
    h = Harness(cfg, gh)
    claim = make_claim(project={"name": "D", "description": "", "repository_url": URL})
    assert h.executor.execute(claim) == "success"
    body = h.completed()
    assert body["pull_request"]["number"] == 12 and body["ci_checks"] == []
    assert body["execution_metadata"]["github"] == {"status": "published"}
    assert run_git(bare, "rev-parse", body["branch"]) == body["commit_hash"]
    # Claude itself was never offered push or gh: both stay denied.
    argv = read_log(fake_log)[0]["argv"]
    denied = argv[argv.index("--disallowedTools") + 1]
    assert "Bash(gh *)" in denied and "Bash(git push *)" in denied
    allowed = argv[argv.index("--allowedTools") + 1]
    assert "gh" not in allowed.replace("Bash(git", "")


def test_a_github_failure_never_fails_the_task(root, repo, bare, monkeypatch, fake_log):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "edit")
    cfg, _, _, gh = setup(root, repo, missing=True)
    h = Harness(cfg, gh)
    claim = make_claim(project={"name": "D", "description": "", "repository_url": URL})
    assert h.executor.execute(claim) == "success"
    body = h.completed()
    assert "pull_request" not in body and body["execution_metadata"]["github"]["status"] == "error"


def test_rework_feedback_reaches_the_pr(root, repo, bare, monkeypatch, fake_log):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "edit")
    cfg, _, _, gh = setup(root, repo, existing_pr=12)
    run_git(repo, "remote", "set-url", "--push", "origin", str(bare))
    h = Harness(cfg, gh)
    claim = make_claim(project={"name": "D", "description": "", "repository_url": URL},
                       rework_feedback="Handle the empty case")  # fmt: skip
    h.executor.execute(claim)
    review = next(c for c in gh.calls if c["argv"][1:3] == ["pr", "review"])
    assert "Handle the empty case" in review["input"]


def runner_with(cfg, gh):
    h = Harness(cfg, gh)
    r = Runner(cfg, api=h.api)
    r.executor.github = h.sync
    return r, h


def test_idle_runner_reports_ci_for_watched_prs_and_throttles(root, repo):
    cfg, _, _, gh = setup(root, repo, existing_pr=12)
    r, h = runner_with(cfg, gh)
    h.watch_items = [item()]
    assert r.sync_pull_requests() == 1
    post = next(c for c in h.calls if c[0] == "POST" and c[1].endswith(f"/tasks/{TASK_ID}/ci"))
    assert post[2]["pull_request"]["number"] == 12 and post[2]["ci_checks"][0]["bucket"] == "pass"
    before = len(h.calls)
    assert r.sync_pull_requests() == 0 and len(h.calls) == before  # throttled: no extra requests


def test_runner_skips_the_watch_call_entirely_without_opt_in(root, repo):
    cfg, _, _, gh = setup(root, repo, github=False)
    r, h = runner_with(cfg, gh)
    assert r.sync_pull_requests() == 0 and h.calls == []


def test_the_github_review_decision_is_read_back(root, repo):
    cfg, ws, sync, _ = setup(root, repo, existing_pr=12, review_decision="CHANGES_REQUESTED")
    assert sync.read_pull_request(REPO, 12)["review_decision"] == "changes_requested"
    cfg2, _, sync2, _ = setup(root, repo, existing_pr=12, review_decision="", origin=None)
    assert sync2.read_pull_request(REPO, 12)["review_decision"] is None


def test_a_refused_merge_is_not_retried_for_the_same_commit(root, repo):
    cfg, ws, sync, fake = setup(root, repo, existing_pr=12, merge=True, merge_ok=False)
    assert sync.process_watch_item(item(reason="merge")) is None
    assert sync.process_watch_item(item(reason="merge")) is None
    assert fake.verbs().count("pr merge") == 1  # the second cycle made no merge attempt
    newer = {**item(reason="merge"), "head_sha": "b" * 40}
    sync.process_watch_item(newer)  # a new head commit is a new decision
    assert fake.verbs().count("pr merge") == 2


def test_one_failing_report_does_not_stop_the_rest(root, repo):
    cfg, _, _, gh = setup(root, repo, existing_pr=12)
    r, h = runner_with(cfg, gh)
    other = str(uuid.uuid4())
    h.watch_items = [{**item(), "task_id": other}, item()]
    real = h.api.report_ci

    def flaky(task_id, *a):
        if task_id == other:
            raise ApiError(409, "invalid_transition", "task went back to assigned")
        return real(task_id, *a)

    h.api.report_ci = flaky
    assert r.sync_pull_requests() == 1  # the second item was still reported
