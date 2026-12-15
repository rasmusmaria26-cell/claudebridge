import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Host, Project } from "../types/api";
import PanelApp from "./PanelApp";

const h = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: { request: h.request, onResync: () => () => {}, onEvent: () => () => {} },
}));

import { PanelError, type Session } from "./client";

const W1 = "11111111-1111-4111-8111-111111111111";
const NOW = new Date().toISOString();

const session = (over: Partial<Session> = {}): Session => ({
  signedIn: true,
  role: "member",
  workspaces: [{ id: W1, name: "Acme", role: "member" }],
  workspaceId: W1,
  previewManager: false,
  keyring: "os-keyring",
  ...over,
});

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: "a-1",
  workspace_id: W1,
  name: "orca",
  role: "architect",
  description: null,
  capabilities: {},
  commander_id: null,
  status: "online",
  last_seen_at: NOW,
  runner_version: "0.10.0",
  runner_health: {},
  current_task: null,
  ...over,
});

const host = (over: Partial<Host> = {}): Host => ({
  id: "h-1",
  workspace_id: W1,
  owner_id: "u-1",
  name: "dev-laptop",
  status: "online",
  installed_executors: ["claude", "codex", "agy"],
  configured_project_ids: [],
  runner_version: "0.10.0",
  last_seen_at: NOW,
  created_at: NOW,
  ...over,
});

const project = (over: Partial<Project> = {}): Project => ({
  id: "p-1",
  workspace_id: W1,
  name: "Billing v2",
  description: null,
  repository_url: null,
  orchestrator_agent_id: null,
  status: "active",
  created_at: NOW,
  ...over,
});

function setup(overrides: Record<string, (input: any) => unknown> = {}) {
  h.request.mockImplementation(async (name: string, input?: unknown) => {
    if (name in overrides) return overrides[name](input);
    switch (name) {
      case "cb.session": return session();
      case "cb.ping": return { ok: true, signedIn: true };
      case "cb.context": return { repo: "Billing", branch: "main" };
      case "cb.queue": return { items: [], next_cursor: null };
      case "cb.tasks": return { items: [], next_cursor: null };
      case "cb.agents": return [agent()];
      case "cb.projects": return [project()];
      case "cb.pulse": return { agents: { total: 1, online: 1, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 1, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 };
      case "cb.approvals": return [];
      case "cb.messages": return { items: [], next_cursor: null };
      case "cb.hosts": return [host()];
      default: throw new PanelError("unknown_method", name);
    }
  });
}

beforeEach(() => {
  h.request.mockReset();
});

describe("ORCA panel multi-executor & orchestrator flows", () => {
  it("lists and registers host runners from More -> Host runners and gates viewers", async () => {
    setup({
      "cb.registerHost": (i) => ({ host: host({ id: "h-2", name: i.name, status: "offline", installed_executors: [] }), token: "cbht_panel_123" }),
      "cb.revokeHost": () => host({ status: "revoked" }),
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^More/i }));
    await userEvent.click(await screen.findByRole("button", { name: /Host runners/i }));
    expect(await screen.findByText("dev-laptop")).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Host name"), "laptop-2");
    await userEvent.click(screen.getByRole("button", { name: "Add host" }));
    expect(await screen.findByText("cbht_panel_123")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
    expect(h.request.mock.calls.filter((c) => c[0] === "cb.revokeHost")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(h.request.mock.calls.filter((c) => c[0] === "cb.revokeHost")).toHaveLength(1));
  });

  it("hides Add/Revoke host controls for viewers", async () => {
    setup({ "cb.session": () => session({ role: "viewer" }) });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^More/i }));
    await userEvent.click(await screen.findByRole("button", { name: /Host runners/i }));
    expect(await screen.findByText("dev-laptop")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add host" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke" })).not.toBeInTheDocument();
  });

  it("creates an orchestrator project and provisions sub-agents from Projects", async () => {
    setup({
      "cb.createProject": (i) => project({ id: "p-2", name: i.name, orchestrator_agent_id: i.orchestratorAgentId }),
      "cb.provisionProjectAgents": (i) => ({ project: project({ id: i.projectId, orchestrator_agent_id: i.orchestratorAgentId }), provisioned: [] }),
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^More/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^Projects/i }));
    await userEvent.click(await screen.findByRole("button", { name: "+ New project" }));
    await userEvent.type(await screen.findByLabelText("Name"), "Multi Agent UI");
    await userEvent.click(screen.getByRole("radio", { name: "Orchestrator" }));
    await userEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(h.request.mock.calls.filter((c) => c[0] === "cb.createProject")).toHaveLength(1));
    await waitFor(() => expect(h.request.mock.calls.filter((c) => c[0] === "cb.provisionProjectAgents")).toHaveLength(1));
    const prov = h.request.mock.calls.find((c) => c[0] === "cb.provisionProjectAgents")?.[1] as any;
    expect(prov.projectId).toBe("p-2");
    expect(prov.orchestratorAgentId).toBe("a-1");
    expect(prov.specs).toEqual([
      { executor: "codex", count: 1, role: "backend" },
      { executor: "agy", count: 1, role: "frontend" },
    ]);
  });
});
