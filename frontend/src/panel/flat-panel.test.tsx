import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { CiChecksList, PrBadge } from "../components/ci";
import { agentOptionLabel, ownerLabel } from "../lib/agent";
import type { Agent } from "../types/api";
import { dashboardUrl } from "./dashboardUrl";
import LiveAgents from "./LiveAgents";
import MoreView from "./MoreView";
import { StatusLabel } from "./parts";
import TeamPulse from "./TeamPulse";

const ME = "u-me";
const agent = (over: Partial<Agent>): Agent =>
  ({
    id: "a", workspace_id: "w", name: "bot", role: "dev", description: null, capabilities: {}, commander_id: null,
    status: "idle", last_seen_at: null, runner_version: null, runner_health: {}, current_task: null, owner_id: null, owner_name: null,
    ...over,
  }) as Agent;

describe("dashboardUrl", () => {
  it("allows https origins and http only on this machine, and drops path, query and credentials", () => {
    expect(dashboardUrl("https://claudebridge.example.com/api/v1?x=1#y")).toBe("https://claudebridge.example.com");
    expect(dashboardUrl("http://127.0.0.1:8010")).toBe("http://127.0.0.1:8010");
    expect(dashboardUrl("http://localhost:5173/")).toBe("http://localhost:5173");
    expect(dashboardUrl("http://[::1]:8010")).toBe("http://[::1]:8010");
  });
  it("rejects everything else", () => {
    for (const bad of ["http://evil.example.com", "javascript:alert(1)", "data:text/html,x", "ftp://x.com", "https://user:pw@x.com", "not a url", "", null, undefined]) {
      expect(dashboardUrl(bad as string | null)).toBeNull();
    }
  });
});

describe("owner labels", () => {
  it("says 'you' for your own bots and the display name for teammates'", () => {
    expect(ownerLabel({ owner_id: ME, owner_name: "Dana" }, ME)).toBe("you");
    expect(ownerLabel({ owner_id: "u-2", owner_name: "Priya" }, ME)).toBe("Priya");
    expect(ownerLabel({ owner_id: "u-2", owner_name: null }, ME)).toBeNull();
    expect(agentOptionLabel({ name: "alpha", owner_id: "u-2", owner_name: "Priya" }, ME)).toBe("alpha · Priya");
    expect(agentOptionLabel({ name: "alpha" }, ME)).toBe("alpha");
  });

  it("Live agents: active first with owner, offline tucked under a toggle", async () => {
    render(
      <LiveAgents
        meId={ME}
        agents={[
          agent({ id: "1", name: "zed", status: "offline", owner_id: "u-2", owner_name: "Priya" }),
          agent({ id: "2", name: "mine", status: "busy", owner_id: ME, owner_name: "Dana" }),
          agent({ id: "3", name: "theirs", status: "idle", owner_id: "u-2", owner_name: "Priya" }),
        ]}
      />,
    );
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((r) => within(r).getByText(/^(mine|theirs)$/).textContent)).toEqual(["mine", "theirs"]);
    expect(within(rows[0]).getByTestId("agent-owner")).toHaveTextContent("you");
    expect(within(rows[1]).getByTestId("agent-owner")).toHaveTextContent("Priya");
    expect(screen.queryByText("zed")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Offline (1)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    expect(screen.getByText("zed")).toBeInTheDocument();
  });
});

describe("Team pulse strip", () => {
  const pulse = { running_tasks: 0, pending_approvals: 0, tasks_by_status: {} } as never;
  it("when idle still reads as a control strip: 0 running, 0 review, N idle", () => {
    render(<TeamPulse pulse={pulse} agents={[agent({ id: "1", status: "idle" }), agent({ id: "2", status: "online" }), agent({ id: "3", status: "offline" })]} reviewCount={0} />);
    const strip = screen.getByRole("list", { name: "Team status" });
    expect(within(strip).getByTestId("pulse-running")).toHaveTextContent("0");
    expect(within(strip).getByTestId("pulse-review")).toHaveTextContent("0");
    expect(within(strip).getByTestId("pulse-idle-count")).toHaveTextContent("2");
    expect(screen.getByTestId("pulse-idle")).toBeInTheDocument();
    expect(screen.queryByTestId("pulse-waiting")).toBeNull(); // approvals and blocked only appear when non-zero
  });
  it("adds waiting and blocked chips only when there is something", () => {
    render(<TeamPulse pulse={{ running_tasks: 2, pending_approvals: 1, tasks_by_status: { blocked: 3 } } as never} agents={[]} reviewCount={4} />);
    expect(screen.getByTestId("pulse-running")).toHaveTextContent("2");
    expect(screen.getByTestId("pulse-review")).toHaveTextContent("4");
    expect(screen.getByTestId("pulse-waiting")).toHaveTextContent("1");
    expect(screen.getByTestId("pulse-blocked")).toHaveTextContent("3");
    expect(screen.queryByTestId("pulse-idle")).toBeNull();
  });
});

