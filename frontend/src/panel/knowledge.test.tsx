import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityItem, Agent, Decision, MemoryEntry, Overview, Project, Task } from "../types/api";
import PanelApp from "./PanelApp";

const h = vi.hoisted(() => ({
  request: vi.fn(),
}));

vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: {
    request: h.request,
    onResync: () => () => {},
    onEvent: () => () => {},
  },
}));

import { PanelError, type Session } from "./client";

const W1 = "11111111-1111-4111-8111-111111111111";
const P1 = "33333333-3333-4333-8333-333333333333";

const session = (over: Partial<Session> = {}): Session => ({
  signedIn: true,
  me: { id: "u-1", displayName: "Ann" },
  role: "member",
  workspaces: [{ id: W1, name: "Acme", role: "member" }],
  workspaceId: W1,
  previewManager: false,
  keyring: "os-keyring",
  ...over,
});

const project: Project = {
  id: P1,
  workspace_id: W1,
  name: "Billing",
  description: null,
  repository_url: null,
  status: "active",
  created_at: "2026-12-01T00:00:00Z",
};

const pulse: Overview = {
  agents: { total: 1, online: 1, busy: 0, idle: 1, error: 0, offline: 0 },
  active_projects: 1,
  tasks_by_status: {},
  running_tasks: 0,
  pending_approvals: 0,
  running_workflows: 0,
  messages_last_24h: 0,
};

function setup(over: Record<string, (input?: unknown) => unknown> = {}) {
  const handlers: Record<string, (input?: unknown) => unknown> = {
    "cb.session": () => session(),
    "cb.queue": () => ({ items: [] as Task[], next_cursor: null }),
    "cb.agents": () => [{ id: "a-1", name: "alpha", role: "dev", status: "idle" } as Agent],
    "cb.pulse": () => pulse,
    "cb.channels": () => [],
    "cb.projects": () => [project],
    "cb.messages": () => ({ items: [], next_cursor: null }),
    "cb.approvals": () => [],
    "cb.reminders": () => [],
    ...over,
  };
  h.request.mockImplementation(async (name: string, input?: unknown) => {
    const fn = handlers[name];
    if (!fn) throw new PanelError("unknown_method", `no handler ${name}`);
    return fn(input);
  });
}

beforeEach(() => {
  h.request.mockReset();
});

describe("ORCA panel shared memory & decisions", () => {
  it("searches memory, adds a note, and approves a proposed decision from More -> Memory & decisions", async () => {
    let notes: MemoryEntry[] = [
      {
        id: "m-1",
        project_id: P1,
        category: "architecture",
        title: "JWT auth layout",
        content: "Tokens use HS256 with rotating refresh families.",
        metadata: {},
        version: 1,
        is_current: true,
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
    ];
    let decisions: Decision[] = [
      {
        id: "d-1",
        project_id: P1,
        title: "Use PostgreSQL full-text search",
        description: "Avoid extra search infra for memory queries.",
        rationale: "Fast enough at team scale",
        status: "proposed",
        proposed_by_agent_id: "a-1",
        approved_by_user_id: null,
        supersedes_id: null,
        created_at: "2026-12-11T00:00:00Z",
        decided_at: null,
      },
    ];
    setup({
      "cb.memorySearch": (input) => {
        const q = ((input as { q?: string })?.q ?? "").toLowerCase();
        return notes.filter((n) => !q || n.title.toLowerCase().includes(q) || n.content.toLowerCase().includes(q));
      },
      "cb.createMemory": (input) => {
        const b = input as { projectId: string; category: MemoryEntry["category"]; title: string; content: string };
        const added: MemoryEntry = {
          id: "m-2",
          project_id: b.projectId,
          category: b.category,
          title: b.title,
          content: b.content,
          metadata: {},
          version: 1,
          is_current: true,
          created_at: "2026-12-12T00:00:00Z",
          updated_at: "2026-12-12T00:00:00Z",
        };
        notes = [added, ...notes];
        return added;
      },
      "cb.projectDecisions": () => decisions,
      "cb.decideDecision": (input) => {
        const b = input as { decisionId: string; decision: "approve" | "reject" };
        decisions = decisions.map((d) => (d.id === b.decisionId ? { ...d, status: b.decision === "approve" ? "approved" : "rejected" } : d));
        return decisions[0];
      },
    });

    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^More/ }));
    await userEvent.click(await screen.findByRole("button", { name: /Memory & decisions/ }));

    expect(await screen.findByText("JWT auth layout")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "+ Note" }));
    const form = await screen.findByRole("form", { name: "Add project memory" });
    await userEvent.type(within(form).getByLabelText("Note title"), "DB rule");
    await userEvent.type(within(form).getByLabelText("Note content"), "Always use Alembic migrations.");
    await userEvent.click(within(form).getByRole("button", { name: "Save to memory" }));
    expect(await screen.findByText("DB rule")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: /Decisions/ }));
    expect(await screen.findByText("Use PostgreSQL full-text search")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Approve decision/ }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm approve" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Approve decision/ })).not.toBeInTheDocument());
  });

});
