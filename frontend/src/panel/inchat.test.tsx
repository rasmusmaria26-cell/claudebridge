import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../types/api";
import type { Channel, Directory, Participant } from "./chatTypes";
import PanelApp from "./PanelApp";
import { VIEWING_HEARTBEAT_MS, VIEWING_TTL_MS } from "./inchat";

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

import { PanelError, type Session } from "./client";

const W1 = "11111111-1111-4111-8111-111111111111";
const ME: Participant = { kind: "user", id: "u-1", name: "Demo Lead" };
const PRIYA: Participant = { kind: "user", id: "u-2", name: "Priya Nair" };
const MARCO: Participant = { kind: "user", id: "u-3", name: "Marco Rossi" };

const session = (over: Partial<Session> = {}): Session => ({
  signedIn: true,
  role: "member",
  workspaces: [{ id: W1, name: "Acme Team", role: "member" }],
  workspaceId: W1,
  previewManager: false,
  keyring: "os-keyring",
  me: { id: ME.id, displayName: ME.name },
  ...over,
});

const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
const channel = (over: Partial<Channel> = {}): Channel => ({
  id: "c-dm",
  workspace_id: W1,
  project_id: null,
  name: null,
  kind: "dm",
  description: null,
  created_at: iso(9999),
  member_count: 2,
  members: [ME, PRIYA],
  dm_peer: PRIYA,
  unread_count: 0,
  unread_mentions: 0,
  last_message: null,
  last_activity_at: iso(5),
  ...over,
});
const group = (): Channel => channel({ id: "c-grp", kind: "group", name: "Core team", dm_peer: null, member_count: 3, members: [ME, PRIYA, MARCO] });
const directory = (): Directory => ({
  users: [
    { id: ME.id, display_name: ME.name, handle: "demo-lead", role: "member", online: true, last_seen_at: iso(0) },
    { id: PRIYA.id, display_name: PRIYA.name, handle: "priya-nair", role: "admin", online: true, last_seen_at: iso(0) },
    { id: MARCO.id, display_name: MARCO.name, handle: "marco", role: "member", online: true, last_seen_at: iso(0) },
  ],
  agents: [],
});

type Handlers = Record<string, (input?: unknown) => unknown>;
function setup(over: Handlers = {}) {
  const handlers: Handlers = {
    "cb.ping": () => ({ ok: true, signedIn: true }),
    "cb.session": () => session(),
    "cb.queue": () => ({ items: [], next_cursor: null }),
    "cb.tasks": () => ({ items: [], next_cursor: null }),
    "cb.projects": () => [],
    "cb.agents": () => [] as Agent[],
    "cb.pulse": () => ({ agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 0, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }),
    "cb.approvals": () => [],
    "cb.messages": () => ({ items: [], next_cursor: null }),
    "cb.channels": () => [channel(), group()],
    "cb.directory": () => directory(),
    "cb.channelMessages": () => ({ items: [], next_cursor: null, directory: directory(), readers: [] }),
    "cb.markChannelRead": () => ({ channel_id: "c-dm", last_read_at: iso(0), unread_count: 0 }),
    "cb.reminders": () => [],
    "cb.scheduledMessages": () => [],
    "cb.setTyping": () => ({ ok: true }),
    "cb.setViewing": () => ({ ok: true }),
    ...over,
  };
  h.request.mockImplementation(async (name: string, input?: unknown) => {
    const fn = handlers[name];
    if (!fn) throw new PanelError("unknown_method", `no handler ${name}`);
    return fn(input);
  });
}
const viewingCalls = () => h.request.mock.calls.filter((c) => c[0] === "cb.setViewing").map((c) => c[1] as { channelId: string; state: string });
const viewing = (channelId: string, actor: Participant, state: "viewing" | "left" = "viewing") => ({
  kind: "channel.viewing",
  resource_type: "channel",
  resource_id: channelId,
  data: { actor: { kind: actor.kind, id: actor.id, name: actor.name }, state },
});
const emit = (e: unknown) => act(() => h.event?.(e));

async function openChatTab() {
  render(<PanelApp />);
  await userEvent.click(await screen.findByRole("tab", { name: /^Chat/i }));
  await screen.findByRole("button", { name: /Priya Nair/ });
}
async function openDm() {
  await openChatTab();
  await userEvent.click(screen.getByRole("button", { name: /Priya Nair/ }));
  await screen.findByRole("log");
}

