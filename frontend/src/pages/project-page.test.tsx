import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderApp, type Handler } from "../test/harness";
import type { Agent, Decision, Task } from "../types/api";

const NOW = new Date().toISOString();

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: "a1", workspace_id: "ws-1", name: "alpha", role: "backend", description: null,
  capabilities: {}, status: "online", last_seen_at: NOW, runner_version: "0.1.0",
  runner_health: {}, current_task: null, ...over,
});

const task = (over: Partial<Task> = {}): Task => ({
  id: "t1", project_id: "p1", created_by_agent_id: "a1", created_by_user_id: null, assigned_agent_id: "a1",
  parent_task_id: null, title: "Build login", description: "", acceptance_criteria: [],
  priority: "normal", status: "pending", retry_count: 0, max_retries: 0, timeout_seconds: 1800, max_turns: 20,
  max_budget_usd: null, dependencies: [], created_at: NOW, updated_at: NOW, started_at: null, completed_at: null, ...over,
});

const decision = (over: Partial<Decision> = {}): Decision => ({
  id: "d1", project_id: "p1", title: "Use Postgres", description: "ACID", rationale: null, status: "approved",
  proposed_by_agent_id: "a1", approved_by_user_id: "u1", supersedes_id: null, created_at: NOW, decided_at: NOW, ...over,
});

const PROJECT = { id: "p1", workspace_id: "ws-1", name: "HR system", description: "Payroll and leave", repository_url: null, status: "active", created_at: NOW };

