import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Overview } from "../types/api";
import PanelApp from "./PanelApp";
import { domainsFor, EVENT_JITTER_MS } from "./useRealtime";
import type { Session } from "./client";

const h = vi.hoisted(() => ({
  request: vi.fn(),
  event: null as null | ((e: unknown) => void),
}));

vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: {
    request: h.request,
    onResync: () => () => {},
    onEvent: (fn: (e: unknown) => void) => {
      h.event = fn;
      return () => {};
    },
  },
}));

const W1 = "11111111-1111-4111-8111-111111111111";
const session: Session = {
  signedIn: true,
  me: { id: "u-1", displayName: "Ann" },
  role: "member",
  workspaces: [{ id: W1, name: "Acme", role: "member" }],
  workspaceId: W1,
  previewManager: false,
  keyring: "os-keyring",
};
const pulse: Overview = {
  agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 },
  active_projects: 0,
  tasks_by_status: {},
  running_tasks: 0,
  pending_approvals: 0,
  running_workflows: 0,
  messages_last_24h: 0,
};
const calls = (name: string) => h.request.mock.calls.filter((c) => c[0] === name).length;

describe("domain-scoped live refresh", () => {
  beforeEach(() => {
    h.request.mockReset();
    h.event = null;
    h.request.mockImplementation(async (name: string) => {
      if (name === "cb.session") return session;
      if (name === "cb.queue") return { items: [], next_cursor: null };
      if (name === "cb.agents" || name === "cb.channels" || name === "cb.approvals") return [];
      if (name === "cb.pulse") return pulse;
      return [];
    });
  });
  afterEach(() => vi.useRealTimers());

  it("maps resource types to domains; unknown or missing types mean everything", () => {
    expect(domainsFor("agent")).toEqual(["agents", "pulse"]);
    expect(domainsFor("task")).toContain("queue");
    expect(domainsFor("something_new")).toBe("all");
    expect(domainsFor(undefined)).toBe("all");
  });

  async function boot() {
    render(<PanelApp />);
    await screen.findByRole("tab", { name: /^More/ });
    await waitFor(() => expect(calls("cb.pulse")).toBe(1));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  }
  const flush = () => act(async () => void vi.advanceTimersByTime(1500 + EVENT_JITTER_MS + 50));

  it("an agent event refetches agents and pulse but not the review queue", async () => {
    await boot();
    const before = { q: calls("cb.queue"), a: calls("cb.agents"), p: calls("cb.pulse") };
    act(() => h.event?.({ kind: "agent.status_changed", resource_type: "agent", resource_id: "a-1" }));
    await flush();
    expect(calls("cb.agents")).toBe(before.a + 1);
    expect(calls("cb.pulse")).toBe(before.p + 1);
    expect(calls("cb.queue")).toBe(before.q);
  });

  it("an unknown resource type refetches every list", async () => {
    await boot();
    const before = { q: calls("cb.queue"), a: calls("cb.agents"), p: calls("cb.pulse") };
    act(() => h.event?.({ kind: "mystery.happened", resource_type: "mystery" }));
    await flush();
    expect(calls("cb.queue")).toBe(before.q + 1);
    expect(calls("cb.agents")).toBe(before.a + 1);
    expect(calls("cb.pulse")).toBe(before.p + 1);
  });

  it("a burst of different events is merged into one refresh per list", async () => {
    await boot();
    const before = calls("cb.pulse");
    act(() => h.event?.({ kind: "agent.x", resource_type: "agent" }));
    act(() => h.event?.({ kind: "task.x", resource_type: "task" }));
    await flush();
    expect(calls("cb.pulse")).toBe(before + 1);
  });
});
