import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { AuthProvider } from "../context/AuthContext";
import { buildLoopbackUrl, redirector } from "../lib/pairing";
import { safeNextPath } from "../lib/safeNext";
import { tokenStore } from "../services/api";
import { FakeSocket, SOCKET_OPTIONS, installApi, renderApp, status, type Handler } from "../test/harness";

const TOKENS = { access_token: "at", refresh_token: "rt-new", token_type: "bearer", expires_in: 900 };

function lookupBody(over: Record<string, unknown> = {}, clientOver: Record<string, unknown> = {}) {
  return {
    user_code: "ABCD-EFGH",
    status: "pending",
    client: {
      client_name: "ann-pc",
      os: "windows",
      runner_version: "0.4.0",
      requested_host_name: "ann-laptop",
      ip: "203.0.113.7",
      created_at: new Date(Date.now() - 120_000).toISOString(),
      ...clientOver,
    },
    loopback_port: 51234,
    hosts: [],
    ...over,
  };
}

const base: Record<string, Handler> = { "GET /hosts": () => [] };
const PATH = "/pair?code=ABCD-EFGH";

afterEach(() => vi.restoreAllMocks());

describe("PairPage states", () => {
  it("looks up, then shows the review with the code and context", async () => {
    await renderApp(PATH, { ...base, "GET /hosts/pair/lookup": () => lookupBody() });
    expect(await screen.findByLabelText("Verification code")).toHaveTextContent("ABCD-EFGH");
    expect(screen.getByText(/Only approve if this code matches/)).toBeInTheDocument();
    const ctx = screen.getByLabelText("Request details");
    expect(ctx).toHaveTextContent("ann-pc");
    expect(ctx).toHaveTextContent("0.4.0");
    expect(ctx).toHaveTextContent("203.0.113.7");
    expect(ctx).toHaveTextContent("2 minutes ago");
    expect(screen.getByLabelText("Host name")).toHaveValue("ann-laptop");
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("shows not-found for an unknown or expired code", async () => {
    await renderApp(PATH, { ...base, "GET /hosts/pair/lookup": () => status(404, { error: { code: "pair_not_found", message: "nope" } }) });
    expect(await screen.findByText(/This code was not found/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });

  it("treats a non-pending lookup as not found", async () => {
    await renderApp(PATH, { ...base, "GET /hosts/pair/lookup": () => lookupBody({ status: "approved" }) });
    expect(await screen.findByText(/This code was not found/)).toBeInTheDocument();
  });

  it("shows a code entry form when no code is in the URL", async () => {
    const { api } = await renderApp("/pair", base);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Code from the runner"), "wxyz-1234");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(api.calls.some((c) => c.path === "/hosts/pair/lookup")).toBe(true));
    expect(api.calls.find((c) => c.path === "/hosts/pair/lookup")).toBeDefined();
  });

  it("shows the server message for a lookup failure", async () => {
    await renderApp(PATH, { ...base, "GET /hosts/pair/lookup": () => status(429, { error: { code: "rate_limited", message: "Slow down, try later" } }) });
    expect(await screen.findByRole("alert")).toHaveTextContent("Slow down, try later");
  });

  it("denies explicitly and shows the denied state", async () => {
    const { api } = await renderApp(PATH, { ...base, "GET /hosts/pair/lookup": () => lookupBody(), "POST /hosts/pair/deny": () => ({ status: "denied" }) });
    await userEvent.click(await screen.findByRole("button", { name: "Deny" }));
    expect(await screen.findByText("Request denied")).toBeInTheDocument();
    expect(api.calls.find((c) => c.path === "/hosts/pair/deny")?.body).toEqual({ user_code: "ABCD-EFGH" });
  });

  it("never approves or denies on its own", async () => {
    const { api } = await renderApp(PATH, { ...base, "GET /hosts/pair/lookup": () => lookupBody() });
    await screen.findByLabelText("Verification code");
    expect(api.calls.filter((c) => c.method === "POST" && c.path.startsWith("/hosts/pair"))).toHaveLength(0);
  });

  it("approves with loopback: sends the right body and hands off to the runner fragment URL", async () => {
    const go = vi.spyOn(redirector, "go").mockImplementation(() => undefined);
    const { api } = await renderApp(PATH, {
      ...base,
      "GET /hosts/pair/lookup": () => lookupBody(),
      "POST /hosts/pair/approve": () => ({ status: "approved", bind_token: "tok/+=&x y" }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/Return to the runner window; you can close this tab/)).toBeInTheDocument();
    expect(api.calls.find((c) => c.path === "/hosts/pair/approve")?.body).toEqual({ user_code: "ABCD-EFGH", workspace_id: "ws-1", host_name: "ann-laptop" });
    expect(go).toHaveBeenCalledTimes(1);
    expect(go).toHaveBeenCalledWith(`http://127.0.0.1:51234/approved#bind=${encodeURIComponent("tok/+=&x y")}`);
  });

  it("does not redirect when the server returns no bind token or an out-of-range port", async () => {
    const go = vi.spyOn(redirector, "go").mockImplementation(() => undefined);
    await renderApp(PATH, {
      ...base,
      "GET /hosts/pair/lookup": () => lookupBody({ loopback_port: 80 }),
      "POST /hosts/pair/approve": () => ({ status: "approved", bind_token: "t" }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/Return to the runner window/)).toBeInTheDocument();
    expect(go).not.toHaveBeenCalled();
  });

  it("lets the user fix a name_taken conflict", async () => {
    let n = 0;
    const { api } = await renderApp(PATH, {
      ...base,
      "GET /hosts/pair/lookup": () => lookupBody({ loopback_port: null }),
      "POST /hosts/pair/approve": () => (++n === 1 ? status(409, { error: { code: "name_taken", message: "taken" } }) : { status: "approved", bind_token: null }),
    });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Type the code to confirm"), "abcdefgh");
    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/already in use/);
    const input = screen.getByLabelText("Host name");
    await user.clear(input);
    await user.type(input, "ann-laptop-2");
    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/Return to the runner window/)).toBeInTheDocument();
    expect(api.calls.filter((c) => c.path === "/hosts/pair/approve")[1].body.host_name).toBe("ann-laptop-2");
  });

  it("shows other approve errors with the server message", async () => {
    await renderApp(PATH, {
      ...base,
      "GET /hosts/pair/lookup": () => lookupBody(),
      "POST /hosts/pair/approve": () => status(403, { error: { code: "forbidden", message: "Viewers cannot pair computers" } }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Viewers cannot pair computers");
  });
});

describe("PairPage safety", () => {
  it("renders hostile server text as text, not markup", async () => {
    const evil = "<img src=x onerror=alert(1)>";
    const { container } = await renderApp(PATH, {
      ...base,
      "GET /hosts/pair/lookup": () => lookupBody({}, { client_name: evil, os: evil, ip: evil, requested_host_name: evil }),
    });
    const ctx = await screen.findByLabelText("Request details");
    expect(within(ctx).getAllByText(evil).length).toBeGreaterThan(0);
    expect(container.querySelector("img")).toBeNull();
  });

  it("requires typing the code when there is no loopback port", async () => {
    await renderApp(PATH, { ...base, "GET /hosts/pair/lookup": () => lookupBody({ loopback_port: null }) });
    const user = userEvent.setup();
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(screen.getByText(/Approve only a code shown on your own screen/)).toBeInTheDocument();
    expect(approve).toBeDisabled();
    const typed = screen.getByLabelText("Type the code to confirm");
    await user.type(typed, "ABCD-EFGX");
    expect(approve).toBeDisabled();
    await user.clear(typed);
    await user.type(typed, "abcd-efgh");
    expect(approve).toBeEnabled();
  });

  it("disables Approve until a host name is present", async () => {
    await renderApp(PATH, { ...base, "GET /hosts/pair/lookup": () => lookupBody({}, { requested_host_name: null }) });
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(approve).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Host name"), "box");
    expect(approve).toBeEnabled();
  });

  it("offers Replace for a same-name host and sends replace_host_id", async () => {
    vi.spyOn(redirector, "go").mockImplementation(() => undefined);
    const { api } = await renderApp(PATH, {
      ...base,
      "GET /hosts/pair/lookup": () => lookupBody({ hosts: [{ id: "h9", workspace_id: "ws-1", name: "ann-laptop" }, { id: "h8", workspace_id: "ws-2", name: "other" }] }),
      "POST /hosts/pair/approve": () => ({ status: "approved", bind_token: "b" }),
    });
    const box = await screen.findByRole("checkbox", { name: /Replace existing host .ann-laptop./ });
    expect(box).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await screen.findByText(/Return to the runner window/);
    expect(api.calls.find((c) => c.path === "/hosts/pair/approve")?.body).toEqual({ user_code: "ABCD-EFGH", workspace_id: "ws-1", host_name: "ann-laptop", replace_host_id: "h9" });
  });

  it("omits replace_host_id when the choice is unchecked, and no Replace without a name match", async () => {
    vi.spyOn(redirector, "go").mockImplementation(() => undefined);
    const { api } = await renderApp(PATH, {
      ...base,
      "GET /hosts/pair/lookup": () => lookupBody({ hosts: [{ id: "h9", workspace_id: "ws-1", name: "ann-laptop" }] }),
      "POST /hosts/pair/approve": () => ({ status: "approved", bind_token: "b" }),
    });
    await userEvent.click(await screen.findByRole("checkbox", { name: /Replace existing host/ }));
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await screen.findByText(/Return to the runner window/);
    expect(api.calls.find((c) => c.path === "/hosts/pair/approve")?.body).not.toHaveProperty("replace_host_id");
  });
});

describe("buildLoopbackUrl", () => {
  it("builds only from an integer port in 1024..65535", () => {
    expect(buildLoopbackUrl(1024, "t")).toBe("http://127.0.0.1:1024/approved#bind=t");
    expect(buildLoopbackUrl(65535, "t")).toBe("http://127.0.0.1:65535/approved#bind=t");
    for (const bad of [80, 1023, 65536, 70000, "8080abc", "8080", null, undefined, 8080.5, NaN, Infinity]) {
      expect(buildLoopbackUrl(bad, "t")).toBeNull();
    }
  });
  it("requires a token and fragment-encodes it", () => {
    expect(buildLoopbackUrl(5000, null)).toBeNull();
    expect(buildLoopbackUrl(5000, "")).toBeNull();
    expect(buildLoopbackUrl(5000, "a#b&c=d/e")).toBe("http://127.0.0.1:5000/approved#bind=a%23b%26c%3Dd%2Fe");
  });
});

describe("login return-to", () => {
  it("accepts same-origin relative paths", () => {
    expect(safeNextPath("/pair?code=AB")).toBe("/pair?code=AB");
    expect(safeNextPath("/invite")).toBe("/invite");
  });
  it("rejects everything else", () => {
    for (const bad of ["//evil.com", "https://evil.com", "/\\evil.com", "javascript:alert(1)", "", null, undefined, "evil.com", "/%5Cevil.com", "/\nfoo"]) {
      expect(safeNextPath(bad as string | null)).toBe("/");
    }
  });

  function mount(path: string, routes: Record<string, Handler>) {
    FakeSocket.reset();
    tokenStore.access = null;
    localStorage.clear();
    installApi({ "GET /hosts": () => [], "GET /overview": () => ({ agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 0, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }), "GET /messages": () => ({ items: [], next_cursor: null }), "GET /activity": () => ({ items: [], next_cursor: null }), "GET /agents": () => [], "POST /auth/login": () => TOKENS, ...routes });
    render(
      <MemoryRouter initialEntries={[path]}>
        <AuthProvider>
          <App socketOptions={SOCKET_OPTIONS} />
        </AuthProvider>
      </MemoryRouter>,
    );
  }
  async function signIn() {
    await userEvent.type(await screen.findByLabelText("Email"), "ann@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct-horse-battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
  }

  it("sends an anonymous visitor of /pair through login and back to the pairing page", async () => {
    mount("/pair?code=ABCD-EFGH", { "GET /hosts/pair/lookup": () => lookupBody() });
    await signIn();
    expect(await screen.findByLabelText("Verification code")).toHaveTextContent("ABCD-EFGH");
  });

  it("ignores a hostile next and lands on the overview", async () => {
    mount("/login?next=%2F%2Fevil.com", {});
    await signIn();
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
  });
});

describe("Settings: add a computer", () => {
  it("opens /pair with the typed code and keeps manual registration under a collapsed Advanced disclosure", async () => {
    const { api } = await renderApp("/settings", {
      "GET /workspaces/ws-1/members": () => [],
      "GET /agents": () => [],
      "GET /projects": () => [],
      "GET /workspaces/ws-1/invites": () => [],
      "GET /hosts": () => [],
      "GET /hosts/pair/lookup": () => lookupBody(),
    });
    const details = (await screen.findByText("Advanced: register a token manually")).closest("details")!;
    expect(details.open).toBe(false);
    const card = screen.getByRole("form", { name: "Add a computer" });
    await userEvent.type(within(card).getByLabelText(/Code from the runner/), "abcd-efgh");
    await userEvent.click(within(card).getByRole("button", { name: "Pair a computer" }));
    expect(await screen.findByLabelText("Verification code")).toHaveTextContent("ABCD-EFGH");
    expect(api.calls.find((c) => c.path === "/hosts/pair/lookup")).toBeDefined();
  });
});
