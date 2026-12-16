import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../types/api";
import type { Channel, ChannelMessage, Directory, Participant } from "./chatTypes";
import { presenceLabel } from "./chatTypes";
import PanelApp from "./PanelApp";
import { PRESENCE_REFRESH_MS } from "./ThreadView";

const h = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: { request: h.request, onResync: () => () => {}, onEvent: () => () => {} },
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
const message = (id: string, sender: Participant, text: string, minAgo: number, channelId = "c-general"): ChannelMessage => ({
  id,
  channel_id: channelId,
  sender,
  text,
  mentions: [],
  in_reply_to_id: null,
  reply_to: null,
  created_at: iso(minAgo),
});
let dir: Directory;
const directory = (): Directory => ({
  users: [
    { id: ME.id, display_name: ME.name, handle: "demo-lead", role: "member", online: true, last_seen_at: iso(0) },
    { id: PRIYA.id, display_name: PRIYA.name, handle: "priya-nair", role: "admin", online: true, last_seen_at: iso(0) },
    { id: MARCO.id, display_name: MARCO.name, handle: "marco-rossi", role: "member", online: false, last_seen_at: iso(25) },
  ],
  agents: [{ id: ALPHA.id, name: "alpha", handle: "alpha", tool: "claude", status: "busy", online: true, last_seen_at: iso(0) }],
});
const agent = (): Agent => ({ id: "a-1", name: "alpha", role: "developer", status: "busy", runner_health: { executor: "claude" }, current_task: null }) as unknown as Agent;

type Handlers = Record<string, (input?: unknown) => unknown>;
function setup(channels: Channel[], msgs: ChannelMessage[], over: Handlers = {}) {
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
    "cb.channels": () => channels,
    "cb.directory": () => dir,
    "cb.channelMessages": () => ({ items: [...msgs].reverse(), next_cursor: null, directory: dir, readers: [] }),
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
}
const calls = (name: string) => h.request.mock.calls.filter((c) => c[0] === name);

async function open(name: RegExp) {
  render(<PanelApp />);
  await userEvent.click(await screen.findByRole("tab", { name: /^Chat/i }));
  await userEvent.click(await screen.findByRole("button", { name }));
  await screen.findByRole("log");
}

