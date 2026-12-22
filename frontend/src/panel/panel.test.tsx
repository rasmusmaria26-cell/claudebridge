import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Overview, Task } from "../types/api";
import PanelApp from "./PanelApp";

const h = vi.hoisted(() => ({
  request: vi.fn(),
  resync: null as null | (() => void),
  event: null as null | ((e: unknown) => void),
}));

vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: {
    request: h.request,
    onResync: (fn: () => void) => {
      h.resync = fn;
      return () => {};
    },
    onEvent: (fn: (e: unknown) => void) => {
      h.event = fn;
      return () => {};
    },
  },
}));

import { PanelError, type Session } from "./client";

const W1 = "11111111-1111-4111-8111-111111111111";
const W2 = "22222222-2222-4222-8222-222222222222";

const session = (over: Partial<Session> = {}): Session => ({
  signedIn: true,
  role: "member",
  workspaces: [{ id: W1, name: "Acme Team", role: "member" }],
  workspaceId: W1,
  previewManager: false,
  keyring: "os-keyring",
  ...over,
});

const task = (over: Partial<Task> = {}): Task =>
  ({
    id: "t-1", project_id: "p-1", assigned_agent_id: "a-1", title: "Add invoice endpoints", status: "submitted",
    priority: "normal", ...over,
  }) as Task;

const agent = (over: Partial<Agent> = {}): Agent =>
  ({
    id: "a-1", name: "alpha", role: "developer", status: "busy", runner_health: { executor: "claude" }, current_task: null, ...over,
  }) as Agent;

const pulse = (over: Partial<Overview> = {}): Overview =>
  ({
    agents: { total: 2, online: 0, busy: 1, idle: 0, error: 0, offline: 1 },
    active_projects: 1, tasks_by_status: { blocked: 2 }, running_tasks: 3, pending_approvals: 4, running_workflows: 0, messages_last_24h: 0,
    ...over,
  }) as Overview;

type Handlers = Record<string, (input?: unknown) => unknown>;
function setup(over: Handlers = {}) {
  const handlers: Handlers = {
    "cb.ping": () => ({ ok: true, signedIn: true }),
    "cb.session": () => session(),
    "cb.queue": () => ({ items: [task()], next_cursor: null }),
    "cb.tasks": () => ({ items: [task()], next_cursor: null }),
    "cb.task": () => ({ ...task(), events: [], results: [] }),
    "cb.projects": () => [{ id: "p-1", workspace_id: W1, name: "Billing v2", description: "Core billing", repository_url: null, status: "active", created_at: "2026-12-01T00:00:00Z" }],
    "cb.agents": () => [agent()],
    "cb.pulse": () => pulse(),
    "cb.approvals": () => [],
    "cb.messages": () => ({ items: [], next_cursor: null }),
    ...over,
  };
  h.request.mockImplementation(async (name: string, input?: unknown) => {
    const fn = handlers[name];
    if (!fn) throw new PanelError("unknown_method", `no handler ${name}`);
    return fn(input);
  });
  return handlers;
}
const calls = (name: string) => h.request.mock.calls.filter((c) => c[0] === name);

beforeEach(() => {
  h.request.mockReset();
  h.resync = null;
  h.event = null;
});

