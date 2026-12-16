import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../types/api";
import type { Channel, ChannelMessage, Directory, Participant, Snippet } from "./chatTypes";
import PanelApp from "./PanelApp";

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
const ALPHA: Participant = { kind: "agent", id: "a-1", name: "alpha" };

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
  id: "c-general",
  workspace_id: W1,
  project_id: null,
  name: "general",
  kind: "channel",
  description: null,
  created_at: iso(9999),
  member_count: 3,
  members: [],
  dm_peer: null,
  unread_count: 0,
  unread_mentions: 0,
  last_message: null,
  last_activity_at: iso(5),
  ...over,
});
const message = (id: string, sender: Participant, text: string, minAgo: number, over: Partial<ChannelMessage> = {}): ChannelMessage => ({
  id,
  channel_id: "c-general",
  sender,
  text,
  mentions: [],
  in_reply_to_id: null,
  reply_to: null,
  created_at: iso(minAgo),
  ...over,
});
const directory = (): Directory => ({
  users: [
    { id: ME.id, display_name: ME.name, handle: "demo-lead", role: "member" },
    { id: PRIYA.id, display_name: PRIYA.name, handle: "priya-nair", role: "admin" },
  ],
  agents: [{ id: ALPHA.id, name: "alpha", handle: "alpha", tool: "claude", status: "busy" }],
});
const agent = (): Agent => ({ id: "a-1", name: "alpha", role: "developer", status: "busy", runner_health: { executor: "claude" }, current_task: null }) as unknown as Agent;

const SNIP: Snippet = { file_path: "src/auth.ts", start_line: 10, end_line: 28, language: "typescript", code: "export function login() {\n  return fetch('/x/with/a/very/long/line/that/must/scroll/inside/the/card/and/never/widen/the/panel');\n}" };

type Handlers = Record<string, (input?: unknown) => unknown>;
function setup(over: Handlers = {}) {
  const handlers: Handlers = {
    "cb.ping": () => ({ ok: true, signedIn: true }),
    "cb.session": () => session(),
    "cb.queue": () => ({ items: [], next_cursor: null }),
    "cb.tasks": () => ({ items: [], next_cursor: null }),
    "cb.projects": () => [],
    "cb.agents": () => [agent()],
    "cb.pulse": () => ({ agents: { total: 1, online: 0, busy: 1, idle: 0, error: 0, offline: 0 }, active_projects: 0, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }),
    "cb.approvals": () => [],
    "cb.messages": () => ({ items: [], next_cursor: null }),
    "cb.channels": () => [channel()],
    "cb.directory": () => directory(),
    "cb.channelMessages": () => ({ items: [message("m1", PRIYA, "hello", 5)], next_cursor: null, directory: directory(), readers: [] }),
    "cb.markChannelRead": () => ({ channel_id: "c-general", last_read_at: iso(0), unread_count: 0 }),
    "cb.reminders": () => [],
    "cb.scheduledMessages": () => [],
    "cb.setTyping": () => ({ ok: true }),
    ...over,
  };
  h.request.mockImplementation(async (name: string, input?: unknown) => {
    const fn = handlers[name];
    if (!fn) throw new PanelError("unknown_method", `no handler ${name}`);
    return fn(input);
  });
  return handlers;
}
const calls = (name: string) => h.request.mock.calls.filter((c) => c[0] === name);


const msgPosted = (id: string) => ({ kind: "channel.message_posted", resource_type: "channel", resource_id: id, data: {} });

function lastMsg(id: string, sender: Participant, preview: string) {
  return { id, created_at: new Date().toISOString(), sender, preview };
}
const dmChannel = (last: ReturnType<typeof lastMsg> | null, unread = 0) =>
  channel({ id: "c-dm", kind: "dm", name: null, dm_peer: PRIYA, last_message: last, unread_count: unread, unread_mentions: unread });
const general = (last: ReturnType<typeof lastMsg> | null, unread = 0, mentions = 0) =>
  channel({ last_message: last, unread_count: unread, unread_mentions: mentions });

let list: Channel[] = [];
async function boot() {
  setup({ "cb.channels": () => list });
  render(<PanelApp />);
  await screen.findByRole("tab", { name: /^Chat/i });
  await waitFor(() => expect(calls("cb.channels").length).toBeGreaterThan(0));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 150)); // let the first list land and seed
  });
}
async function arrive(next: Channel[], id = "c-general") {
  list = next;
  await act(async () => {
    h.event?.(msgPosted(id));
  });
}

beforeEach(() => {
  h.request.mockReset();
  h.event = null;
  list = [];
});
afterEach(() => vi.useRealTimers());