beforeEach(() => {
  h.request.mockReset();
  h.event = null;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("viewing heartbeat", () => {
  it("sends viewing on open and left on back", async () => {
    setup();
    await openDm();
    await waitFor(() => expect(viewingCalls()).toEqual([{ channelId: "c-dm", state: "viewing" }]));
    await userEvent.click(screen.getByRole("button", { name: /^Back from/ }));
    await waitFor(() => expect(viewingCalls().at(-1)).toEqual({ channelId: "c-dm", state: "left" }));
  });

  it("repeats every 20s while open and says left on unmount, clearing its timer", async () => {
    setup();
    const realSet = globalThis.setInterval;
    const heartbeats: { id: unknown; fn: () => void }[] = [];
    const setSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) => {
      const id = (realSet as any)(fn, ms, ...a);
      if (ms === VIEWING_HEARTBEAT_MS) heartbeats.push({ id, fn });
      return id;
    }) as typeof setInterval);
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    const { unmount } = render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^Chat/i }));
    await userEvent.click(await screen.findByRole("button", { name: /Priya Nair/ }));
    await screen.findByRole("log");
    await waitFor(() => expect(viewingCalls()).toHaveLength(1));
    const mine = heartbeats.filter((x) => x.fn.toString().includes("viewing"));
    expect(mine).toHaveLength(1);
    act(() => mine[0].fn());
    act(() => mine[0].fn());
    expect(viewingCalls().map((c) => c.state)).toEqual(["viewing", "viewing", "viewing"]);
    unmount();
    expect(viewingCalls().at(-1)).toEqual({ channelId: "c-dm", state: "left" });
    expect(clearSpy).toHaveBeenCalledWith(mine[0].id);
    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  it("says left when the panel is hidden and viewing again when it is shown", async () => {
    setup();
    await openDm();
    await waitFor(() => expect(viewingCalls()).toHaveLength(1));
    const vis = vi.spyOn(document, "visibilityState", "get");
    vis.mockReturnValue("hidden");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(viewingCalls().at(-1)).toEqual({ channelId: "c-dm", state: "left" });
    vis.mockReturnValue("visible");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(viewingCalls().at(-1)).toEqual({ channelId: "c-dm", state: "viewing" });
    vis.mockRestore();
  });

  it.each([
    ["a viewer", session({ role: "viewer" })],
    ["Preview as Manager", session({ role: "admin", previewManager: true })],
  ])("is still sent for %s (read-level)", async (_n, s) => {
    setup({ "cb.session": () => s });
    await openDm();
    await waitFor(() => expect(viewingCalls()).toEqual([{ channelId: "c-dm", state: "viewing" }]));
  });

  it("a failing cb.setViewing never shows an error", async () => {
    setup({ "cb.setViewing": () => { throw new PanelError("forbidden", "nope"); } });
    await openDm();
    await waitFor(() => expect(viewingCalls()).toHaveLength(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("In chat status", () => {
  it("shows purple In chat in the DM header, then falls back to Online on left", async () => {
    setup();
    await openDm();
    expect(screen.getByTestId("presence")).toHaveTextContent("Online");
    expect(screen.getByTestId("presence")).not.toHaveClass("cb-inchat-text");
    await emit(viewing("c-dm", PRIYA));
    const p = await screen.findByText("In chat", { selector: "[data-testid=presence]" });
    expect(p).toHaveClass("cb-inchat-text");
    expect(screen.getByTestId("inchat-dot")).toBeInTheDocument();
    await emit(viewing("c-dm", PRIYA, "left"));
    await waitFor(() => expect(screen.getByTestId("presence")).toHaveTextContent("Online"));
    expect(screen.queryByTestId("inchat-dot")).toBeNull();
  });

  it("ignores our own viewing events and other conversations", async () => {
    setup();
    await openDm();
    await emit(viewing("c-dm", ME));
    await emit(viewing("c-grp", PRIYA));
    expect(screen.getByTestId("presence")).toHaveTextContent("Online");
  });

  it("expires after the 45s TTL without a heartbeat", async () => {
    setup();
    await openDm();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await emit(viewing("c-dm", PRIYA));
    expect(screen.getByTestId("presence")).toHaveTextContent("In chat");
    act(() => void vi.advanceTimersByTime(VIEWING_TTL_MS - 1000));
    expect(screen.getByTestId("presence")).toHaveTextContent("In chat");
    await emit(viewing("c-dm", PRIYA)); // a heartbeat renews it
    act(() => void vi.advanceTimersByTime(VIEWING_TTL_MS - 1000));
    expect(screen.getByTestId("presence")).toHaveTextContent("In chat");
    act(() => void vi.advanceTimersByTime(2000));
    expect(screen.getByTestId("presence")).toHaveTextContent("Online");
  });

  it("shows N in chat for a group, otherwise N online", async () => {
    setup();
    await openChatTab();
    await userEvent.click(screen.getByRole("button", { name: /Core team/ }));
    await screen.findByRole("log");
    expect(screen.getByTestId("presence")).toHaveTextContent("3 online");
    await emit(viewing("c-grp", PRIYA));
    await emit(viewing("c-grp", MARCO));
    await waitFor(() => expect(screen.getByTestId("presence")).toHaveTextContent("2 in chat"));
    expect(screen.getByTestId("presence")).toHaveClass("cb-inchat-text");
    await emit(viewing("c-grp", MARCO, "left"));
    await waitFor(() => expect(screen.getByTestId("presence")).toHaveTextContent("1 in chat"));
    await emit(viewing("c-grp", PRIYA, "left"));
    await waitFor(() => expect(screen.getByTestId("presence")).toHaveTextContent("3 online"));
  });

  it("marks the DM row purple in the chat list only for that conversation", async () => {
    setup();
    await openChatTab();
    expect(screen.queryByTestId("inchat-dot")).toBeNull();
    await emit(viewing("c-grp", PRIYA)); // Priya is in the group, not in our DM
    expect(screen.queryByTestId("inchat-dot")).toBeNull();
    await emit(viewing("c-dm", PRIYA));
    const row = screen.getByRole("button", { name: /Priya Nair/ });
    await waitFor(() => expect(within(row).getByTestId("inchat-dot")).toBeInTheDocument());
    expect(within(row).getByRole("img", { name: "in chat" })).toBeInTheDocument();
  });
});
