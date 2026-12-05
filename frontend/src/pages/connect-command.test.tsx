import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderApp, type Handler } from "../test/harness";
import type { Agent } from "../types/api";

const NOW = new Date().toISOString();
const TOKEN = "cbat_abc123XYZ_secret";
const agent = (over: Partial<Agent> = {}): Agent => ({
  id: "a1", workspace_id: "ws-1", name: "alpha", role: "backend", description: null,
  capabilities: {}, status: "online", last_seen_at: NOW, runner_version: null, runner_health: {}, current_task: null, commander_id: null, ...over,
});

const routes: Record<string, Handler> = {
  "GET /agents": () => [agent()],
  "GET /projects": () => [],
  "POST /agents/register": ({ body }) => ({ agent: agent({ id: "a9", name: body.name }), token: TOKEN }),
  "POST /agents/a1/credentials/rotate": () => ({ agent: agent(), token: TOKEN }),
};

describe("Credential dialog connect commands", () => {
  it("shows ready-to-copy commands with the real token and server address filled in", async () => {
    await renderApp("/settings", routes);
    const form = await screen.findByRole("form", { name: "Register agent" });
    await userEvent.type(within(form).getByLabelText("Agent name"), "gamma");
    await userEvent.click(within(form).getByRole("button", { name: "Register agent" }));
    const dialog = await screen.findByRole("dialog", { name: "Credential for gamma" });

    // Same server origin the dashboard talks to (tests run same-origin).
    const server = window.location.origin;
    const text = dialog.textContent ?? "";
    expect(text).toContain(`claude mcp add --transport http claudebridge ${server}/mcp --header "Authorization: Bearer ${TOKEN}"`);
    expect(text).toContain(`$env:CLAUDEBRIDGE_URL = "${server}"`);
    expect(text).toContain(`$env:CLAUDEBRIDGE_TOKEN = "${TOKEN}"`);
    expect(text).toContain(`export CLAUDEBRIDGE_TOKEN="${TOKEN}"`);
    expect(text).not.toContain("$CLAUDEBRIDGE_TOKEN --"); // no empty-variable placeholder in the MCP command
    expect(text).toMatch(/claude mcp remove claudebridge/); // stale-entry hint
    expect(within(dialog).getByLabelText("Agent token")).toHaveTextContent(TOKEN);
    expect(within(dialog).getAllByRole("button", { name: "Copy" }).length).toBeGreaterThanOrEqual(4);
  });

  it("is also shown after rotating a credential, and disappears once dismissed", async () => {
    await renderApp("/settings", routes);
    const row = (await screen.findAllByText("alpha")).map((n) => n.closest("li")).find(Boolean)!;
    await userEvent.click(within(row as HTMLElement).getByRole("button", { name: "Rotate" }));
    const confirm = await screen.findByRole("dialog", { name: "Rotate credential?" });
    await userEvent.click(within(confirm).getByRole("button", { name: "Rotate" }));
    const dialog = await screen.findByRole("dialog", { name: "Credential for alpha" });
    expect(dialog.textContent).toContain(`Bearer ${TOKEN}"`);
    await userEvent.click(within(dialog).getByRole("button", { name: "I've saved it" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body.textContent).not.toContain(TOKEN); // the secret is gone from the page
  });

  it("uses the configured API origin instead of the dashboard origin in the setup panel", async () => {
    // The page-level setup snippets must point at the server, which is not the dashboard on Render.
    vi.stubEnv("VITE_API_BASE_URL", "https://api.example.com/api/v1");
    vi.resetModules();
    const { serverOrigin } = await import("../services/endpoints");
    expect(serverOrigin()).toBe("https://api.example.com");
  });
});

describe("serverOrigin", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    ["https://api.example.com/api/v1", "https://api.example.com"],
    ["https://api.example.com:8443/api/v1/", "https://api.example.com:8443"],
    ["http://127.0.0.1:8010/api/v1", "http://127.0.0.1:8010"],
  ])("derives the server origin from %s", async (value, expected) => {
    vi.stubEnv("VITE_API_BASE_URL", value);
    vi.resetModules();
    const { serverOrigin } = await import("../services/endpoints");
    expect(serverOrigin()).toBe(expected);
  });

  it("falls back to the page origin when the API is same-origin", async () => {
    vi.stubEnv("VITE_API_BASE_URL", "");
    vi.resetModules();
    const { serverOrigin } = await import("../services/endpoints");
    expect(serverOrigin()).toBe(window.location.origin);
  });
});
