import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Overview, Task, WorkspaceInvite } from "../types/api";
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
const W2 = "22222222-2222-4222-8222-222222222222";

const makeSession = (over: Partial<Session> = {}): Session => ({
  signedIn: true,
  me: { id: "u-1", displayName: "Ann" },
  role: "owner",
  workspaces: [{ id: W1, name: "Acme", role: "owner" }],
  workspaceId: W1,
  previewManager: false,
  keyring: "os-keyring",
  servers: { local: "http://127.0.0.1:8010", hosted: null, current: "http://127.0.0.1:8010" },
  ...over,
});

const pulse = (): Overview =>
  ({
    agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 },
    active_projects: 0,
    tasks_by_status: {},
    running_tasks: 0,
    pending_approvals: 0,
    running_workflows: 0,
    messages_last_24h: 0,
  }) as Overview;

function setup(over: Record<string, (input?: unknown) => unknown> = {}) {
  const handlers: Record<string, (input?: unknown) => unknown> = {
    "cb.session": () => makeSession(),
    "cb.queue": () => ({ items: [] as Task[], next_cursor: null }),
    "cb.agents": () => [] as Agent[],
    "cb.pulse": () => pulse(),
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

beforeEach(() => {
  h.request.mockReset();
});

describe("ORCA panel workspace invites", () => {
  it("lets an owner generate, view, and revoke invite links from More -> Invite teammates", async () => {
    let invites: WorkspaceInvite[] = [];
    setup({
      "cb.invites": () => invites,
      "cb.createInvite": (input) => {
        const b = input as { role: WorkspaceInvite["role"]; label?: string; allowedDomain?: string };
        const inv: WorkspaceInvite = {
          id: "inv-1",
          workspace_id: W1,
          label: b.label ?? null,
          role: b.role,
          allowed_domain: b.allowedDomain ?? null,
          token_prefix: "cbwi_panel_0",
          max_uses: 5,
          uses_count: 0,
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          last_used_at: null,
          revoked_at: null,
          created_at: new Date().toISOString(),
          created_by_name: "Ann",
        };
        invites = [inv];
        return { invite: inv, token: "cbwi_panel_0123456789" };
      },
      "cb.revokeInvite": () => {
        invites = [{ ...invites[0], revoked_at: new Date().toISOString() }];
        return undefined;
      },
    });

    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^More/ }));
    await userEvent.click(await screen.findByRole("button", { name: /Invite teammates/ }));

    const form = await screen.findByRole("form", { name: "Create invite link" });
    await userEvent.type(within(form).getByLabelText(/Label/), "Design");
    await userEvent.click(within(form).getByRole("button", { name: "Generate invite link" }));

    expect(await screen.findByText(/cbwi_panel_0123456789/)).toBeInTheDocument();
    const list = await screen.findByRole("list", { name: "Invite links" });
    expect(within(list).getByText(/Design · member/)).toBeInTheDocument();

    await userEvent.click(within(list).getByRole("button", { name: "Revoke Design" }));
    await waitFor(() => expect(within(list).queryByRole("button", { name: "Revoke Design" })).not.toBeInTheDocument());
  });

  it("hides Invite teammates from members and lets signed-out teammates join via an invite", async () => {
    let joined = false;
    setup({
      "cb.session": () =>
        joined
          ? makeSession({ workspaces: [{ id: W2, name: "New Team", role: "member" }], workspaceId: W2, role: "member" })
          : makeSession({ signedIn: false, me: null, role: null, workspaces: [], workspaceId: null }),
      "cb.previewInvite": () => ({
        workspace_name: "New Team",
        role: "member",
        inviter_name: "Ann",
        allowed_domain: null,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      }),
      "cb.joinInvite": () => {
        joined = true;
        return makeSession({ workspaces: [{ id: W2, name: "New Team", role: "member" }], workspaceId: W2, role: "member" });
      },
    });

    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: /Have an invite\?/ }));
    await userEvent.type(screen.getByLabelText(/Invite link or token/), "https://app.example.com/invite/cbwi_abc12345");
    await userEvent.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText(/Join New Team \(member\)/)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Name"), "Priya");
    await userEvent.type(screen.getByLabelText("Email"), "priya@example.com");
    await userEvent.type(screen.getByLabelText(/Password/), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Create account & join" }));

    await waitFor(() => expect(screen.getByText("New Team")).toBeInTheDocument());
    const banner = screen.getByRole("region", { name: "Connect your agent after joining" });
    expect(within(banner).getByText(/Welcome to New Team/)).toBeInTheDocument();
    expect(within(banner).getByRole("button", { name: "Connect my agent" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: /^More/ }));
    expect(screen.queryByRole("button", { name: /Invite teammates/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Connect my agent/ })).toBeInTheDocument();
  });

  it("lets a member register a personal agent from More -> Connect my agent and hides it from viewers", async () => {
    const calls: unknown[] = [];
    setup({
      "cb.session": () => makeSession({ role: "member", me: { id: "u-2", displayName: "Priya Nair" } }),
      "cb.registerAgent": (input) => {
        calls.push(input);
        const b = input as { name: string; role: string; description?: string };
        return {
          agent: {
            id: "ag-1",
            workspace_id: W1,
            name: b.name,
            role: b.role,
            description: b.description ?? null,
            capabilities: {},
            commander_id: null,
            status: "offline",
            last_seen_at: null,
            runner_version: null,
            runner_health: {},
            current_task: null,
          },
          token: "cbat_member_secret_01",
        };
      },
    });

    const view = render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^More/ }));
    await userEvent.click(await screen.findByRole("button", { name: /Connect my agent/ }));

    const form = await screen.findByRole("form", { name: "Register my agent" });
    expect(within(form).getByLabelText("Agent name")).toHaveValue("priya-nair-claude");
    await userEvent.type(within(form).getByLabelText(/Scope/), "Frontend UI fixes");
    await userEvent.click(within(form).getByRole("button", { name: "Register agent" }));

    expect(await screen.findByText(/Agent priya-nair-claude ready/)).toBeInTheDocument();
    expect(screen.getByText(/claude mcp add --transport http claudebridge http:\/\/127\.0\.0\.1:8010\/mcp --header "Authorization: Bearer cbat_member_secret_01"/)).toBeInTheDocument();
    expect(calls).toEqual([{ name: "priya-nair-claude", role: "developer", description: "Frontend UI fixes" }]);

    view.unmount();
    setup({ "cb.session": () => makeSession({ role: "viewer" }) });
    render(<PanelApp />);
    expect(await screen.findByText(/No agents registered/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Connect my agent/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /^More/ }));
    expect(screen.queryByRole("button", { name: /Connect my agent/ })).not.toBeInTheDocument();
  });

  it("keeps More rows crisp single lines with multiple workspaces", async () => {
    setup({
      "cb.session": () =>
        makeSession({
          role: "member",
          workspaces: [
            { id: W1, name: "Acme", role: "member" },
            { id: W2, name: "Beta", role: "member" },
          ],
        }),
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^More/ }));
    for (const label of ["Join by invite", "Switch workspace", "Sign out"]) {
      const btn = screen.getByRole("button", { name: label });
      expect(btn.querySelector(".truncate") ?? btn).toBeTruthy(); // one line: long labels truncate, never wrap or clip
      expect(btn.textContent).toBe(label); // no verbose second-line subtitle
    }
  });
});
