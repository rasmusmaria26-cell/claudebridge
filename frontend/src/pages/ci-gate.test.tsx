import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderApp, type Handler } from "../test/harness";
import type { Agent, CiCheck, CiStatus, Task, TaskDetail } from "../types/api";

const NOW = new Date().toISOString();
const PR = { number: 7, url: "https://github.com/acme/app/pull/7", state: "open" as const, repo: "acme/app" };

const beta: Agent = {
  id: "a2", workspace_id: "ws-1", name: "beta", role: "frontend", description: null, capabilities: {}, status: "online",
  last_seen_at: NOW, runner_version: "0.1.0", runner_health: {}, current_task: null, commander_id: null,
};
const task = (over: Partial<Task> = {}): Task => ({
  id: "t3", project_id: "p1", created_by_agent_id: "a1", created_by_user_id: null, assigned_agent_id: "a2", parent_task_id: null,
  title: "Add tests", description: "", acceptance_criteria: [], priority: "normal", status: "submitted", retry_count: 0, max_retries: 1,
  timeout_seconds: 1800, max_turns: 20, max_budget_usd: null, dependencies: [], created_at: NOW, updated_at: NOW, started_at: null,
  completed_at: null, ...over,
});
const check = (name: string, bucket: CiCheck["bucket"]): CiCheck => ({ name, state: bucket.toUpperCase(), bucket, link: "https://ci.example/run/1", workflow: "CI" });

