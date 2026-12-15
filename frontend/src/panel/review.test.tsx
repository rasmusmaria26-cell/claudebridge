import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
const session = (over: Partial<Session> = {}): Session => ({
  signedIn: true, role: "member", workspaces: [{ id: W1, name: "Acme", role: "member" }], workspaceId: W1, previewManager: false, keyring: "os-keyring", ...over,
});
const task = (over: Partial<Task> = {}): Task =>
  ({ id: "t-1", project_id: "p-1", assigned_agent_id: null, title: "Add invoices", status: "submitted", priority: "normal", ...over }) as Task;

let queue: Task[];
let review: (input: any) => unknown;
function setup(s: Session = session()) {
  h.request.mockImplementation(async (name: string, input?: unknown) => {
    switch (name) {
      case "cb.session": return s;
      case "cb.queue": return { items: queue, next_cursor: null };
      case "cb.agents": return [];
      case "cb.pulse": return { agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 0, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 };
      case "cb.review": return review(input);
      default: throw new PanelError("unknown_method", name);
    }
  });
}
const reviews = () => h.request.mock.calls.filter((c) => c[0] === "cb.review");

beforeEach(() => {
  h.request.mockReset();
  queue = [task()];
  review = () => {
    queue = [];
    return {};
  };
});

describe("review actions", () => {
  it("approve sends one cb.review, removes the row and refetches", async () => {
    setup();
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: /^Approve:/ }));
    await waitFor(() => expect(screen.queryByText("Add invoices")).toBeNull());
    expect(reviews()).toEqual([["cb.review", { taskId: "t-1", action: "approve" }]]);
    await waitFor(() => expect(h.request.mock.calls.filter((c) => c[0] === "cb.queue").length).toBe(2));
  });

  it("a double click sends only one request", async () => {
    let release!: () => void;
    review = () => new Promise((r) => (release = () => ((queue = []), r({}))));
    setup();
    render(<PanelApp />);
    const btn = await screen.findByRole("button", { name: /^Approve:/ });
    await userEvent.dblClick(btn);
    expect(reviews().length).toBe(1);
    expect(btn).toBeDisabled();
    release();
    await waitFor(() => expect(screen.queryByText("Add invoices")).toBeNull());
  });

  it("reject requires a reason and sends it", async () => {
    setup();
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: /^Reject:/ }));
    await userEvent.click(screen.getByRole("button", { name: "Send rejection" }));
    expect(await screen.findByText(/reason is required/i)).toBeInTheDocument();
    expect(reviews().length).toBe(0);
    await userEvent.type(screen.getByLabelText(/why reject/i), "  missing tests ");
    await userEvent.click(screen.getByRole("button", { name: "Send rejection" }));
    await waitFor(() => expect(screen.queryByText("Add invoices")).toBeNull());
    expect(reviews()).toEqual([["cb.review", { taskId: "t-1", action: "reject", reason: "missing tests" }]]);
  });

  it("cancel closes the reject form", async () => {
    setup();
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: /^Reject:/ }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText(/why reject/i)).toBeNull();
  });

  it("Approve anyway appears only when the gate blocks, needs a reason and sends override", async () => {
    queue = [task({ ci_status: "failing" })];
    setup();
    render(<PanelApp />);
    expect(await screen.findByText(/CI checks are failing/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Approve:/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /^Approve anyway:/ }));
    await userEvent.click(screen.getByRole("button", { name: "Approve anyway" }));
    expect(await screen.findByText(/reason is required/i)).toBeInTheDocument();
    expect(reviews().length).toBe(0);
    await userEvent.type(screen.getByLabelText(/despite the gate/i), "flaky check");
    await userEvent.click(screen.getByRole("button", { name: "Approve anyway" }));
    await waitFor(() => expect(reviews().length).toBe(1));
    expect(reviews()[0][1]).toEqual({ taskId: "t-1", action: "approve", override: true, reason: "flaky check" });
  });

  it("plain Approve shows no Approve anyway when CI passes", async () => {
    queue = [task({ ci_status: "passing" })];
    setup();
    render(<PanelApp />);
    await screen.findByRole("button", { name: /^Approve:/ });
    expect(screen.queryByRole("button", { name: /Approve anyway/ })).toBeNull();
  });

  it("a failed request shows the server message and keeps the row", async () => {
    review = () => {
      throw new Error("Task is no longer in review");
    };
    setup();
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: /^Reject:/ }));
    await userEvent.type(screen.getByLabelText(/why reject/i), "nope");
    await userEvent.click(screen.getByRole("button", { name: "Send rejection" }));
    expect(await screen.findByText("Task is no longer in review")).toBeInTheDocument();
    expect(screen.getByText("Add invoices")).toBeInTheDocument();
  });

  it("a failed approve shows the message and re-enables the button", async () => {
    review = () => {
      throw new Error("Boom");
    };
    setup();
    render(<PanelApp />);
    const btn = await screen.findByRole("button", { name: /^Approve:/ });
    await userEvent.click(btn);
    expect(await screen.findByText("Boom")).toBeInTheDocument();
    expect(btn).toBeEnabled();
  });

  it("shows no action buttons to a viewer", async () => {
    setup(session({ role: "viewer" }));
    render(<PanelApp />);
    await screen.findByText("Add invoices");
    expect(screen.queryByRole("button", { name: /Approve|Reject/ })).toBeNull();
  });

  it("shows no action buttons while previewing the manager view", async () => {
    setup(session({ previewManager: true }));
    render(<PanelApp />);
    await screen.findByText("Add invoices");
    expect(screen.queryByRole("button", { name: /Approve|Reject/ })).toBeNull();
  });

  it("blocks a reason longer than 2000 characters client-side", async () => {
    setup();
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: /^Reject:/ }));
    const box = screen.getByLabelText(/why reject/i);
    await userEvent.click(box);
    await userEvent.paste("x".repeat(2001));
    await userEvent.click(screen.getByRole("button", { name: "Send rejection" }));
    expect(await screen.findByText(/under 2000/i)).toBeInTheDocument();
    expect(reviews().length).toBe(0);
  });
});
