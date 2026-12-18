import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import App from "../App";
import { AuthProvider } from "../context/AuthContext";
import { tokenStore } from "../services/api";
import { FakeSocket, ME, SOCKET_OPTIONS, installApi, renderApp, status, type Handler } from "../test/harness";
import type { WorkspaceInvite } from "../types/api";

const baseSettingsRoutes: Record<string, Handler> = {
  "GET /workspaces/ws-1/members": () => [
    { user_id: "u1", email: "ann@example.com", display_name: "Ann", role: "owner" },
  ],
  "GET /agents": () => [],
  "GET /projects": () => [],
};

function mountInvite(path: string, routes: Record<string, Handler>, loggedIn = false) {
  FakeSocket.reset();
  if (loggedIn) localStorage.setItem("claudebridge.refresh", "rt");
  else localStorage.removeItem("claudebridge.refresh");
  tokenStore.access = null;
  const api = installApi({
    "GET /auth/config": () => ({ signup_enabled: true, invite_code_required: false }),
    ...routes,
  });
  render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <App socketOptions={SOCKET_OPTIONS} />
      </AuthProvider>
    </MemoryRouter>,
  );
  return { api };
}

describe("Settings shareable invite links", () => {
  it("generates a shareable invite link, lists it, and revokes it", async () => {
    let createdBody: any = null;
    let invites: WorkspaceInvite[] = [
      {
        id: "inv-old",
        workspace_id: "ws-1",
        label: "Old batch",
        role: "viewer",
        allowed_domain: null,
        token_prefix: "cbwi_old1234",
        max_uses: 5,
        uses_count: 1,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        last_used_at: null,
        revoked_at: null,
        created_at: new Date().toISOString(),
        created_by_name: "Ann",
      },
    ];
    const { api } = await renderApp("/settings", {
      ...baseSettingsRoutes,
      "GET /workspaces/ws-1/invites": () => invites,
      "POST /workspaces/ws-1/invites": ({ body }) => {
        createdBody = body;
        const created = {
          id: "inv-new",
          workspace_id: "ws-1",
          label: body.label ?? null,
          role: body.role,
          allowed_domain: body.allowed_domain ?? null,
          token_prefix: "cbwi_secret0",
          max_uses: body.max_uses ?? null,
          uses_count: 0,
          expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          last_used_at: null,
          revoked_at: null,
          created_at: new Date().toISOString(),
          created_by_name: "Ann",
        };
        invites = [created, ...invites];
        return { invite: created, token: "cbwi_secret0123456789" };
      },
      "DELETE /workspaces/ws-1/invites/inv-new": () => {
        invites = invites.map((x) => (x.id === "inv-new" ? { ...x, revoked_at: new Date().toISOString() } : x));
        return status(204);
      },
    });

    const form = await screen.findByRole("form", { name: "Create invite link" });
    await userEvent.selectOptions(within(form).getByLabelText("Invite role"), "member");
    await userEvent.selectOptions(within(form).getByLabelText("Max uses"), "1");
    await userEvent.type(within(form).getByLabelText("Label (optional)"), "Frontend hire");
    await userEvent.type(within(form).getByLabelText("Domain lock (optional)"), "acme.com");
    await userEvent.click(within(form).getByRole("button", { name: "Generate link" }));

    expect(createdBody).toEqual({
      role: "member",
      expires_in_hours: 168,
      max_uses: 1,
      label: "Frontend hire",
      allowed_domain: "acme.com",
    });

    const dialog = await screen.findByRole("dialog", { name: "Shareable invite link" });
    expect(dialog).toHaveTextContent("/invite/cbwi_secret0123456789");
    await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));

    const list = await screen.findByRole("list", { name: "Invite links" });
    expect(within(list).getByText("Frontend hire")).toBeInTheDocument();
    expect(within(list).getByText("@acme.com")).toBeInTheDocument();

    await userEvent.click(within(list).getByRole("button", { name: "Revoke invite Frontend hire" }));
    await waitFor(() => expect(api.count("DELETE", "/workspaces/ws-1/invites/inv-new")).toBe(1));
    await waitFor(() => expect(within(list).queryByRole("button", { name: "Revoke invite Frontend hire" })).not.toBeInTheDocument());
  });

  it("hides shareable invite creation for plain members", async () => {
    await renderApp("/settings", {
      ...baseSettingsRoutes,
      "GET /auth/me": () => ({ ...ME, workspaces: [{ id: "ws-1", name: "Acme", role: "member" }] }),
    });
    await screen.findByRole("list", { name: "Team members" });
    expect(screen.queryByRole("form", { name: "Create invite link" })).not.toBeInTheDocument();
  });
});