const base: Record<string, Handler> = {
  "GET /overview": () => ({ agents: { total: 1, online: 1, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 1, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }),
  "GET /agents": () => [beta],
  "GET /projects": () => [{ id: "p1", workspace_id: "ws-1", name: "Demo", description: null, repository_url: null, status: "active", created_at: NOW }],
  "GET /approvals": () => [],
};

function detail(ci: CiStatus | null, checks: CiCheck[], extra: Partial<TaskDetail["results"][number]> = {}): TaskDetail {
  return {
    ...task({ pull_request: ci ? PR : null, ci_status: ci }), events: [],
    results: [{
      id: "r1", task_id: "t3", agent_id: "a2", result_summary: "Added tests", artifacts: [], git_branch: "agent/beta/x", git_commit: "abc1234def5",
      test_results: { passed: 12, summary: "all green" }, execution_metadata: {}, submitted_at: NOW,
      pull_request: ci ? PR : null, ci_checks: checks, ci_checked_at: ci && ci !== "unknown" ? NOW : null, ci_status: ci, ...extra,
    }],
  };
}

async function openDrawer(routes: Record<string, Handler>, listed: Task = task()) {
  const utils = await renderApp("/tasks", { ...base, "GET /tasks": () => ({ items: [listed], next_cursor: null }), ...routes });
  await userEvent.click(await screen.findByTestId("task-Add tests"));
  const drawer = await screen.findByRole("dialog", { name: "Task" });
  await within(drawer).findByText("Added tests");
  return { ...utils, drawer };
}

describe("pull request on the task board", () => {
  it("shows the PR number and CI state on the card, with no link nested inside the card button", async () => {
    await renderApp("/tasks", { ...base, "GET /tasks": () => ({ items: [task({ pull_request: PR, ci_status: "failing" })], next_cursor: null }) });
    const card = await screen.findByTestId("task-Add tests");
    expect(within(card).getByText("PR #7 ↗")).toBeInTheDocument();
    expect(within(card).getByText("CI failing")).toBeInTheDocument();
    expect(card.querySelector("a")).toBeNull(); // an <a> inside a <button> is invalid; the badge is a role=link span
  });

  it("shows nothing extra for a task that has no pull request", async () => {
    await renderApp("/tasks", { ...base, "GET /tasks": () => ({ items: [task()], next_cursor: null }) });
    const card = await screen.findByTestId("task-Add tests");
    expect(within(card).queryByText(/PR #/)).not.toBeInTheDocument();
  });
});

describe("task drawer: PR, CI evidence and the approve gate", () => {
  it("links to the PR and lists CI checks apart from the agent's self-reported tests", async () => {
    const { drawer } = await openDrawer({ "GET /tasks/t3": () => detail("passing", [check("build", "pass"), check("lint", "skipping")]) });
    const link = within(drawer).getByRole("link", { name: "PR #7 ↗" });
    expect(link).toHaveAttribute("href", PR.url);
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
    expect(within(drawer).getByText("CI passing")).toBeInTheDocument();
    const checks = within(drawer).getByRole("list", { name: "CI checks from GitHub" });
    expect(within(checks).getByText("build")).toBeInTheDocument();
    expect(within(checks).getByText("passed")).toBeInTheDocument();
    expect(within(checks).getByText("skipped")).toBeInTheDocument();
    expect(within(drawer).getByText(/Agent's own test report \(self-reported, not verified\)/)).toBeInTheDocument();
  });

  it("does not render a non-https PR link as a link", async () => {
    const bad = { ...PR, url: "javascript:alert(1)" };
    const { drawer } = await openDrawer({ "GET /tasks/t3": () => ({ ...detail("passing", [check("build", "pass")]), results: [{ ...detail("passing", []).results[0], pull_request: bad }] }) });
    expect(within(drawer).queryByRole("link", { name: /PR #7/ })).not.toBeInTheDocument();
    expect(within(drawer).getByText("PR #7")).toBeInTheDocument();
  });

  it("enables Approve when CI passes, and sends no override", async () => {
    const { drawer, api } = await openDrawer({
      "GET /tasks/t3": () => detail("passing", [check("build", "pass")]),
      "POST /tasks/t3/review": () => task({ status: "completed" }),
    });
    expect(within(drawer).queryByTestId("ci-gate")).not.toBeInTheDocument();
    const approve = within(drawer).getByRole("button", { name: "Approve" });
    expect(approve).toBeEnabled();
    await userEvent.click(approve);
    await waitFor(() => expect(api.calls.some((c) => c.path === "/tasks/t3/review")).toBe(true));
    expect(api.calls.find((c) => c.path === "/tasks/t3/review")?.body).toEqual({ action: "approve" });
  });

  it.each<[CiStatus, CiCheck[], RegExp]>([
    ["failing", [check("build", "fail")], /CI checks are failing/],
    ["pending", [check("build", "pending")], /still running/],
    ["unknown", [], /not been read from GitHub/],
    ["no_checks", [], /no CI checks/],
    ["stale", [check("build", "pass")], /not the commit that was submitted/],
    ["closed", [check("build", "pass")], /closed without being merged/],
  ])("blocks Approve and explains why when CI is %s", async (ci, checks, why) => {
    const { drawer } = await openDrawer({ "GET /tasks/t3": () => detail(ci, checks) });
    expect(within(drawer).getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(within(drawer).getByTestId("ci-gate")).toHaveTextContent(why);
    expect(within(drawer).getByRole("button", { name: "Approve anyway" })).toBeDisabled(); // needs a reason
  });

  it("lets a human approve anyway only with a reason, and sends the override flag", async () => {
    const { drawer, api } = await openDrawer({
      "GET /tasks/t3": () => detail("failing", [check("build", "fail")]),
      "POST /tasks/t3/review": () => task({ status: "completed" }),
    });
    const anyway = within(drawer).getByRole("button", { name: "Approve anyway" });
    expect(anyway).toBeDisabled();
    await userEvent.type(within(drawer).getByLabelText(/Reason/), "flaky job, checked by hand");
    expect(anyway).toBeEnabled();
    await userEvent.click(anyway);
    await waitFor(() => expect(api.calls.find((c) => c.path === "/tasks/t3/review")).toBeTruthy());
    expect(api.calls.find((c) => c.path === "/tasks/t3/review")?.body).toEqual({ action: "approve", reason: "flaky job, checked by hand", override: true });
  });

  it("requests a CI refresh and shows that the runner has been asked", async () => {
    let requested = false;
    const { drawer, api } = await openDrawer({
      "GET /tasks/t3": () => detail("pending", [check("build", "pending")], requested ? { ci_refresh_requested_at: NOW } : {}),
      "POST /tasks/t3/ci/refresh": () => { requested = true; return {}; },
    });
    await userEvent.click(within(drawer).getByRole("button", { name: "Refresh checks" }));
    await waitFor(() => expect(api.calls.some((c) => c.method === "POST" && c.path === "/tasks/t3/ci/refresh")).toBe(true));
    expect(await within(drawer).findByRole("button", { name: "Refresh requested…" })).toBeDisabled();
  });

  it("shows the server's gate message when approval is refused", async () => {
    const { drawer } = await openDrawer({
      "GET /tasks/t3": () => detail("passing", [check("build", "pass")]),
      "POST /tasks/t3/review": () => ({ __status: 409, body: { error: { code: "ci_gate_blocked", message: "Cannot approve: CI checks are still running." } } }),
    });
    await userEvent.click(within(drawer).getByRole("button", { name: "Approve" }));
    expect(await within(drawer).findByRole("alert")).toHaveTextContent("CI checks are still running");
  });

  it("offers Refresh checks only while the task is in review", async () => {
    const done = task({ status: "completed" });
    const { drawer } = await openDrawer({ "GET /tasks/t3": () => ({ ...detail("passing", [check("build", "pass")]), status: "completed" }) }, done);
    expect(within(drawer).getByText("CI checks (reported by GitHub)")).toBeInTheDocument();
    expect(within(drawer).queryByRole("button", { name: "Refresh checks" })).not.toBeInTheDocument();
  });

  it("shows what reviewers decided on GitHub without treating it as an approval", async () => {
    const d = detail("passing", [check("build", "pass")]);
    d.results[0].pull_request = { ...PR, review_decision: "changes_requested" };
    const { drawer } = await openDrawer({ "GET /tasks/t3": () => d });
    expect(within(drawer).getByText("GitHub review: changes requested")).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "Approve" })).toBeEnabled(); // ClaudeBridge decides, not GitHub
  });

  it("leaves tasks without a pull request exactly as before", async () => {
    const plain: TaskDetail = { ...task(), events: [], results: [{ id: "r1", task_id: "t3", agent_id: "a2", result_summary: "Added tests", artifacts: [], git_branch: "b", git_commit: "abc1234def5", test_results: {}, execution_metadata: {}, submitted_at: NOW }] };
    const { drawer } = await openDrawer({ "GET /tasks/t3": () => plain });
    expect(within(drawer).getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(within(drawer).queryByText(/CI checks/)).not.toBeInTheDocument();
  });
});
