import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderApp, type Handler } from "../test/harness";

const hosts = [
  { id: "h1", workspace_id: "ws-1", owner_id: "u1", name: "lap", status: "online", installed_executors: ["claude"], configured_project_ids: [], runner_version: "0.1.0", last_seen_at: new Date().toISOString(), created_at: new Date().toISOString() },
  { id: "h2", workspace_id: "ws-1", owner_id: "u1", name: "old-box", status: "offline", installed_executors: [], configured_project_ids: [], runner_version: null, last_seen_at: "2026-12-16T09:16:00Z", created_at: "2026-12-01T00:00:00Z" },
];
const routes: Record<string, Handler> = {
  "GET /workspaces/ws-1/members": () => [{ user_id: "u1", email: "ann@example.com", display_name: "Ann", role: "owner" }],
  "GET /agents": () => [],
  "GET /projects": () => [],
  "GET /workspaces/ws-1/invites": () => [],
  "GET /hosts": () => hosts,
};

describe("Settings: set up this computer", () => {
  it("shows a secret-free setup command for the active server and a copy button", async () => {
    const user = userEvent.setup();
    await renderApp("/settings", routes);
    const card = await screen.findByLabelText("Set up this computer");
    expect(within(card).getByText(/claude-bridge-runner setup --server http/)).toBeInTheDocument();
    expect(card.textContent).not.toMatch(/cbht_/);
    await user.click(within(card).getByRole("button", { name: "Copy" }));
    const copied = await navigator.clipboard.readText();
    expect(copied).toMatch(/^pipx install .*subdirectory=agent-runner"\nclaude-bridge-runner setup --server http/);
    expect(screen.getByRole("form", { name: "Register host runner" })).toBeInTheDocument(); // manual path stays
  });

  it("explains an offline host and says nothing for an online one", async () => {
    await renderApp("/settings", routes);
    const hint = await screen.findByText(/Offline, last seen .* ago\. On that computer run/);
    expect(hint).toHaveTextContent("claude-bridge-runner doctor");
    expect(screen.getAllByText(/Offline, last seen/)).toHaveLength(1);
  });
});