describe("Invite landing page (/invite/:token)", () => {
  const OVERVIEW = {
    agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 },
    active_projects: 0,
    tasks_by_status: {},
    running_tasks: 0,
    pending_approvals: 0,
    running_workflows: 0,
    messages_last_24h: 0,
  };
  const preview = {
    workspace_name: "Acme Platform Team",
    role: "member",
    inviter_name: "Ann",
    allowed_domain: "acme.com",
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  };

  it("lets a new user create an account directly from the invite link and lands on the dashboard", async () => {
    let signupBody: any = null;
    mountInvite("/invite/cbwi_validtoken", {
      "GET /invites/cbwi_validtoken": () => preview,
      "POST /auth/signup": ({ body }) => {
        signupBody = body;
        return status(201, {
          user: { id: "u9", email: body.email, display_name: body.display_name },
          workspace: { id: "ws-9", name: "Acme Platform Team", role: "member" },
        });
      },
      "POST /auth/login": () => ({ access_token: "at9", refresh_token: "rt9", token_type: "bearer", expires_in: 900 }),
      "GET /auth/me": () => ({
        user: { id: "u9", email: "priya@acme.com", display_name: "Priya" },
        workspaces: [{ id: "ws-9", name: "Acme Platform Team", role: "member" }],
      }),
      "GET /overview": () => OVERVIEW,
      "GET /agents": () => [],
      "GET /tasks": () => ({ items: [], next_cursor: null }),
    });

    expect(await screen.findByRole("heading", { name: "Join Acme Platform Team" })).toBeInTheDocument();
    expect(screen.getByText(/Ann invited you/)).toBeInTheDocument();
    expect(screen.getByText("Requires @acme.com")).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Name"), "Priya");
    await userEvent.type(screen.getByLabelText("Email"), "priya@acme.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Create account & join" }));

    await waitFor(() => expect(signupBody?.workspace_invite_token).toBe("cbwi_validtoken"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Overview" })).toBeInTheDocument());
  });

  it("lets a signed-out existing user switch to Sign in & join", async () => {
    let accepted = false;
    mountInvite("/invite/cbwi_validtoken", {
      "GET /invites/cbwi_validtoken": () => preview,
      "POST /auth/login": () => ({ access_token: "at2", refresh_token: "rt2", token_type: "bearer", expires_in: 900 }),
      "GET /auth/me": () => ({
        ...ME,
        workspaces: accepted ? [...ME.workspaces, { id: "ws-2", name: "Acme Platform Team", role: "member" }] : ME.workspaces,
      }),
      "POST /invites/cbwi_validtoken/accept": () => {
        accepted = true;
        return { id: "ws-2", name: "Acme Platform Team", role: "member" };
      },
      "GET /overview": () => OVERVIEW,
      "GET /agents": () => [],
      "GET /tasks": () => ({ items: [], next_cursor: null }),
    });

    await userEvent.click(await screen.findByRole("button", { name: "Sign in & join" }));
    await userEvent.type(screen.getByLabelText("Email"), "ann@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in & join" }));

    await waitFor(() => expect(accepted).toBe(true));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Overview" })).toBeInTheDocument());
    expect(localStorage.getItem("claudebridge.workspace")).toBe("ws-2");
  });

  it("lets an already signed-in user accept an invite and switch to that workspace", async () => {
    let joined = false;
    const { api } = mountInvite(
      "/invite/cbwi_validtoken",
      {
        "GET /invites/cbwi_validtoken": () => preview,
        "GET /auth/me": () => ({
          ...ME,
          workspaces: joined
            ? [...ME.workspaces, { id: "ws-2", name: "Acme Platform Team", role: "member" }]
            : ME.workspaces,
        }),
        "POST /invites/cbwi_validtoken/accept": () => {
          joined = true;
          return { id: "ws-2", name: "Acme Platform Team", role: "member" };
        },
        "GET /overview": () => OVERVIEW,
        "GET /agents": () => [],
        "GET /tasks": () => ({ items: [], next_cursor: null }),
        "POST /agents/register": () => ({
          agent: {
            id: "ag-invite-1",
            workspace_id: "ws-2",
            name: "ann-claude",
            role: "developer",
            description: null,
            capabilities: {},
            commander_id: null,
            status: "offline",
            last_seen_at: null,
            runner_version: null,
            runner_health: {},
            current_task: null,
          },
          token: "cbat_web_invite_01",
        }),
      },
      true,
    );

    const btn = await screen.findByRole("button", { name: "Join Acme Platform Team" });
    await userEvent.click(btn);
    await waitFor(() => expect(api.count("POST", "/invites/cbwi_validtoken/accept")).toBe(1));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Overview" })).toBeInTheDocument());
    expect(localStorage.getItem("claudebridge.workspace")).toBe("ws-2");

    const onboardingForm = await screen.findByRole("form", { name: "Connect your agent" });
    expect(within(onboardingForm).getByLabelText("Agent name")).toHaveValue("ann-claude");
    await userEvent.click(within(onboardingForm).getByRole("button", { name: "Create my agent" }));
    expect(await screen.findByText(/Credential for ann-claude/)).toBeInTheDocument();
    expect(screen.getByText("cbat_web_invite_01")).toBeInTheDocument();
  });

  it("shows a clean unavailable state for expired or invalid invite links", async () => {
    mountInvite("/invite/cbwi_bad", {
      "GET /invites/cbwi_bad": () => status(404, { error: { code: "invite_invalid", message: "This invite link is invalid or has expired" } }),
    });
    expect(await screen.findByRole("heading", { name: "Invite link unavailable" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("invalid, revoked, or has expired");
  });
});
