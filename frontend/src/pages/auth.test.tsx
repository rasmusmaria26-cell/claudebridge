import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import App from "../App";
import { AuthProvider } from "../context/AuthContext";
import { tokenStore } from "../services/api";
import { FakeSocket, ME, SOCKET_OPTIONS, installApi, status, type Handler } from "../test/harness";

const TOKENS = { access_token: "at", refresh_token: "rt-new", token_type: "bearer", expires_in: 900 };
const dash: Record<string, Handler> = {
  "GET /overview": () => ({ agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 0, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }),
  "GET /messages": () => ({ items: [], next_cursor: null }),
  "GET /activity": () => ({ items: [], next_cursor: null }),
  "GET /agents": () => [],
};

function mount(path: string, routes: Record<string, Handler>) {
  FakeSocket.reset();
  tokenStore.access = null;
  const api = installApi({ ...dash, ...routes });
  render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <App socketOptions={SOCKET_OPTIONS} />
      </AuthProvider>
    </MemoryRouter>,
  );
  return api;
}

describe("authentication", () => {
  it("sends signed-out visitors to the sign-in screen", async () => {
    mount("/agents", {});
    expect(await screen.findByRole("form", { name: "Sign in" })).toBeInTheDocument();
  });

  it("signs in, stores only the refresh token, and lands on the dashboard", async () => {
    const api = mount("/login", { "POST /auth/login": () => TOKENS });
    await userEvent.type(await screen.findByLabelText("Email"), "ann@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(api.calls.find((c) => c.path === "/auth/login")?.body).toEqual({ email: "ann@example.com", password: "correct-horse-battery" });
    expect(localStorage.getItem("claudebridge.refresh")).toBe("rt-new");
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain('"at"'); // access token stays in memory
  });

  it("shows a clear message for wrong credentials and keeps you on the form", async () => {
    mount("/login", { "POST /auth/login": () => status(401, { error: { code: "invalid_credentials", message: "Invalid email or password" } }) });
    await userEvent.type(await screen.findByLabelText("Email"), "ann@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "wrong-password-123");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("don't match");
    expect(screen.getByRole("form", { name: "Sign in" })).toBeInTheDocument();
  });

  it("reports an unreachable server distinctly", async () => {
    const api = mount("/login", {});
    api.spy.mockRejectedValueOnce(new TypeError("Failed to fetch")); // refresh-less start: first call is login
    await userEvent.type(await screen.findByLabelText("Email"), "ann@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/can't reach the server/i);
  });

  it("creates an account and signs in", async () => {
    const api = mount("/login", { "POST /auth/signup": () => ({ user: ME.user, workspace: ME.workspaces[0] }), "POST /auth/login": () => TOKENS });
    await userEvent.click(await screen.findByRole("button", { name: "Create an account" }));
    await userEvent.type(screen.getByLabelText("Name"), "Ann");
    await userEvent.type(screen.getByLabelText("Email"), "ann@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(api.count("POST", "/auth/signup")).toBe(1);
  });

  it("explains a duplicate email", async () => {
    mount("/login", { "POST /auth/signup": () => status(409, { error: { code: "email_taken", message: "exists" } }) });
    await userEvent.click(await screen.findByRole("button", { name: "Create an account" }));
    await userEvent.type(screen.getByLabelText("Name"), "Ann");
    await userEvent.type(screen.getByLabelText("Email"), "ann@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
  });

  it("restores a session from the stored refresh token and signs out cleanly", async () => {
    localStorage.setItem("claudebridge.refresh", "rt-old");
    const api = mount("/", { "POST /auth/logout": () => status(204) });
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(api.calls.find((c) => c.path === "/auth/refresh")?.body).toEqual({ refresh_token: "rt-old" });
    await userEvent.click(screen.getAllByRole("button", { name: "Sign out" })[0]);
    expect(await screen.findByRole("form", { name: "Sign in" })).toBeInTheDocument();
    expect(localStorage.getItem("claudebridge.refresh")).toBeNull();
    expect(api.calls.find((c) => c.path === "/auth/logout")?.body).toEqual({ refresh_token: "rt2" }); // the rotated token
  });

  it("falls back to sign-in when the stored session is no longer valid", async () => {
    localStorage.setItem("claudebridge.refresh", "revoked");
    mount("/", { "POST /auth/refresh": () => status(401, { error: { code: "invalid_refresh_token", message: "no" } }) });
    expect(await screen.findByRole("form", { name: "Sign in" })).toBeInTheDocument();
  });

  it("refreshes an expired access token once and retries the request", async () => {
    localStorage.setItem("claudebridge.refresh", "rt-old");
    let first = true;
    const api = mount("/agents", {
      "GET /agents": () => {
        if (first) {
          first = false;
          return status(401, { error: { code: "unauthenticated", message: "expired" } });
        }
        return [];
      },
    });
    await waitFor(() => expect(screen.getByText("No agents yet")).toBeInTheDocument());
    expect(api.count("POST", "/auth/refresh")).toBe(2); // session restore + the single retry refresh
    expect(api.count("GET", "/agents")).toBe(2);
  });
});