const base: Record<string, Handler> = {
  "GET /overview": () => ({ agents: { total: 1, online: 1, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 1, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }),
  "GET /agents": () => [agent()],
  "GET /projects": () => [PROJECT],
  "GET /messages": () => ({ items: [], next_cursor: null }),
  "GET /activity": () => ({ items: [], next_cursor: null }),
  "GET /approvals": () => [],
  "GET /projects/p1/members": () => [{ agent: agent(), permissions: { can_review: true } }],
  "GET /projects/p1/context": () => ({ project: { id: "p1", name: "HR system", description: null, repository_url: null }, sections: {}, approved_decisions: [], task_counts: {} }),
  "GET /workflows": () => ({ items: [] }),
  "GET /tasks": () => ({ items: [], next_cursor: null }),
  "GET /projects/p1/decisions": () => [],
};
const withRoutes = (r: Record<string, Handler>) => ({ ...base, ...r });

describe("Project page organisation", () => {
  it("opens on a short overview and keeps the long lists behind tabs", async () => {
    await renderApp("/projects/p1", withRoutes({
      "GET /tasks": () => ({ items: [task()], next_cursor: null }),
      "GET /projects/p1/decisions": () => [decision({ title: "Use Postgres" })],
    }));
    expect(await screen.findByRole("tab", { name: "Overview", selected: true })).toBeInTheDocument();
    expect(await screen.findByText("Participating agents")).toBeInTheDocument();
    expect(screen.queryByText("Build login")).not.toBeInTheDocument();
    expect(screen.queryByText("Use Postgres")).not.toBeInTheDocument();
    expect(screen.queryByText("Workflows")).not.toBeInTheDocument(); // no empty "No workflows" panel
  });

  it("flags decisions that wait for approval, in the tab and on the overview", async () => {
    await renderApp("/projects/p1", withRoutes({
      "GET /projects/p1/decisions": () => [decision({ id: "d2", title: "Draft idea", status: "proposed" }), decision()],
    }));
    const tab = await screen.findByRole("tab", { name: /Decisions/ });
    await within(tab).findByText("1");
    expect(await screen.findByText("1 decision waiting for approval")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "1 decision waiting for approval" }));
    expect(await screen.findByText("Waiting for your approval (1)")).toBeInTheDocument();
    expect(screen.getByText("Draft idea")).toBeInTheDocument();
  });

  it("puts replaced and rejected decisions behind a fold", async () => {
    await renderApp("/projects/p1", withRoutes({
      "GET /projects/p1/decisions": () => [
        decision({ id: "d1", title: "Current choice" }),
        decision({ id: "d2", title: "Old choice", status: "superseded" }),
        decision({ id: "d3", title: "Turned down", status: "rejected" }),
      ],
    }));
    await userEvent.click(await screen.findByRole("tab", { name: /Decisions/ }));
    expect(await screen.findByText("Current choice")).toBeInTheDocument();
    expect(screen.queryByText("Old choice")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Replaced or rejected \(2\)/ }));
    expect(screen.getByText("Old choice")).toBeInTheDocument();
    expect(screen.getByText("Turned down")).toBeInTheDocument();
  });

  it("collapses long decision text and expands it on request", async () => {
    const long = "word ".repeat(120).trim();
    await renderApp("/projects/p1", withRoutes({
      "GET /projects/p1/decisions": () => [decision({ description: long })],
    }));
    await userEvent.click(await screen.findByRole("tab", { name: /Decisions/ }));
    const more = await screen.findByRole("button", { name: "Show more" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(more);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  });

  it("no longer offers a Propose decision form, since only agents can propose", async () => {
    await renderApp("/projects/p1", withRoutes({ "GET /projects/p1/decisions": () => [decision()] }));
    await userEvent.click(await screen.findByRole("tab", { name: /Decisions/ }));
    await screen.findByText("Use Postgres");
    expect(screen.queryByRole("button", { name: "Propose decision" })).not.toBeInTheDocument();
    expect(screen.getByText(/record_decision/)).toBeInTheDocument();
  });

  it("lists open tasks first and folds completed ones", async () => {
    await renderApp("/projects/p1", withRoutes({
      "GET /tasks": () => ({
        items: [
          task({ id: "t1", title: "Finished work", status: "completed" }),
          task({ id: "t2", title: "Open work", status: "running" }),
        ],
        next_cursor: null,
      }),
    }));
    await userEvent.click(await screen.findByRole("tab", { name: /Tasks/ }));
    expect(await screen.findByText("Open work")).toBeInTheDocument();
    expect(screen.queryByText("Finished work")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Completed \(1\)/ }));
    expect(screen.getByText("Finished work")).toBeInTheDocument();
  });

  it("shows the branch an agent is working on beside the task it is running", async () => {
    await renderApp("/projects/p1", withRoutes({
      "GET /agents": () => [agent({ status: "busy", current_task: { id: "t2", title: "Open work", status: "running" },
        runner_health: { runner_state: "executing", executor: "codex", current_branch: "agent/alpha/t2" } })],
      "GET /tasks": () => ({
        items: [task({ id: "t2", title: "Open work", status: "running" }), task({ id: "t3", title: "Idle work", status: "pending" })],
        next_cursor: null,
      }),
    }));
    await userEvent.click(await screen.findByRole("tab", { name: /Tasks/ }));
    expect(await screen.findByText(/agent\/alpha\/t2/)).toBeInTheDocument();
    expect(screen.getAllByText(/⎇/)).toHaveLength(1); // only the running task has a branch
  });

  it("warns about failed tasks but not about tasks that merely wait on a dependency", async () => {
    await renderApp("/projects/p1", withRoutes({
      "GET /tasks": () => ({ items: [task({ status: "failed" }), task({ id: "t2", title: "Waiting", status: "blocked" })], next_cursor: null }),
    }));
    expect(await screen.findByText("1 task failed")).toBeInTheDocument();
  });

  it("shows progress as numbers and bars on the overview, and the dependency flow on the tasks tab", async () => {
    const tasks = {
      items: [
        task({ id: "t1", title: "Data files", status: "completed", created_at: "2026-12-01T00:00:00Z" }),
        task({ id: "t2", title: "Rules", status: "blocked", dependencies: ["t1"], created_at: "2026-12-02T00:00:00Z" }),
        task({ id: "t3", title: "Skill", status: "pending", dependencies: ["t2"], assigned_agent_id: null, created_at: "2026-12-03T00:00:00Z" }),
      ],
      next_cursor: null,
    };
    await renderApp("/projects/p1", withRoutes({ "GET /tasks": () => tasks }));
    expect(await screen.findByRole("img", { name: /Tasks by status\. completed: 1, pending: 1, blocked: 1/ })).toBeInTheDocument();
    expect(screen.getByText("tasks completed")).toBeInTheDocument();
    const load = screen.getByRole("list", { name: "Open tasks per agent" });
    expect(within(load).getByText("alpha")).toBeInTheDocument();
    expect(within(load).getByText("Unassigned")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Tasks/ }));
    expect(await screen.findByRole("img", { name: /3 tasks in 3 steps, 2 dependencies/ })).toBeInTheDocument();
    expect(screen.getByLabelText("T2 Rules, blocked, alpha")).toBeInTheDocument();
  });

  it("draws a lane per commander with a row per agent, showing role and tool", async () => {
    const lead = agent({ id: "a1", name: "boss", role: "orchestrator", runner_health: { executor: "claude" } });
    const painter = agent({ id: "a2", name: "painter", role: "frontend", capabilities: { commander: "boss" }, runner_health: { executor: "agy" } });
    const scout = agent({ id: "a4", name: "scout", role: "research", capabilities: { commander: "boss" }, runner_health: { executor: "codex" } });
    const other = agent({ id: "a3", name: "rival", role: "backend", runner_health: { executor: "claude" } });
    const tasks = { items: [
      task({ id: "t1", title: "Data", assigned_agent_id: "a1", created_at: "2026-12-01T00:00:00Z" }),
      task({ id: "t2", title: "Screen", assigned_agent_id: "a2", dependencies: ["t1"], created_at: "2026-12-02T00:00:00Z" }),
      task({ id: "t4", title: "Standards", assigned_agent_id: "a4", created_at: "2026-12-02T12:00:00Z" }),
      task({ id: "t3", title: "Review", assigned_agent_id: "a3", dependencies: ["t2"], created_at: "2026-12-03T00:00:00Z" }),
    ], next_cursor: null };
    await renderApp("/projects/p1", withRoutes({ "GET /agents": () => [lead, painter, scout, other], "GET /tasks": () => tasks }));
    await userEvent.click(await screen.findByRole("tab", { name: /Tasks/ }));
    expect(await screen.findByTestId("lane-boss")).toHaveTextContent("boss's unit");
    expect(screen.getByTestId("lane-rival")).toHaveTextContent("rival's unit");
    expect(screen.queryByTestId("lane-painter")).not.toBeInTheDocument(); // a sub-agent is not its own lane
    expect(screen.getByTestId("row-boss")).toHaveTextContent(/COMMANDER · orchestrator/);
    expect(screen.getByTestId("row-painter")).toHaveTextContent("frontend");
    expect(screen.getByTestId("row-scout")).toHaveTextContent("research");
    expect(within(screen.getByTestId("row-painter")).getByTestId("tool-agy")).toBeInTheDocument();
    expect(within(screen.getByTestId("row-scout")).getByTestId("tool-codex")).toBeInTheDocument();
    expect(screen.getByLabelText("T2 Screen, pending, painter")).toBeInTheDocument();
    const dashed = [...document.querySelectorAll("figure path[stroke-dasharray]")];
    expect(dashed).toHaveLength(1); // only t2 -> t3 crosses between units
    const legend = screen.getByRole("list", { name: "Tools" });
    expect(within(legend).getByText("Antigravity")).toBeInTheDocument();
    expect(within(legend).getByText("Codex")).toBeInTheDocument();
    expect(within(legend).getByText("Claude")).toBeInTheDocument();
  });

  it("summarises decisions in a bar on the Decisions tab", async () => {
    await renderApp("/projects/p1", withRoutes({
      "GET /projects/p1/decisions": () => [decision(), decision({ id: "d2", status: "proposed" }), decision({ id: "d3", status: "superseded" })],
    }));
    await userEvent.click(await screen.findByRole("tab", { name: /Decisions/ }));
    expect(await screen.findByRole("img", { name: /Decisions by state\. In effect: 1, Waiting for approval: 1, Replaced or rejected: 1/ })).toBeInTheDocument();
  });
});
