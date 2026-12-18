import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Overview, Task } from "../types/api";
import PanelApp from "./PanelApp";

const h = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: { request: h.request, onResync: () => () => {}, onEvent: () => () => {} },
}));
import { PanelError, type Session } from "./client";

const W1 = "11111111-1111-4111-8111-111111111111";
const session = (over: Partial<Session> = {}): Session => ({
  signedIn: true,
  me: { id: "u-1", displayName: "Ann" },
  role: "viewer",
  workspaces: [{ id: W1, name: "Acme", role: "viewer" }],
  workspaceId: W1,
  previewManager: false,
  keyring: "os-keyring",
  servers: { local: "http://127.0.0.1:8010", hosted: null, current: "http://127.0.0.1:8010" },
  ...over,
});
const signedOut = (): Session => session({ signedIn: false, me: null, role: null, workspaces: [], workspaceId: null });

function setup(over: Record<string, (input?: unknown) => unknown> = {}) {
  const handlers: Record<string, (input?: unknown) => unknown> = {
    "cb.session": () => session(),
    "cb.queue": () => ({ items: [] as Task[], next_cursor: null }),
    "cb.agents": () => [] as Agent[],
    "cb.pulse": () => ({ agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 0, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }) as Overview,
    "cb.channels": () => [],
    "cb.projects": () => [],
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
const calls = (name: string) => h.request.mock.calls.filter((c) => c[0] === name);

async function openView() {
  render(<PanelApp />);
  await userEvent.click(await screen.findByRole("tab", { name: /^More/ }));
  await userEvent.click(await screen.findByRole("button", { name: /Change password \/ sign out devices/ }));
  return screen.findByRole("form", { name: "Change password" });
}
async function fill(form: HTMLElement, cur: string, next: string, conf: string) {
  await userEvent.type(within(form).getByLabelText("Current password"), cur);
  await userEvent.type(within(form).getByLabelText("New password"), next);
  await userEvent.type(within(form).getByLabelText("Confirm new password"), conf);
}

beforeEach(() => {
  h.request.mockReset();
});

describe("ORCA panel account security", () => {
  it("any role (a viewer here) can change their own password", async () => {
    setup({ "cb.changePassword": () => ({ ok: true }) });
    const form = await openView();
    await fill(form, "old-password-1", "a-new-passphrase-9", "a-new-passphrase-9");
    await userEvent.click(within(form).getByRole("button", { name: "Change password" }));
    await waitFor(() => expect(within(form).getByRole("status")).toHaveTextContent(/Password changed/));
    expect(calls("cb.changePassword")[0][1]).toEqual({ currentPassword: "old-password-1", newPassword: "a-new-passphrase-9" });
    expect(within(form).getByLabelText("Current password")).toHaveValue("");
  });

  it("validates length and confirmation before calling the worker", async () => {
    setup();
    const form = await openView();
    await fill(form, "old-password-1", "short", "other");
    expect(within(form).getByRole("button", { name: "Change password" })).toBeDisabled();
    expect(screen.getByText(/do not match/)).toBeInTheDocument();
    expect(calls("cb.changePassword")).toHaveLength(0);
  });

  it("shows the worker's error, including a 429 wait, and keeps the form", async () => {
    setup({ "cb.changePassword": () => { throw new PanelError("rate_limited", "Too many attempts. Try again in 45 seconds."); } });
    const form = await openView();
    await fill(form, "old-password-1", "a-new-passphrase-9", "a-new-passphrase-9");
    await userEvent.click(within(form).getByRole("button", { name: "Change password" }));
    await waitFor(() => expect(within(form).getByRole("alert")).toHaveTextContent("Try again in 45 seconds"));
  });

  it("sign out all devices needs confirmation, then returns to the sign-in screen", async () => {
    let out = false;
    setup({
      "cb.session": () => (out ? signedOut() : session()),
      "cb.logoutAll": () => { out = true; return signedOut(); },
    });
    await openView();
    await userEvent.click(screen.getByRole("button", { name: "Sign out all devices" }));
    const group = await screen.findByRole("group", { name: "Confirm sign out all devices" });
    expect(calls("cb.logoutAll")).toHaveLength(0);
    await userEvent.click(within(group).getByRole("button", { name: "Cancel" }));
    expect(calls("cb.logoutAll")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Sign out all devices" }));
    await userEvent.click(within(await screen.findByRole("group")).getByRole("button", { name: "Sign out everywhere" }));
    await waitFor(() => expect(calls("cb.logoutAll")).toHaveLength(1));
    expect(await screen.findByRole("button", { name: /sign in/i })).toBeInTheDocument();
  });

  it("is disabled in Preview as Manager", async () => {
    setup({ "cb.session": () => session({ role: "owner", workspaces: [{ id: W1, name: "Acme", role: "owner" }], previewManager: true }) });
    const form = await openView();
    expect(screen.getByRole("note")).toHaveTextContent(/Turn off Preview as Manager/);
    await fill(form, "old-password-1", "a-new-passphrase-9", "a-new-passphrase-9");
    expect(within(form).getByRole("button", { name: "Change password" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Sign out all devices" })).toBeDisabled();
  });
});
