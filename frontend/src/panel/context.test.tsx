import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "../types/api";
import PanelApp from "./PanelApp";

const h = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: { request: h.request, onResync: () => () => {}, onEvent: () => () => {} },
}));

import { PanelError, type Session } from "./client";

const W1 = "11111111-1111-4111-8111-111111111111";
const session: Session = { signedIn: true, role: "member", workspaces: [{ id: W1, name: "Acme", role: "member" }], workspaceId: W1, previewManager: false, keyring: "os-keyring" };
const task = (over: Record<string, unknown> = {}): Task => ({ id: "t-1", project_id: "p-1", assigned_agent_id: null, title: "Add invoices", status: "submitted", priority: "normal", ...over }) as Task;

let tasks: Task[];
let context: () => unknown;
function setup() {
  h.request.mockImplementation(async (name: string) => {
    switch (name) {
      case "cb.session": return session;
      case "cb.queue": return { items: tasks, next_cursor: null };
      case "cb.agents": return [];
      case "cb.pulse": return { agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 0, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 };
      case "cb.context": return context();
      default: throw new PanelError("unknown_method", name);
    }
  });
}
const contextCalls = () => h.request.mock.calls.filter((c) => c[0] === "cb.context").length;
const setVisibility = (v: "visible" | "hidden") => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });

beforeEach(() => {
  h.request.mockReset();
  tasks = [task()];
  context = () => ({ repo: "Acme Platform", branch: "feat/x" });
  setVisibility("visible");
});

describe("project name on review rows", () => {
  it("shows a truncated project tag", async () => {
    tasks = [task({ project_name: "Billing v2" })];
    setup();
    render(<PanelApp />);
    const tag = await screen.findByText("Billing v2");
    expect(tag.className).toContain("truncate");
    expect(tag.className).toContain("min-w-0");
    expect(tag).toHaveAttribute("title", "Billing v2");
  });

  it("renders cleanly without a project name", async () => {
    tasks = [task({ project_name: null })];
    setup();
    render(<PanelApp />);
    expect(await screen.findByText("Add invoices")).toBeInTheDocument();
    expect(screen.queryByTestId("project-name")).toBeNull();
  });
});

describe("context badge", () => {
  it("shows repo and branch with the full text in the title", async () => {
    setup();
    render(<PanelApp />);
    const badge = await screen.findByTestId("context-badge");
    expect(badge).toHaveTextContent("Acme Platform · feat/x");
    expect(badge).toHaveAttribute("title", "Acme Platform · feat/x");
  });

  it("shows a single field when the other is null", async () => {
    context = () => ({ repo: null, branch: "main" });
    setup();
    render(<PanelApp />);
    expect(await screen.findByTestId("context-badge")).toHaveTextContent("main");
  });

  it("renders nothing when both are null", async () => {
    context = () => ({ repo: null, branch: null });
    setup();
    render(<PanelApp />);
    await waitFor(() => expect(contextCalls()).toBe(1));
    await screen.findByText("Add invoices");
    expect(screen.queryByTestId("context-badge")).toBeNull();
  });

  it("is silent when cb.context rejects", async () => {
    context = () => { throw new PanelError("action_failed", "boom"); };
    setup();
    render(<PanelApp />);
    await waitFor(() => expect(contextCalls()).toBe(1));
    await screen.findByText("Add invoices");
    expect(screen.queryByTestId("context-badge")).toBeNull();
    expect(screen.queryByText("boom")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refetches when the page becomes visible", async () => {
    setup();
    render(<PanelApp />);
    await screen.findByTestId("context-badge");
    expect(contextCalls()).toBe(1);
    context = () => ({ repo: "Other", branch: "dev" });
    setVisibility("hidden");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(contextCalls()).toBe(1);
    setVisibility("visible");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(screen.getByTestId("context-badge")).toHaveTextContent("Other · dev"));
    expect(contextCalls()).toBe(2);
  });
});
