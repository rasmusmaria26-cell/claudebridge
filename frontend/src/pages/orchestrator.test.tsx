import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { toolKeyOf } from "../lib/tools";
import { renderApp, type Handler } from "../test/harness";
import type { Agent, Host, Project } from "../types/api";

const NOW = new Date().toISOString();

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: "a1", workspace_id: "ws-1", name: "orca", role: "architect", description: null,
  capabilities: {}, status: "online", last_seen_at: NOW, runner_version: "0.10.0",
  runner_health: {}, current_task: null, commander_id: null, ...over,
});

const PROJECT: Project = {
  id: "p1", workspace_id: "ws-1", name: "Platform", description: null, repository_url: null,
  orchestrator_agent_id: null, status: "active", created_at: NOW,
};

const HOST: Host = {
  id: "h1", workspace_id: "ws-1", owner_id: "u1", name: "dev-laptop", status: "online",
  installed_executors: ["claude", "codex", "agy"], configured_project_ids: ["p1"],
  runner_version: "0.10.0", last_seen_at: NOW, created_at: NOW,
};

describe("toolKeyOf fallback", () => {
  it("falls back to declared executor when runner_health is empty", () => {
    expect(toolKeyOf(agent({ executor: "codex", runner_health: {} }))).toBe("codex");
    expect(toolKeyOf(agent({ executor: "agy", runner_health: {} }))).toBe("agy");
    expect(toolKeyOf(agent({ executor: "codex", runner_health: { executor: "claude" } }))).toBe("claude");
  });
});

describe("Project orchestrator mode & host runners", () => {
  it("creates an orchestrator project and provisions hosted sub-agents", async () => {
    const routes: Record<string, Handler> = {
      "GET /overview": () => ({ agents: { total: 1, online: 1, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 1, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }),
      "GET /agents": () => [agent()],
      "GET /projects": () => [PROJECT],
      "GET /messages": () => ({ items: [], next_cursor: null }),
      "GET /activity": () => ({ items: [], next_cursor: null }),
      "GET /approvals": () => [],
      "GET /projects/p1/members": () => [],
      "GET /projects/p1/context": () => ({ project: { id: "p1", name: "Platform", description: null, repository_url: null }, sections: {}, approved_decisions: [], task_counts: {} }),
      "GET /projects/p1/decisions": () => [],
      "GET /workflows": () => ({ items: [] }),
      "GET /tasks": () => ({ items: [], next_cursor: null }),
      "POST /projects": ({ body }) => ({ ...PROJECT, id: "p2", name: body.name, orchestrator_agent_id: body.orchestrator_agent_id }),
      "POST /projects/p2/provision-agents": ({ body }) => ({
        project: { ...PROJECT, id: "p2", orchestrator_agent_id: body.orchestrator_agent_id },
        provisioned: [{ agent: agent({ id: "a2", name: "sub-codex", executor: "codex", commander_id: "a1", host_id: "h1" }), hosting: "hosted", reason: "" }],
      }),
      "GET /projects/p2/members": () => [],
      "GET /projects/p2/context": () => ({ project: { id: "p2", name: "Orch App", description: null, repository_url: null }, sections: {}, approved_decisions: [], task_counts: {} }),
      "GET /projects/p2/decisions": () => [],
    };
    const { api } = await renderApp("/projects", routes);
    await userEvent.click((await screen.findAllByRole("button", { name: "New project" }))[0]);
    const form = await screen.findByRole("form", { name: "New project" });
    await userEvent.type(within(form).getByLabelText("Name"), "Orch App");
    await userEvent.click(within(form).getByRole("radio", { name: /Orchestrator \+ sub-agents/i }));
    await userEvent.click(within(form).getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(api.count("POST", "/projects")).toBe(1));
    await waitFor(() => expect(api.count("POST", "/projects/p2/provision-agents")).toBe(1));
    const provBody = api.calls.find((c) => c.path === "/projects/p2/provision-agents")?.body;
    expect(provBody.orchestrator_agent_id).toBe("a1");
    expect(provBody.specs).toEqual([
      { executor: "codex", count: 1, role: "backend" },
      { executor: "agy", count: 1, role: "frontend" },
    ]);
  });

  it("registers and lists a host runner in Settings", async () => {
    const routes: Record<string, Handler> = {
      "GET /agents": () => [agent()],
      "GET /projects": () => [],
      "GET /hosts": () => [HOST],
      "POST /hosts/register": ({ body }) => ({ host: { ...HOST, id: "h2", name: body.name, status: "offline", installed_executors: [] }, token: "cbht_secret_123" }),
    };
    await renderApp("/settings", routes);
    expect(await screen.findByText("dev-laptop")).toBeInTheDocument();
    expect(screen.getByText(/claude, codex, agy/)).toBeInTheDocument();

    const form = screen.getByRole("form", { name: "Register host runner" });
    await userEvent.type(within(form).getByLabelText("Host name"), "workstation-2");
    await userEvent.click(within(form).getByRole("button", { name: "Register host" }));
    const dialog = await screen.findByRole("dialog", { name: "Host credential for workstation-2" });
    expect(dialog.textContent).toContain("cbht_secret_123");
    expect(dialog.textContent).toContain("CLAUDEBRIDGE_HOST_TOKEN");
  });
});
