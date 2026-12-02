import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import App from "../App";
import { AuthProvider } from "../context/AuthContext";
import { tokenStore } from "../services/api";
import { FakeSocket, ME, SOCKET_OPTIONS, installApi, renderApp, status, type Handler } from "../test/harness";

const members = [
  { user_id: "u1", email: "ann@example.com", display_name: "Ann", role: "owner" },
  { user_id: "u2", email: "bob@example.com", display_name: "Bob", role: "member" },
];

const settingsRoutes: Record<string, Handler> = {
  "GET /workspaces/ws-1/members": () => members,
  "GET /agents": () => [],
  "GET /projects": () => [],
};

function mountLogin(routes: Record<string, Handler>) {
  FakeSocket.reset();
  tokenStore.access = null;
  installApi({ ...routes });
  render(
    <MemoryRouter initialEntries={["/login"]}>
      <AuthProvider>
        <App socketOptions={SOCKET_OPTIONS} />
      </AuthProvider>
    </MemoryRouter>,
  );
}

describe("login screen follows the server's sign-up policy", () => {
  it("offers sign-up by default", async () => {
    mountLogin({ "GET /auth/config": () => ({ signup_enabled: true, invite_code_required: false }) });
    expect(await screen.findByRole("button", { name: "Create an account" })).toBeInTheDocument();
  });

  it("hides sign-up when the server has closed it", async () => {
    mountLogin({ "GET /auth/config": () => ({ signup_enabled: false, invite_code_required: false }) });
    await screen.findByRole("form", { name: "Sign in" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Create an account" })).not.toBeInTheDocument());
  });

  it("asks for an invite code when required and explains a wrong one", async () => {
    let sent: any = null;
    mountLogin({
      "GET /auth/config": () => ({ signup_enabled: true, invite_code_required: true }),
      "POST /auth/signup": ({ body }) => {
        sent = body;
        return status(403, { error: { code: "invalid_invite_code", message: "A valid invite code is required" } });
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Create an account" }));
    await userEvent.type(await screen.findByLabelText("Invite code"), "nope");
    await userEvent.type(screen.getByLabelText("Name"), "Ann");
    await userEvent.type(screen.getByLabelText("Email"), "ann@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("invite code is not valid");
    expect(sent.invite_code).toBe("nope");
  });

  it("still works when the config endpoint is unreachable (server enforces the rules)", async () => {
    mountLogin({ "GET /auth/config": () => status(500, { error: { code: "x", message: "y" } }) });
    expect(await screen.findByRole("button", { name: "Create an account" })).toBeInTheDocument();
  });
});

describe("Team panel", () => {
  it("lists members with roles and lets an owner add and remove people", async () => {
    let added: any = null;
    let removed = "";
    let list = [...members];
    const { api } = await renderApp("/settings", {
      ...settingsRoutes,
      "GET /workspaces/ws-1/members": () => list,
      "POST /workspaces/ws-1/members": ({ body }) => {
        added = body;
        list = [...list, { user_id: "u3", email: body.email, display_name: "Cy", role: body.role }];
        return list[list.length - 1];
      },
      "DELETE /workspaces/ws-1/members/u2": () => {
        removed = "u2";
        list = list.filter((m) => m.user_id !== "u2");
        return status(204);
      },
    });
    const team = await screen.findByRole("list", { name: "Team members" });
    expect(within(team).getByText("Ann")).toBeInTheDocument();
    expect(within(team).getByText("owner")).toBeInTheDocument();
    expect(within(team).queryByRole("button", { name: "Remove Ann" })).not.toBeInTheDocument(); // the owner can't be removed

    const form = screen.getByRole("form", { name: "Add team member" });
    await userEvent.type(within(form).getByLabelText(/Teammate's email/), "cy@example.com");
    await userEvent.selectOptions(within(form).getByLabelText("Role"), "viewer");
    await userEvent.click(within(form).getByRole("button", { name: "Add" }));
    expect(await within(await screen.findByRole("list", { name: "Team members" })).findByText("cy@example.com")).toBeInTheDocument();
    expect(added).toEqual({ email: "cy@example.com", role: "viewer" });

    await userEvent.click(screen.getByRole("button", { name: "Remove Bob" }));
    await waitFor(() => expect(removed).toBe("u2"));
    await waitFor(() => expect(screen.queryByText("Bob")).not.toBeInTheDocument());
    expect(api.count("DELETE", "/workspaces/ws-1/members/u2")).toBe(1);
  });

  it("shows server errors when adding someone who has not signed up", async () => {
    await renderApp("/settings", {
      ...settingsRoutes,
      "POST /workspaces/ws-1/members": () => status(404, { error: { code: "not_found", message: "No account with that email. Ask them to sign up first." } }),
    });
    const form = await screen.findByRole("form", { name: "Add team member" });
    await userEvent.type(within(form).getByLabelText(/Teammate's email/), "ghost@example.com");
    await userEvent.click(within(form).getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Ask them to sign up first");
  });

  it("is read-only for plain members", async () => {
    await renderApp("/settings", {
      ...settingsRoutes,
      "GET /auth/me": () => ({ ...ME, workspaces: [{ ...ME.workspaces[0], role: "member" }] }),
    });
    await screen.findByRole("list", { name: "Team members" });
    expect(screen.queryByRole("form", { name: "Add team member" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Remove/ })).not.toBeInTheDocument();
    expect(screen.getByText(/Only workspace owners and admins/)).toBeInTheDocument();
  });

  it("explains how to connect an interactive Claude Code session over MCP", async () => {
    await renderApp("/settings", settingsRoutes);
    const snippet = await screen.findByText(/claude mcp add --transport http claudebridge/);
    expect(snippet).toHaveTextContent("/mcp");
    expect(snippet).toHaveTextContent("$CLAUDEBRIDGE_TOKEN"); // the token is referenced, never inlined
  });
});