describe("ClaudeBridge panel", () => {
  it("shows Sign in when signed out", async () => {
    setup({ "cb.session": () => session({ signedIn: false, role: null, workspaces: [], workspaceId: null }) });
    render(<PanelApp />);
    expect(await screen.findByRole("heading", { name: /sign in/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/email/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/password/i)).toHaveAttribute("type", "password");
    expect(screen.getByLabelText(/server/i)).toBeInTheDocument();
  });

  it("shows a memory-only warning when the keyring is unavailable", async () => {
    setup({ "cb.session": () => session({ keyring: "memory-only" }) });
    render(<PanelApp />);
    expect(await screen.findByRole("note")).toHaveTextContent(/memory only/i);
  });

  it("shows no memory-only warning with an OS keyring", async () => {
    setup();
    render(<PanelApp />);
    await screen.findByText("Add invoice endpoints");
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("shows the workspace picker for several workspaces and selects one", async () => {
    const two = [
      { id: W1, name: "Acme Team", role: "member" },
      { id: W2, name: "Side Project", role: "viewer" },
    ];
    setup({
      "cb.session": () => session({ workspaces: two, workspaceId: null, role: null }),
      "cb.setWorkspace": () => session({ workspaces: two, workspaceId: W2, role: "viewer" }),
    });
    render(<PanelApp />);
    expect(await screen.findByRole("button", { name: /Acme Team/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Side Project/ }));
    expect(calls("cb.setWorkspace")[0][1]).toEqual({ workspaceId: W2 });
    await waitFor(() => expect(calls("cb.queue").length).toBeGreaterThan(0));
  });

  it("renders Live Agents with status and tool icon", async () => {
    setup({
      "cb.agents": () => [
        agent({ id: "a-1", name: "alpha", status: "busy", runner_health: { executor: "claude" } }),
        agent({ id: "a-2", name: "beta", status: "offline", runner_health: { executor: "codex" } }),
      ],
    });
    render(<PanelApp />);
    const section = await screen.findByRole("region", { name: /live agents/i });
    const alpha = (await within(section).findByText("alpha")).closest("li") as HTMLElement;
    // Offline agents are tucked away until asked for.
    expect(within(section).queryByText("beta")).toBeNull();
    await userEvent.click(within(section).getByRole("button", { name: /Offline \(1\)/ }));
    expect(within(alpha).getByText("busy")).toBeInTheDocument();
    expect(within(alpha).getByRole("img", { name: "Claude" })).toBeInTheDocument();
    const beta = within(section).getByText("beta").closest("li") as HTMLElement;
    expect(within(beta).getByText("offline")).toBeInTheDocument();
    expect(within(beta).getByRole("img", { name: "Codex" })).toBeInTheDocument();
  });

  it("renders Team Pulse counts and who is working on what", async () => {
    setup({ "cb.agents": () => [agent({ name: "alpha", current_task: { id: "t-9", title: "Refactor billing", status: "running" } })] });
    render(<PanelApp />);
    const region = await screen.findByRole("region", { name: /team pulse/i });
    await waitFor(() => expect(within(region).getByTestId("pulse-running")).toHaveTextContent("3"));
    expect(within(region).getByTestId("pulse-waiting")).toHaveTextContent("4");
    expect(within(region).getByTestId("pulse-blocked")).toHaveTextContent("2");
    expect(within(region).getByText("Waiting approval")).toBeInTheDocument();
    expect(within(region).getByText("Refactor billing")).toBeInTheDocument();
  });

  it("220px layout: a 120-character title truncates and nothing overflows horizontally", async () => {
    const long = "x".repeat(120);
    setup({ "cb.queue": () => ({ items: [task({ title: long })], next_cursor: null }) });
    render(
      <div style={{ width: 220 }}>
        <PanelApp />
      </div>,
    );
    const title = await screen.findByText(long);
    expect(title).toHaveClass("truncate", "min-w-0");
    expect(title).toHaveAttribute("title", long);
    expect(title.closest("li")).toHaveClass("min-w-0");
    const root = screen.getByTestId("panel-root");
    expect(root).toHaveClass("overflow-x-hidden", "min-w-0", "w-full");
  });

  it("shows empty states for zero tasks and zero agents", async () => {
    setup({
      "cb.queue": () => ({ items: [], next_cursor: null }),
      "cb.agents": () => [],
      "cb.pulse": () => ({ ...pulse(), running_tasks: 0, pending_approvals: 0, tasks_by_status: {} }),
    });
    render(<PanelApp />);
    const idle = await screen.findByTestId("pulse-idle");
    expect(within(idle).getByTestId("pulse-running")).toHaveTextContent("0");
    expect(within(idle).getByTestId("pulse-review")).toHaveTextContent("0");
    expect(screen.queryByRole("region", { name: /needs review/i })).toBeNull(); // no empty card
    expect(screen.getByText(/no agents registered/i)).toBeInTheDocument();
  });

  it("shows reconnecting when the worker stops answering and refetches after cb.resync", async () => {
    let alive = true;
    setup({
      "cb.ping": () => {
        if (!alive) throw new PanelError("timeout", "no answer");
        return { ok: true, signedIn: true };
      },
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); // only the ping interval; waitFor keeps real timeouts
    render(<PanelApp />);
    await screen.findByText("Add invoice endpoints");
    expect(screen.queryByText(/reconnecting/i)).toBeNull();

    alive = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(21_000);
    });
    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();
    expect(calls("cb.ping").length).toBeGreaterThan(0);

    const before = calls("cb.queue").length;
    await act(async () => {
      h.resync?.();
      await vi.advanceTimersByTimeAsync(10);
    });
    await waitFor(() => expect(calls("cb.queue").length).toBeGreaterThan(before));

    alive = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(21_000);
    });
    expect(screen.queryByText(/reconnecting/i)).toBeNull();
  });

  it("hides CI and verification pills when the task has no such fields", async () => {
    setup({
      "cb.queue": () => ({
        items: [
          task({ id: "t-1", title: "Plain task" }),
          task({ id: "t-2", title: "With checks info", ci_status: "failing" }),
        ],
        next_cursor: null,
      }),
    });
    render(<PanelApp />);
    const plain = (await screen.findByText("Plain task")).closest("li") as HTMLElement;
    expect(within(plain).queryByText(/CI|checks|verif/i)).toBeNull();
    const withCi = screen.getByText("With checks info").closest("li") as HTMLElement;
    expect(within(withCi).getByText("CI failing")).toBeInTheDocument();
  });

  it("shows project, agent and status on a review row", async () => {
    setup({ "cb.queue": () => ({ items: [task({ title: "Row task", status: "reviewing", assigned_agent_id: "a-1" })], next_cursor: null }) });
    render(<PanelApp />);
    const row = (await screen.findByText("Row task")).closest("li") as HTMLElement;
    expect(within(row).getByText("alpha")).toBeInTheDocument();
    expect(within(row).getByText("reviewing")).toBeInTheDocument();
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["Remind me", "Approve", "Reject"]); // member: a personal reminder plus review actions (see review.test.tsx)
  });

  it("signs in, clears the password field and never keeps the password", async () => {
    let signedIn = false;
    setup({
      "cb.session": () => (signedIn ? session() : session({ signedIn: false, role: null, workspaces: [], workspaceId: null })),
      "cb.login": () => {
        signedIn = true;
        return session();
      },
    });
    render(<PanelApp />);
    await userEvent.type(await screen.findByLabelText(/email/i), "ann@example.com");
    const pw = screen.getByLabelText(/password/i) as HTMLInputElement;
    await userEvent.type(pw, "hunter2-secret");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    expect(pw.value).toBe("");
    expect(calls("cb.login")[0][1]).toMatchObject({ email: "ann@example.com", password: "hunter2-secret" });
    expect(await screen.findByText("Add invoice endpoints")).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain("hunter2-secret");
  });

  it("clears the password and shows the message when sign-in fails", async () => {
    setup({
      "cb.session": () => session({ signedIn: false, role: null, workspaces: [], workspaceId: null }),
      "cb.login": () => {
        throw new PanelError("unauthenticated", "Wrong email or password");
      },
    });
    render(<PanelApp />);
    await userEvent.type(await screen.findByLabelText(/email/i), "ann@example.com");
    const pw = screen.getByLabelText(/password/i) as HTMLInputElement;
    await userEvent.type(pw, "nope");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Wrong email or password");
    expect(pw.value).toBe("");
  });

  it("shows a failed request's message with a retry that refetches", async () => {
    let fail = true;
    setup({
      "cb.queue": () => {
        if (fail) throw new PanelError("upstream_unreachable", "Cannot reach the ClaudeBridge server");
        return { items: [task({ title: "Recovered task" })], next_cursor: null };
      },
    });
    render(<PanelApp />);
    expect(await screen.findByText(/cannot reach the claudebridge server/i)).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByText("Recovered task")).toBeInTheDocument();
  });

  it("returns to Sign in when the session expired mid-use, without retrying in a loop", async () => {
    let expired = false;
    setup({
      "cb.session": () => (expired ? session({ signedIn: false, role: null, workspaces: [], workspaceId: null }) : session()),
      "cb.queue": () => {
        if (expired) throw new PanelError("action_failed", "Signed out");
        return { items: [task()], next_cursor: null };
      },
    });
    render(<PanelApp />);
    await screen.findByText("Add invoice endpoints");
    expired = true;
    await act(async () => {
      h.resync?.();
    });
    expect(await screen.findByRole("heading", { name: /sign in/i })).toBeInTheDocument();
    const n = calls("cb.queue").length;
    await new Promise((r) => setTimeout(r, 50));
    expect(calls("cb.queue").length).toBe(n);
  });

  it("switches to Tasks, opens Task Detail, and returns via Back", async () => {
    setup({
      "cb.tasks": () => ({
        items: [
          task({ id: "t-1", title: "Active invoice task", status: "running" }),
          task({ id: "t-2", title: "Failed deploy task", status: "failed" }),
        ],
        next_cursor: null,
      }),
      "cb.task": () => ({
        ...task({ id: "t-2", title: "Failed deploy task", status: "failed" }),
        description: "Deploy billing worker",
        acceptance_criteria: ["Health check green"],
        events: [],
        results: [],
      }),
      "cb.retryTask": () => task({ id: "t-2", status: "assigned" }),
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^Tasks/i }));
    expect(await screen.findByText("Active invoice task")).toBeInTheDocument();
    await userEvent.click(screen.getByText("Failed deploy task"));
    expect(await screen.findByText("Deploy billing worker")).toBeInTheDocument();
    expect(screen.getByText("Health check green")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /retry task/i }));
    expect(calls("cb.retryTask")[0][1]).toEqual({ taskId: "t-2" });
    await userEvent.click(screen.getByRole("button", { name: /back from task detail/i }));
    expect(await screen.findByText("Active invoice task")).toBeInTheDocument();
  });

  it("creates a new task from the header quick button", async () => {
    setup({ "cb.createTask": () => task({ id: "t-new", title: "Add metrics" }) });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: /^New task$/i }));
    await userEvent.type(await screen.findByLabelText(/^Title$/i), "Add metrics");
    await userEvent.click(screen.getByRole("button", { name: /create task/i }));
    await waitFor(() => expect(calls("cb.createTask").length).toBe(1));
    expect(calls("cb.createTask")[0][1]).toMatchObject({ projectId: "p-1", title: "Add metrics", priority: "normal" });
  });

  it("shows pending risky approvals and hides write controls when Preview as Manager is on", async () => {
    let preview = false;
    setup({
      "cb.approvals": () => [
        {
          id: "ap-1",
          workspace_id: W1,
          task_id: "t-1",
          requested_by_agent_id: "a-1",
          action_type: "deploy_prod",
          action_details: { env: "prod" },
          risk_level: "high",
          status: "pending",
          reviewed_by_user_id: null,
          created_at: new Date().toISOString(),
          reviewed_at: null,
        },
      ],
      "cb.decideApproval": () => ({ id: "ap-1", status: "approved" }),
      "cb.setPreview": (input) => {
        preview = !!(input as { on: boolean }).on;
        return session({ previewManager: preview });
      },
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByText(/1 risky action waiting for approval/i));
    expect(await screen.findByText("deploy_prod")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Approve action: deploy_prod/i }));
    expect(calls("cb.decideApproval")).toHaveLength(0); // one tap only asks for confirmation
    await userEvent.click(screen.getByRole("button", { name: /Confirm approve: deploy_prod/i }));
    expect(calls("cb.decideApproval")[0][1]).toEqual({ approvalId: "ap-1", decision: "approve" });

    await userEvent.click(screen.getByRole("button", { name: /back from risky approvals/i }));
    await userEvent.click(await screen.findByRole("tab", { name: /^More/i }));
    await userEvent.click(screen.getByRole("button", { name: /^Off$/i }));
    expect(calls("cb.setPreview")[0][1]).toEqual({ on: true });
    expect(screen.queryByRole("button", { name: /^New task$/i })).toBeNull();
  });

  it("switches Tasks into Kanban board view with swimlane columns and opens Task Detail from a card", async () => {
    setup({
      "cb.tasks": () => ({
        items: [
          task({ id: "t-1", title: "Queued API task", status: "pending" }),
          task({ id: "t-2", title: "Active worker task", status: "running" }),
          task({ id: "t-3", title: "Shipped UI task", status: "completed" }),
          task({ id: "t-4", title: "PR ready for review", status: "submitted" }),
        ],
        next_cursor: null,
      }),
      "cb.task": () => ({
        ...task({ id: "t-2", title: "Active worker task", status: "running" }),
        description: "Running worker spec",
        acceptance_criteria: [],
        events: [],
        results: [],
      }),
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^Tasks/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^board$/i }));

    // Action-first Kanban swimlanes show active stages at once; Completed stays collapsed when active work exists.
    const board = await screen.findByTestId("panel-kanban");
    const reviewLane = within(board).getByRole("region", { name: "Column Review" });
    const runningLane = within(board).getByRole("region", { name: "Column Running" });
    const pendingLane = within(board).getByRole("region", { name: "Column Pending" });
    const completedLane = within(board).getByRole("region", { name: "Column Completed" });

    expect(reviewLane).toHaveTextContent("PR ready for review");
    expect(runningLane).toHaveTextContent("Active worker task");
    expect(pendingLane).toHaveTextContent("Queued API task");
    expect(within(completedLane).queryByText("Shipped UI task")).toBeNull();
    // Review renders before Running and Pending.
    expect(reviewLane.compareDocumentPosition(runningLane) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Expanding a collapsed Completed swimlane reveals done tasks; clicking a stage filter focuses just that column.
    await userEvent.click(within(completedLane).getByRole("button", { name: /Completed/i }));
    expect(completedLane).toHaveTextContent("Shipped UI task");

    await userEvent.click(within(screen.getByRole("group", { name: "Kanban stages" })).getByRole("button", { name: /^Running/ }));
    expect(within(board).queryByRole("region", { name: "Column Review" })).toBeNull();
    expect(screen.getByRole("region", { name: "Column Running" })).toHaveTextContent("Active worker task");

    await userEvent.click(screen.getByRole("button", { name: "Show all stages" }));
    expect(within(board).getByRole("region", { name: "Column Review" })).toBeInTheDocument();

    await userEvent.click(within(screen.getByTestId("panel-kanban")).getByText("Active worker task"));
    expect(await screen.findByText("Running worker spec")).toBeInTheDocument();
  });

  it("auto-expands Completed and Failed swimlanes in Board view when no active work remains", async () => {
    setup({
      "cb.tasks": () => ({
        items: [
          task({ id: "t-3", title: "Shipped UI task", status: "completed" }),
          task({ id: "t-4", title: "Errored build task", status: "failed" }),
        ],
        next_cursor: null,
      }),
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^Tasks/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^board$/i }));

    const board = await screen.findByTestId("panel-kanban");
    expect(within(board).getByText("Shipped UI task")).toBeInTheDocument();
    expect(within(board).getByText("Errored build task")).toBeInTheDocument();
  });
});