describe("More", () => {
  const noop = () => {};
  const base = { multiWorkspace: true, onOpenProjects: noop, onOpenApprovals: noop, onTogglePreview: noop, onSwitchWorkspace: noop, onSignOut: noop };

  it("keeps the in-editor rows, drops the admin forms and links out to the Web Dashboard", () => {
    render(
      <MoreView
        {...base}
        role="owner"
        me={{ id: ME, displayName: "Dana" }}
        dashboardHref="https://app.example.com"
        onOpenMemory={noop}
        onOpenConnectAgent={noop}
        onOpenInvites={noop}
      />,
    );
    for (const name of ["Projects", "Memory & decisions", "Connect my agent", "Invite teammates", "Switch workspace", "Sign out"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: /Preview as Manager|Off/ })).toBeInTheDocument();
    for (const gone of [/Host runners/i, /Change password/i, /Activity log/i, /Messages to bots/i, /New project/i]) {
      expect(screen.queryByRole("button", { name: gone })).toBeNull();
    }
    const link = screen.getByRole("link", { name: /Open in Web Dashboard/ });
    expect(link).toHaveAttribute("href", "https://app.example.com");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  it("renders no dashboard link when the server URL did not validate", () => {
    render(<MoreView {...base} role="member" dashboardHref={dashboardUrl("http://evil.example.com")} />);
    expect(screen.queryByRole("link")).toBeNull();
  });
});

describe("polish", () => {
  it("status tags are soft tinted pills with no outer border", () => {
    render(<StatusLabel status="idle" />);
    const tag = screen.getByText("idle").parentElement as HTMLElement;
    expect(tag.className).toMatch(/\brounded-full\b/);
    expect(tag.className).toMatch(/bg-/);
    expect(tag.className).not.toMatch(/\bborder\b/);
  });

  it("a mouse click never leaves a focus box: the ring is keyboard-only", () => {
    const css = readFileSync("src/panel/panel.css", "utf8");
    expect(css).not.toMatch(/outline:\s*2px solid/);
    expect(css).toMatch(/button:focus:not\(:focus-visible\)/);
    expect(css).toMatch(/\[role="tab"\]:focus-visible/);
  });

  it("external links inside ORCA delegate to orca.shell.openExternal instead of blocked popups", async () => {
    const openExternal = vi.fn().mockResolvedValue({ opened: true });
    (globalThis as { orca?: unknown }).orca = { shell: { openExternal } };
    try {
      const noop = () => {};
      render(
        <div>
          <MoreView
            role="member"
            multiWorkspace={false}
            dashboardHref="https://claudebridge.onrender.com"
            onOpenProjects={noop}
            onOpenApprovals={noop}
            onTogglePreview={noop}
            onSwitchWorkspace={noop}
            onSignOut={noop}
          />
          <PrBadge pr={{ number: 12, url: "https://github.com/acme/repo/pull/12", state: "open", repo: "acme/repo" }} />
          <PrBadge pr={{ number: 13, url: "https://github.com/acme/repo/pull/13", state: "open", repo: "acme/repo" }} inert />
          <CiChecksList checks={[{ name: "tests", state: "SUCCESS", bucket: "pass", link: "https://github.com/acme/repo/actions/runs/1", workflow: "CI" }]} />
        </div>,
      );
      await userEvent.click(screen.getByRole("link", { name: /Open in Web Dashboard/ }));
      await userEvent.click(screen.getByRole("link", { name: "PR #12 ↗" }));
      await userEvent.click(screen.getByRole("link", { name: "PR #13 ↗" }));
      await userEvent.click(screen.getByRole("link", { name: "tests" }));
      expect(openExternal).toHaveBeenCalledTimes(4);
      expect(openExternal.mock.calls.map((c) => c[0])).toEqual([
        "https://claudebridge.onrender.com",
        "https://github.com/acme/repo/pull/12",
        "https://github.com/acme/repo/pull/13",
        "https://github.com/acme/repo/actions/runs/1",
      ]);
    } finally {
      delete (globalThis as { orca?: unknown }).orca;
    }
  });
});
