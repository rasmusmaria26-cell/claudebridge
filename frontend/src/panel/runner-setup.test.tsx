import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Host } from "../types/api";
import HostRunnersView from "./HostRunnersView";

const h = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: { request: h.request, onResync: () => () => {}, onEvent: () => () => {} },
}));

const offline: Host = {
  id: "h2", workspace_id: "w", owner_id: "u", name: "old-box", status: "offline", installed_executors: [],
  configured_project_ids: [], runner_version: null, last_seen_at: "2026-12-16T09:16:00Z", created_at: "2026-12-01T00:00:00Z",
};

beforeEach(() => {
  h.request.mockReset();
});

function view(over: Partial<React.ComponentProps<typeof HostRunnersView>> = {}) {
  return render(
    <HostRunnersView hosts={[offline]} error={null} role="member" serverUrl="https://claudebridge-backend-sg.onrender.com" onBack={() => {}} onRetry={() => {}} onChanged={() => {}} {...over} />,
  );
}

describe("ORCA panel: set up this computer", () => {
  it("shows the setup command for the signed-in server and copies it, with no secret and no worker call", async () => {
    const user = userEvent.setup();
    view();
    const card = screen.getByLabelText("Set up this computer");
    expect(card).toHaveTextContent("claude-bridge-runner setup --server https://claudebridge-backend-sg.onrender.com");
    expect(card.textContent).not.toMatch(/cbht_/);
    await user.click(screen.getByRole("button", { name: "Copy setup command" }));
    expect(await navigator.clipboard.readText()).toMatch(/^pipx install .*\nclaude-bridge-runner setup --server https:\/\/claudebridge-backend-sg\.onrender\.com$/);
    expect(await screen.findByRole("button", { name: "Copied setup command" })).toBeInTheDocument();
    expect(h.request).not.toHaveBeenCalled(); // nothing is spawned or registered from the panel
  });

  it("shows troubleshooting under an offline host", () => {
    view();
    expect(screen.getByText(/Offline, last seen .* ago\. On that computer run/)).toBeInTheDocument();
  });

  it("omits the card when the server is unknown", () => {
    view({ serverUrl: null });
    expect(screen.queryByLabelText("Set up this computer")).toBeNull();
  });
});