describe("incoming message popup", () => {
  it("shows the sender name and the message text underneath when a DM arrives", async () => {
    list = [general(null), dmChannel(null)];
    await boot();
    await arrive([general(null), dmChannel(lastMsg("d1", PRIYA, "Do you have 5 minutes?"), 1)], "c-dm");
    const toast = await screen.findByTestId("incoming-toast");
    expect(toast).toHaveTextContent("Priya Nair");
    expect(screen.getByTestId("incoming-toast-text")).toHaveTextContent("Do you have 5 minutes?");
    expect(screen.getByTestId("incoming-toast-text").className).toContain("line-clamp-2");
    expect(toast.className).toContain("overflow-hidden");
  });

  it("names the channel for channel traffic and marks a mention", async () => {
    list = [general(null)];
    await boot();
    await arrive([general(lastMsg("g1", MARCO, "@Demo Lead please review"), 1, 1)]);
    const toast = await screen.findByTestId("incoming-toast");
    expect(toast).toHaveTextContent("Marco Rossi");
    expect(toast).toHaveTextContent("#general");
    expect(toast).toHaveTextContent("@ you");
  });

  it("never pops on first load, for my own messages, or for the open conversation", async () => {
    list = [general(lastMsg("g0", MARCO, "already here"), 1), dmChannel(null)];
    await boot();
    expect(screen.queryByTestId("incoming-toast")).toBeNull(); // seeded silently on load
    await arrive([general(lastMsg("g1", ME, "my own words"), 0), dmChannel(null)]);
    expect(screen.queryByTestId("incoming-toast")).toBeNull();
    // open the DM, then a message arrives in it
    await userEvent.click(await screen.findByRole("tab", { name: /^Chat/i }));
    await userEvent.click(await screen.findByRole("button", { name: /Priya Nair/ }));
    await screen.findByRole("log");
    await arrive([general(list[0].last_message, 0), dmChannel(lastMsg("d2", PRIYA, "right here"), 1)], "c-dm");
    expect(screen.queryByTestId("incoming-toast")).toBeNull();
  });

  it("clicking opens that conversation and dismisses; x dismisses without navigating", async () => {
    list = [general(null), dmChannel(null)];
    await boot();
    await arrive([general(null), dmChannel(lastMsg("d1", PRIYA, "click me"), 1)], "c-dm");
    await userEvent.click(await screen.findByRole("button", { name: "Dismiss notification" }));
    expect(screen.queryByTestId("incoming-toast")).toBeNull();
    expect(screen.queryByRole("log")).toBeNull();
    await arrive([general(null), dmChannel(lastMsg("d2", PRIYA, "second one"), 2)], "c-dm");
    await userEvent.click(await screen.findByRole("button", { name: /Open message from Priya Nair/ }));
    await screen.findByRole("log");
    expect(screen.queryByTestId("incoming-toast")).toBeNull();
  });

  it("auto-dismisses after about 5 seconds and a newer message replaces the popup", async () => {
    list = [general(null), dmChannel(null)];
    await boot();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await arrive([general(null), dmChannel(lastMsg("d1", PRIYA, "first"), 1)], "c-dm");
    await waitFor(() => expect(screen.getByTestId("incoming-toast-text")).toHaveTextContent("first"));
    await arrive([general(lastMsg("g1", MARCO, "second"), 1), dmChannel(lastMsg("d1", PRIYA, "first"), 1)]);
    await waitFor(() => expect(screen.getByTestId("incoming-toast-text")).toHaveTextContent("second"));
    expect(screen.getAllByTestId("incoming-toast")).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5200);
    });
    expect(screen.queryByTestId("incoming-toast")).toBeNull();
  });

  it("renders message text as plain text (no HTML injection) and fits 220px", async () => {
    list = [general(null)];
    await boot();
    await arrive([general(lastMsg("g1", MARCO, '<img src=x onerror="alert(1)"><b>bold</b> ' + "w".repeat(200)), 1)]);
    const toast = await screen.findByTestId("incoming-toast");
    expect(toast.querySelector("img")).toBeNull();
    expect(toast.querySelector("b")).toBeNull();
    expect(screen.getByTestId("incoming-toast-text").textContent).toContain("<img src=x");
    expect(toast).toHaveClass("min-w-0", "max-w-full", "overflow-hidden");
    expect(screen.getByTestId("incoming-toast-text")).toHaveClass("break-words", "min-w-0");
    expect(screen.getByTestId("panel-root")).toHaveClass("overflow-x-hidden");
  });
});
