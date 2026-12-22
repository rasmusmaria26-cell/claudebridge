import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PanelApp from "./PanelApp";
import { OFFICIAL_HOSTED_SERVER } from "./SignIn";

const h = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: { request: h.request, onResync: () => () => {}, onEvent: () => () => {} },
}));

import { PanelError, type Session } from "./client";

const W1 = "11111111-1111-4111-8111-111111111111";
const signedOut = (over: Partial<Session> = {}): Session => ({
  signedIn: false,
  me: null,
  role: null,
  workspaces: [],
  workspaceId: null,
  previewManager: false,
  keyring: "os-keyring",
  servers: { local: "http://127.0.0.1:8010", hosted: null, current: null },
  ...over,
});
const signedIn = (): Session => ({
  ...signedOut(),
  signedIn: true,
  me: { id: "u-1", displayName: "Ada" },
  role: "owner",
  workspaces: [{ id: W1, name: "Ada's workspace", role: "owner" }],
  workspaceId: W1,
});

function setup(handlers: Record<string, (input?: unknown) => unknown> = {}, session: Session = signedOut()) {
  const table: Record<string, (input?: unknown) => unknown> = {
    "cb.session": () => session,
    "cb.authConfig": () => ({ signup_enabled: true, invite_code_required: false, unknown: false }),
    "cb.queue": () => ({ items: [], next_cursor: null }),
    "cb.agents": () => [],
    "cb.pulse": () => ({ agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 0, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }),
    "cb.channels": () => [],
    "cb.projects": () => [],
    "cb.messages": () => ({ items: [], next_cursor: null }),
    "cb.approvals": () => [],
    "cb.reminders": () => [],
    ...handlers,
  };
  h.request.mockImplementation(async (name: string, input?: unknown) => {
    const fn = table[name];
    if (!fn) throw new PanelError("unknown_method", name);
    return fn(input);
  });
}

const calls = (name: string) => h.request.mock.calls.filter((c) => c[0] === name).map((c) => c[1]);

beforeEach(() => {
  h.request.mockReset();
});

describe("panel sign-up", () => {
  it("creates an account on the local server and never echoes the password", async () => {
    let seenPassword = "";
    setup({
      "cb.signup": (input) => {
        seenPassword = (input as { password: string }).password;
        return signedIn();
      },
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: "New here? Create an account" }));
    expect(screen.getByRole("heading", { name: "Create an account" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Name"), "Ada");
    await userEvent.type(screen.getByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText(/Password/), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(screen.getByText("Ada's workspace")).toBeInTheDocument());
    expect(calls("cb.signup")).toEqual([
      { email: "ada@example.com", password: "correct-horse-battery", displayName: "Ada", serverUrl: "http://127.0.0.1:8010" },
    ]);
    expect(seenPassword).toBe("correct-horse-battery");
    expect(document.body.textContent).not.toContain("correct-horse-battery");
  });

  it("asks the server for its sign-up rules and shows the invite code field only when required", async () => {
    setup({ "cb.authConfig": () => ({ signup_enabled: true, invite_code_required: true, unknown: false }) });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: "New here? Create an account" }));
    expect(await screen.findByLabelText(/Invite code/)).toBeInTheDocument();
    expect(calls("cb.authConfig")[0]).toEqual({ serverUrl: "http://127.0.0.1:8010" });

    await userEvent.type(screen.getByLabelText("Name"), "Ada");
    await userEvent.type(screen.getByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText(/Password/), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/invite code/i);
    expect(calls("cb.signup")).toHaveLength(0);
  });

  it("shows a clear closed message and disables the button when sign-ups are off", async () => {
    setup({ "cb.authConfig": () => ({ signup_enabled: false, invite_code_required: false, unknown: false }) });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: "New here? Create an account" }));
    expect(await screen.findByText(/Sign-ups are closed on this server/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create account" })).toBeDisabled();
  });

  it("enforces 12+ characters before calling the worker", async () => {
    setup();
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: "New here? Create an account" }));
    await userEvent.type(screen.getByLabelText("Name"), "Ada");
    await userEvent.type(screen.getByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText(/Password/), "short");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/at least 12/);
    expect(calls("cb.signup")).toHaveLength(0);
  });

  it.each([
    ["email_taken", /already exists/],
    ["invalid_invite_code", /not valid/],
    ["signup_disabled", /closed on this server/],
  ])("maps %s to a friendly message", async (code, text) => {
    setup({
      "cb.signup": () => {
        throw new PanelError(code, "raw server text");
      },
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: "New here? Create an account" }));
    await userEvent.type(screen.getByLabelText("Name"), "Ada");
    await userEvent.type(screen.getByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText(/Password/), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
  });

  it("falls back to a usable form when the config call fails", async () => {
    setup({
      "cb.authConfig": () => {
        throw new PanelError("upstream_unreachable", "x");
      },
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: "New here? Create an account" }));
    expect(await screen.findByRole("button", { name: "Create account" })).toBeEnabled();
  });

  it("switches back and keeps the invite flow reachable", async () => {
    setup();
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: "New here? Create an account" }));
    await userEvent.click(screen.getByRole("button", { name: "Already have an account? Sign in" }));
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Have an invite\?/ }));
    expect(screen.getByRole("heading", { name: "Join with invite" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New here? Create an account" })).toBeNull();
  });
});

describe("hosted server preset", () => {
  it("leaves the field blank (placeholder only) until the user clicks the preset, and never uses it silently", async () => {
    setup();
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("radio", { name: "hosted" }));
    const input = screen.getByLabelText(/Hosted server/);
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("placeholder", "https://claudebridge-backend-sg.onrender.com");
    expect(OFFICIAL_HOSTED_SERVER).toBe("https://claudebridge-backend-sg.onrender.com");

    await userEvent.type(screen.getByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "pw");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/hosted server address/);
    expect(calls("cb.login")).toHaveLength(0);

    await userEvent.click(screen.getByRole("button", { name: "Use the official hosted server" }));
    expect(screen.getByLabelText(/Hosted server/)).toHaveValue(OFFICIAL_HOSTED_SERVER);
    expect(screen.queryByRole("button", { name: "Use the official hosted server" })).toBeNull();
  });

  it("re-asks the sign-up rules for the chosen server and ignores stale answers", async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    let n = 0;
    setup({
      "cb.authConfig": (input) => {
        const url = (input as { serverUrl: string }).serverUrl;
        if (url.startsWith("http://127")) {
          n++;
          return new Promise((r) => (resolveFirst = r));
        }
        return { signup_enabled: false, invite_code_required: false, unknown: false };
      },
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: "New here? Create an account" }));
    await waitFor(() => expect(n).toBe(1));
    await userEvent.click(screen.getByRole("radio", { name: "hosted" }));
    await userEvent.click(screen.getByRole("button", { name: "Use the official hosted server" }));
    expect(await screen.findByText(/Sign-ups are closed on this server/)).toBeInTheDocument();
    resolveFirst({ signup_enabled: true, invite_code_required: true, unknown: false }); // late answer for the local server
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText(/Sign-ups are closed on this server/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Invite code/)).toBeNull();
  });
});