beforeEach(() => {
  h.request.mockReset();
  dir = directory();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("presence label", () => {
  it("says Online, Last seen, or Offline", () => {
    const now = Date.parse("2026-12-16T10:00:00Z");
    expect(presenceLabel(true, null, now)).toBe("Online");
    expect(presenceLabel(false, "2026-12-16T09:35:00Z", now)).toBe("Last seen 25m ago");
    expect(presenceLabel(false, "2026-12-16T07:00:00Z", now)).toBe("Last seen 3h ago");
    expect(presenceLabel(false, "2026-12-16T09:59:40Z", now)).toBe("Last seen just now");
    expect(presenceLabel(false, null, now)).toBe("Offline");
  });
});

describe("message bubbles", () => {
  it("puts my messages on the right and everyone else's on the left, naming a sender once per run", async () => {
    setup([channel()], [
      message("m1", PRIYA, "first from Priya", 9),
      message("m2", PRIYA, "second from Priya", 8),
      message("m3", ME, "my reply", 7),
    ]);
    await open(/^#general/);
    const log = screen.getByRole("log");
    const rows = [...log.querySelectorAll<HTMLElement>("[data-message-id]")];
    expect(rows.map((r) => r.dataset.mine)).toEqual(["false", "false", "true"]);
    expect(rows[0].className).toContain("items-start");
    expect(rows[2].className).toContain("items-end");
    // Priya's name once for her two-message run; mine labelled "You".
    expect(within(log).getAllByText("Priya Nair")).toHaveLength(1);
    expect(within(log).getByText("You")).toBeInTheDocument();
    // The bubble can never be wider than the panel allows.
    const bubble = within(rows[2]).getByText("my reply").closest("div.rounded-2xl") as HTMLElement;
    expect(bubble.className).toContain("max-w-[88%]");
    expect(bubble.className).toContain("break-words");
  });

  it("fills the panel height: only the message list scrolls and the composer stays below it", async () => {
    setup([channel()], [message("m1", PRIYA, "hello", 5)]);
    await open(/^#general/);
    expect(screen.getByTestId("panel-root").className).toContain("h-dvh");
    expect(screen.getByTestId("panel-root").className).toContain("overflow-y-hidden");
    const log = screen.getByRole("log");
    expect(log.className).toContain("overflow-y-auto");
    expect(log.className).toContain("min-h-0");
    // The composer is after the list in the same column, so it is never scrolled out of view.
    const box = screen.getByRole("textbox", { name: "Message" });
    expect(log.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("button", { name: "Emoji" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
  });
});

describe("presence", () => {
  const dm = (peer: Participant, id = "c-dm") => channel({ id, kind: "dm", name: null, dm_peer: peer, members: [ME, peer], member_count: 2 });

  it("shows Online for an online teammate and Last seen for an offline one", async () => {
    setup([dm(PRIYA)], [message("m1", PRIYA, "hi", 5, "c-dm")]);
    await open(/Priya Nair/);
    expect(screen.getByTestId("presence")).toHaveTextContent(/^Online$/);
    expect(screen.getByRole("img", { name: "online" })).toBeInTheDocument();
  });

  it("shows how long ago an offline teammate was seen", async () => {
    setup([dm(MARCO)], [message("m1", MARCO, "hi", 30, "c-dm")]);
    await open(/Marco Rossi/);
    expect(screen.getByTestId("presence")).toHaveTextContent("Last seen 25m ago");
    expect(screen.getByRole("img", { name: "offline" })).toBeInTheDocument();
  });

  it("counts people online in a group and in a public channel", async () => {
    const group = channel({ id: "c-grp", kind: "group", name: "crew", members: [ME, PRIYA, MARCO], member_count: 3 });
    setup([group, channel()], [message("m1", PRIYA, "hi", 5, "c-grp")]);
    await open(/^crew/);
    expect(screen.getByTestId("presence")).toHaveTextContent("2 online"); // me and Priya; Marco is away
  });

  it("claims nothing when the server sends no presence", async () => {
    dir = { users: dir.users.map(({ online: _o, last_seen_at: _l, ...u }) => u), agents: [] };
    setup([dm(PRIYA)], [message("m1", PRIYA, "hi", 5, "c-dm")]);
    await open(/Priya Nair/);
    expect(screen.queryByTestId("presence")).toBeNull();
    expect(screen.queryByRole("img", { name: "online" })).toBeNull();
  });

  it("puts a presence dot on direct-message rows in the chat list", async () => {
    setup([dm(PRIYA, "c-dm1"), dm(MARCO, "c-dm2")], []);
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^Chat/i }));
    const priya = await screen.findByRole("button", { name: /Priya Nair/ });
    const marco = screen.getByRole("button", { name: /Marco Rossi/ });
    await waitFor(() => expect(within(priya).getByRole("img", { name: "online" })).toBeInTheDocument());
    expect(within(marco).getByRole("img", { name: "offline" })).toBeInTheDocument();
  });

  it("refreshes who is online about once a minute while a thread is open, and stops when it closes", async () => {
    setup([dm(MARCO)], [message("m1", MARCO, "hi", 30, "c-dm")]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await open(/Marco Rossi/);
    expect(screen.getByTestId("presence")).toHaveTextContent("Last seen 25m ago");
    const before = calls("cb.directory").length;
    dir = { ...dir, users: dir.users.map((u) => (u.id === MARCO.id ? { ...u, online: true, last_seen_at: new Date().toISOString() } : u)) };
    await vi.advanceTimersByTimeAsync(PRESENCE_REFRESH_MS + 100);
    await waitFor(() => expect(screen.getByTestId("presence")).toHaveTextContent(/^Online$/));
    expect(calls("cb.directory").length).toBe(before + 1);
    // Back to the list: the timer is gone.
    await userEvent.click(screen.getByRole("button", { name: /^Back from/ }));
    await screen.findByRole("button", { name: /Marco Rossi/ });
    await vi.advanceTimersByTimeAsync(500);
    const settled = calls("cb.directory").length;
    await vi.advanceTimersByTimeAsync(PRESENCE_REFRESH_MS * 3);
    expect(calls("cb.directory").length).toBe(settled);
  });
});
