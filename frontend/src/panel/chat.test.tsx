import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../types/api";
import type { Channel, ChannelMessage, Directory, Participant } from "./chatTypes";
import { relAge, totalUnread } from "./chatTypes";
import PanelApp from "./PanelApp";

const h = vi.hoisted(() => ({
  request: vi.fn(),
  resync: null as null | (() => void),
  event: null as null | ((e: unknown) => void),
}));

vi.mock("./client", async (orig) => ({
  ...(await orig<typeof import("./client")>()),
  panelClient: {
    request: h.request,
    onResync: (fn: () => void) => {
      h.resync = fn;
      return () => {};
    },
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
    { id: MARCO.id, display_name: MARCO.name, handle: "marco-rossi", role: "member" },
  ],
  agents: [{ id: ALPHA.id, name: "alpha", handle: "alpha", tool: "claude", status: "busy" }],
});

const agent = (): Agent =>
  ({ id: "a-1", name: "alpha", role: "developer", status: "busy", runner_health: { executor: "claude" }, current_task: null }) as unknown as Agent;

const baseChannels = (): Channel[] => [
  channel({ id: "c-general", unread_count: 2, unread_mentions: 1, last_message: { id: "m", created_at: iso(2), sender: PRIYA, preview: "ship it" } }),
  channel({ id: "c-backend", name: "backend-team", kind: "group", member_count: 3, members: [ME, PRIYA, ALPHA] }),
  channel({ id: "c-dm-priya", name: null, kind: "dm", dm_peer: PRIYA, unread_count: 1, last_message: { id: "m2", created_at: iso(60), sender: PRIYA, preview: "got a minute?" } }),
  channel({ id: "c-dm-alpha", name: null, kind: "dm", dm_peer: ALPHA }),
];

type Handlers = Record<string, (input?: unknown) => unknown>;
function setup(over: Handlers = {}) {
  const handlers: Handlers = {
    "cb.ping": () => ({ ok: true, signedIn: true }),
    "cb.session": () => session(),
    "cb.queue": () => ({ items: [], next_cursor: null }),
    "cb.tasks": () => ({ items: [], next_cursor: null }),
    "cb.projects": () => [{ id: "p-1", workspace_id: W1, name: "Billing v2", description: null, repository_url: null, status: "active", created_at: iso(100) }],
    "cb.agents": () => [agent()],
    "cb.pulse": () => ({ agents: { total: 1, online: 0, busy: 1, idle: 0, error: 0, offline: 0 }, active_projects: 1, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }),
    "cb.approvals": () => [],
    "cb.messages": () => ({ items: [], next_cursor: null }),
    "cb.channels": () => baseChannels(),
    "cb.directory": () => directory(),
    "cb.channelMessages": () => ({ items: [], next_cursor: null, directory: directory() }),
    "cb.markChannelRead": () => ({ channel_id: "c-general", last_read_at: iso(0), unread_count: 0 }),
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

async function openChat() {
  render(<PanelApp />);
  await userEvent.click(await screen.findByRole("tab", { name: /^Chat/i }));
}
async function openThread(name: RegExp | string = /^#general/) {
  await openChat();
  await userEvent.click(await screen.findByRole("button", { name }));
}

beforeEach(() => {
  h.request.mockReset();
  h.resync = null;
  h.event = null;
});

describe("chat helpers", () => {
  it("formats ages as 2m, 1h and 3d", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    expect(relAge("2026-12-15T11:58:00Z", now)).toBe("2m");
    expect(relAge("2026-12-15T11:00:00Z", now)).toBe("1h");
    expect(relAge("2026-12-12T12:00:00Z", now)).toBe("3d");
    expect(relAge("2026-12-15T11:59:50Z", now)).toBe("now");
  });

  it("totals only positive unread counts", () => {
    expect(totalUnread([channel({ unread_count: 2 }), channel({ id: "x", unread_count: 0 }), channel({ id: "y", unread_count: 3 })])).toBe(5);
    expect(totalUnread(null)).toBe(0);
  });
});

describe("Chat tab", () => {
  it("is in the main tab bar with the live unread total, and Projects moved to More", async () => {
    setup();
    render(<PanelApp />);
    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((t) => (t.textContent ?? "").replace(/\d+$/, "").trim())).toEqual(["Pulse", "Tasks", "Chat", "More"]);
    expect(await screen.findByRole("tab", { name: /^Chat\s*3$/ })).toBeInTheDocument(); // 2 + 1 unread
    expect(screen.queryByRole("tab", { name: /^Projects/ })).toBeNull();

    await userEvent.click(screen.getByRole("tab", { name: /^More/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^Projects/i }));
    expect(await screen.findByText("Billing v2")).toBeInTheDocument();
  });

  it("groups conversations, shows unread and snippets, and keeps the tab bar to four columns", async () => {
    setup();
    await openChat();
    expect(await screen.findByRole("region", { name: /^Channels/ })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: /^Team groups/ })).toBeInTheDocument();
    const dms = screen.getByRole("region", { name: /^Direct messages/ });
    const general = screen.getByRole("button", { name: "#general, 2 unread" });
    expect(within(general).getByText("#general")).toHaveClass("font-semibold");
    expect(within(general).getByText("Priya Nair: ship it")).toBeInTheDocument();
    expect(within(general).getByText("2m")).toBeInTheDocument();
    expect(within(general).getByLabelText("1 mention")).toBeInTheDocument();
    expect(within(dms).getByText("Priya Nair")).toBeInTheDocument();
    expect(within(dms).getByText("got a minute?")).toBeInTheDocument();
    expect(within(dms).getByText("1h")).toBeInTheDocument();
    // The agent DM carries a bot badge and a status dot.
    expect(within(dms).getByText("alpha")).toBeInTheDocument();
    expect(within(dms).getByText("bot")).toBeInTheDocument();
    expect(within(dms).getByRole("img", { name: "status busy" })).toBeInTheDocument();
    expect(within(screen.getByRole("tablist")).getAllByRole("tab")).toHaveLength(4);
  });

  it("shows a filter only when the list grows, and filters by name", async () => {
    const many = Array.from({ length: 9 }, (_, i) => channel({ id: `c-${i}`, name: i === 4 ? "ops-room" : `room-${i}` }));
    setup({ "cb.channels": () => many });
    await openChat();
    const filter = await screen.findByRole("searchbox", { name: /filter conversations/i });
    await userEvent.type(filter, "ops");
    expect(screen.getByText("#ops-room")).toBeInTheDocument();
    expect(screen.queryByText("#room-0")).toBeNull();
    await userEvent.clear(filter);
    await userEvent.type(filter, "zzz");
    expect(await screen.findByText(/nothing matches/i)).toBeInTheDocument();
  });

  it("does not show the filter for a short list", async () => {
    setup();
    await openChat();
    await screen.findByRole("region", { name: /^Channels/ });
    expect(screen.queryByRole("searchbox", { name: /filter conversations/i })).toBeNull();
  });

  it.each([
    ["a viewer", { role: "viewer" as const }],
    ["manager preview", { previewManager: true }],
  ])("hides + New for %s", async (_label, over) => {
    setup({ "cb.session": () => session(over) });
    await openChat();
    await screen.findByRole("region", { name: /^Channels/ });
    expect(screen.queryByRole("button", { name: /\+ new/i })).toBeNull();
  });

  it("shows + New for a member", async () => {
    setup();
    await openChat();
    expect(await screen.findByRole("button", { name: /\+ new/i })).toBeInTheDocument();
  });
});

describe("New channel or group", () => {
  it("submits the chosen kind, description, project and members", async () => {
    const created = channel({ id: "c-new", name: "release-crew", kind: "group", member_count: 3 });
    setup({ "cb.createChannel": () => created });
    await openChat();
    await userEvent.click(await screen.findByRole("button", { name: /\+ new/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /channel or group/i }));

    await userEvent.click(await screen.findByRole("button", { name: /private group/i }));
    await userEvent.type(screen.getByLabelText("Name"), "Release-Crew");
    await userEvent.type(screen.getByLabelText(/description/i), "Ship days");
    await userEvent.selectOptions(await screen.findByLabelText(/link to a project/i), "p-1");
    await userEvent.click(await screen.findByRole("checkbox", { name: /priya nair/i }));
    await userEvent.click(screen.getByRole("checkbox", { name: /alpha/i }));
    expect(screen.queryByRole("checkbox", { name: /demo lead/i })).toBeNull(); // not yourself
    await userEvent.click(screen.getByRole("button", { name: /create group/i }));

    await waitFor(() => expect(calls("cb.createChannel")).toHaveLength(1));
    expect(calls("cb.createChannel")[0][1]).toEqual({
      name: "release-crew",
      kind: "group",
      description: "Ship days",
      projectId: "p-1",
      memberUserIds: [PRIYA.id],
      memberAgentIds: [ALPHA.id],
    });
    // The new conversation opens.
    expect(await screen.findByRole("log", { name: /messages in release-crew/i })).toBeInTheDocument();
  });

  it("creates a public channel with only a name", async () => {
    setup({ "cb.createChannel": () => channel({ id: "c-new", name: "ops" }) });
    await openChat();
    await userEvent.click(await screen.findByRole("button", { name: /\+ new/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /channel or group/i }));
    await userEvent.type(await screen.findByLabelText("Name"), "ops");
    await userEvent.click(screen.getByRole("button", { name: /create channel/i }));
    await waitFor(() => expect(calls("cb.createChannel")).toHaveLength(1));
    expect(calls("cb.createChannel")[0][1]).toEqual({ name: "ops", kind: "channel" });
  });

  it("blocks an invalid name and shows the server's error", async () => {
    setup({
      "cb.createChannel": () => {
        throw new PanelError("conflict", "A channel with that name already exists");
      },
    });
    await openChat();
    await userEvent.click(await screen.findByRole("button", { name: /\+ new/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /channel or group/i }));
    const name = await screen.findByLabelText("Name");
    await userEvent.type(name, "bad name!");
    expect(screen.getByRole("button", { name: /create channel/i })).toBeDisabled();
    await userEvent.clear(name);
    await userEvent.type(name, "general");
    await userEvent.click(screen.getByRole("button", { name: /create channel/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/already exists/i);
  });
});

describe("New direct message", () => {
  it("opens a DM with a teammate and shows the thread", async () => {
    const dm = channel({ id: "c-dm-marco", name: null, kind: "dm", dm_peer: MARCO, member_count: 2 });
    setup({ "cb.openDm": () => dm });
    await openChat();
    await userEvent.click(await screen.findByRole("button", { name: /\+ new/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /direct message/i }));
    expect(screen.queryByRole("button", { name: /demo lead/i })).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: /marco rossi/i }));
    await waitFor(() => expect(calls("cb.openDm")).toHaveLength(1));
    expect(calls("cb.openDm")[0][1]).toEqual({ userId: MARCO.id });
    expect(await screen.findByRole("log", { name: /messages in marco rossi/i })).toBeInTheDocument();
    expect(calls("cb.channelMessages")[0][1]).toEqual({ channelId: "c-dm-marco" });
  });

  it("opens a DM with a bot by agent id", async () => {
    const dm = channel({ id: "c-dm-alpha", name: null, kind: "dm", dm_peer: ALPHA, member_count: 2 });
    setup({ "cb.openDm": () => dm });
    await openChat();
    await userEvent.click(await screen.findByRole("button", { name: /\+ new/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /direct message/i }));
    const bots = await screen.findByRole("list", { name: "Bots" });
    await userEvent.click(within(bots).getByRole("button", { name: /alpha/i }));
    await waitFor(() => expect(calls("cb.openDm")).toHaveLength(1));
    expect(calls("cb.openDm")[0][1]).toEqual({ agentId: ALPHA.id });
  });
});

describe("Thread", () => {
  const history = () => [
    // newest first, as the API returns it
    message("m5", MARCO, "five", 1),
    message("m4", PRIYA, "four", 5),
    message("m3", PRIYA, "three", 28),
    message("m2", PRIYA, "two", 29),
    message("m1", PRIYA, "one", 30),
  ];

  it("shows oldest first, groups the same sender within three minutes and labels bots", async () => {
    const withBot = [message("m6", ALPHA, "build is green", 0), ...history()];
    setup({ "cb.channelMessages": () => ({ items: withBot, next_cursor: null, directory: directory() }) });
    await openThread();
    const log = await screen.findByRole("log", { name: /messages in #general/i });
    await within(log).findByText("five");
    const rows = [...log.querySelectorAll("[data-message-id]")];
    expect(rows.map((r) => r.getAttribute("data-message-id"))).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    expect(rows.map((r) => r.getAttribute("data-grouped"))).toEqual(["false", "true", "true", "false", "false", "false"]);
    expect(within(log).getAllByText("Priya Nair")).toHaveLength(2); // one header per group, not per message
    expect(within(log).getByText("bot")).toBeInTheDocument();
  });

  it("highlights mentions, with a distinct style for you and for @channel", async () => {
    const items = [
      message("m2", PRIYA, "ping @channel and @alpha", 1, {
        mentions: [
          { kind: "all", id: null, name: "channel" },
          { kind: "agent", id: ALPHA.id, name: "alpha" },
        ],
      }),
      message("m1", PRIYA, "hey @demo-lead, ok?", 2, { mentions: [{ kind: "user", id: ME.id, name: ME.name }] }),
    ];
    setup({ "cb.channelMessages": () => ({ items, next_cursor: null, directory: directory() }) });
    await openThread();
    const log = await screen.findByRole("log");
    await within(log).findByText(/ok\?/);
    const kinds = [...log.querySelectorAll("[data-mention]")].map((n) => [n.textContent, n.getAttribute("data-mention")]);
    expect(kinds).toEqual([
      ["@demo-lead", "you"],
      ["@channel", "all"],
      ["@alpha", "other"],
    ]);
  });

  it("renders message text as text, never as HTML", async () => {
    const items = [message("m1", PRIYA, "<img src=x onerror=alert(1)> <b>bold</b>", 1)];
    setup({ "cb.channelMessages": () => ({ items, next_cursor: null, directory: directory() }) });
    await openThread();
    const log = await screen.findByRole("log");
    expect(await within(log).findByText(/<img src=x/)).toBeInTheDocument();
    expect(log.querySelector("img[src='x']")).toBeNull();
    expect(log.querySelector("b")).toBeNull();
  });

  it("loads older pages with the cursor", async () => {
    setup({
      "cb.channelMessages": (input) => {
        const { cursor } = input as { cursor?: string };
        return cursor
          ? { items: [message("old", PRIYA, "an older one", 600)], next_cursor: null, directory: directory() }
          : { items: [message("new", PRIYA, "latest one", 1)], next_cursor: "cur-1", directory: directory() };
      },
    });
    await openThread();
    await userEvent.click(await screen.findByRole("button", { name: /load older/i }));
    expect(await screen.findByText("an older one")).toBeInTheDocument();
    expect(calls("cb.channelMessages").some((c) => (c[1] as { cursor?: string }).cursor === "cur-1")).toBe(true);
    expect(screen.queryByRole("button", { name: /load older/i })).toBeNull();
  });

  it("goes back to the list", async () => {
    setup();
    await openThread();
    await userEvent.click(await screen.findByRole("button", { name: /back from #general/i }));
    expect(await screen.findByRole("region", { name: /^Channels/ })).toBeInTheDocument();
  });

  it("marks the conversation read once per change of the newest message", async () => {
    let items = [message("m1", PRIYA, "hello", 3)];
    setup({ "cb.channelMessages": () => ({ items, next_cursor: null, directory: directory() }) });
    await openThread();
    await screen.findByText("hello");
    await waitFor(() => expect(calls("cb.markChannelRead")).toHaveLength(1));
    expect(calls("cb.markChannelRead")[0][1]).toEqual({ channelId: "c-general" });

    // A live event with nothing new refetches the thread but does not mark it read again.
    const before = calls("cb.channelMessages").length;
    h.event?.({ kind: "channel.message_posted", resource_type: "channel", resource_id: "c-general" });
    await waitFor(() => expect(calls("cb.channelMessages").length).toBeGreaterThan(before), { timeout: 2000 });
    expect(calls("cb.markChannelRead")).toHaveLength(1);

    // A new incoming message is marked read once.
    items = [message("m2", MARCO, "second", 0), ...items];
    h.event?.({ kind: "channel.message_posted", resource_type: "channel", resource_id: "c-general" });
    expect(await screen.findByText("second", {}, { timeout: 2000 })).toBeInTheDocument();
    await waitFor(() => expect(calls("cb.markChannelRead")).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 400));
    expect(calls("cb.markChannelRead")).toHaveLength(2);
  });

  it("refreshes chat quickly on a channel event without refetching everything", async () => {
    setup();
    await openChat();
    await screen.findByRole("region", { name: /^Channels/ });
    const channelCalls = calls("cb.channels").length;
    const pulseCalls = calls("cb.pulse").length;
    h.event?.({ kind: "channel.message_posted", resource_type: "channel", resource_id: "c-general" });
    await waitFor(() => expect(calls("cb.channels").length).toBeGreaterThan(channelCalls), { timeout: 1200 });
    expect(calls("cb.pulse")).toHaveLength(pulseCalls);
  });
});

describe("Composer", () => {
  const sent = (id = "s1") => message(id, ME, "hello there", 0);

  it("Enter sends and clears; Shift+Enter adds a new line", async () => {
    setup({ "cb.sendChannelMessage": () => sent() });
    await openThread();
    const box = await screen.findByRole("textbox", { name: "Message" });
    await userEvent.type(box, "line one{Shift>}{Enter}{/Shift}line two");
    expect(box).toHaveValue("line one\nline two");
    expect(calls("cb.sendChannelMessage")).toHaveLength(0);
    await userEvent.clear(box);
    await userEvent.type(box, "hello there{Enter}");
    await waitFor(() => expect(calls("cb.sendChannelMessage")).toHaveLength(1));
    const body = calls("cb.sendChannelMessage")[0][1] as Record<string, unknown>;
    expect(body).toMatchObject({ channelId: "c-general", text: "hello there" });
    expect(typeof body.idempotencyKey).toBe("string");
    expect((body.idempotencyKey as string).length).toBeGreaterThan(8);
    expect(body).not.toHaveProperty("inReplyToId");
    await waitFor(() => expect(box).toHaveValue(""));
  });

  it("shows the sent message in the feed", async () => {
    let items: ChannelMessage[] = [];
    setup({
      "cb.channelMessages": () => ({ items, next_cursor: null, directory: directory() }),
      "cb.sendChannelMessage": () => {
        items = [sent()];
        return sent();
      },
    });
    await openThread();
    const box = await screen.findByRole("textbox", { name: "Message" });
    await userEvent.type(box, "hello there");
    await userEvent.click(screen.getByRole("button", { name: /send message/i }));
    expect(await screen.findByText("hello there")).toBeInTheDocument();
    expect(screen.queryByText("sending…")).toBeNull();
  });

  it("opens a mention picker on @ and inserts the choice with the keyboard", async () => {
    setup();
    await openThread();
    const box = await screen.findByRole("textbox", { name: "Message" });
    await userEvent.type(box, "hi @");
    const list = await screen.findByRole("listbox", { name: /mention someone/i });
    const names = within(list).getAllByRole("option").map((o) => o.textContent);
    expect(names[0]).toContain("@channel");
    expect(names.join(" ")).toContain("Priya Nair");
    expect(names.join(" ")).toContain("alpha");
    expect(names.join(" ")).not.toContain("Demo Lead"); // not yourself
    await userEvent.keyboard("{ArrowDown}");
    expect(within(list).getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{Enter}");
    expect(box).toHaveValue("hi @priya-nair ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(calls("cb.sendChannelMessage")).toHaveLength(0); // Enter picked, it did not send
  });

  it("narrows the picker as you type, picks by click, and closes on Escape", async () => {
    setup();
    await openThread();
    const box = await screen.findByRole("textbox", { name: "Message" });
    await userEvent.type(box, "@al");
    const list = await screen.findByRole("listbox");
    expect(within(list).getAllByRole("option")).toHaveLength(1);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    await userEvent.type(box, "p");
    await userEvent.click(await screen.findByRole("option", { name: /alpha/i }));
    expect(box).toHaveValue("@alpha ");
  });

  it("keeps the draft on failure and retries with the same idempotency key", async () => {
    let n = 0;
    setup({
      "cb.sendChannelMessage": () => {
        n += 1;
        if (n === 1) throw new PanelError("upstream_unreachable", "Cannot reach the ClaudeBridge server");
        return sent();
      },
    });
    await openThread();
    const box = await screen.findByRole("textbox", { name: "Message" });
    await userEvent.type(box, "hello there{Enter}");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/cannot reach/i);
    expect(box).toHaveValue("hello there"); // never lost
    await userEvent.click(within(alert).getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(calls("cb.sendChannelMessage")).toHaveLength(2));
    const [first, second] = calls("cb.sendChannelMessage").map((c) => c[1] as { idempotencyKey: string; text: string });
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.text).toBe(first.text);
    await waitFor(() => expect(box).toHaveValue(""));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("uses a fresh key for the next message", async () => {
    setup({ "cb.sendChannelMessage": () => sent() });
    await openThread();
    const box = await screen.findByRole("textbox", { name: "Message" });
    await userEvent.type(box, "one{Enter}");
    await waitFor(() => expect(box).toHaveValue(""));
    await userEvent.type(box, "two{Enter}");
    await waitFor(() => expect(calls("cb.sendChannelMessage")).toHaveLength(2));
    const keys = calls("cb.sendChannelMessage").map((c) => (c[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("replies to a message with in_reply_to and a quoted chip", async () => {
    setup({
      "cb.channelMessages": () => ({ items: [message("m1", PRIYA, "can you review?", 2)], next_cursor: null, directory: directory() }),
      "cb.sendChannelMessage": () => sent(),
    });
    await openThread();
    await userEvent.click(await screen.findByRole("button", { name: /reply to priya nair/i }));
    expect(screen.getByText(/replying to/i)).toHaveTextContent("can you review?");
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "yes{Enter}");
    await waitFor(() => expect(calls("cb.sendChannelMessage")).toHaveLength(1));
    expect(calls("cb.sendChannelMessage")[0][1]).toMatchObject({ inReplyToId: "m1", text: "yes" });
  });

  it("copies a message", async () => {
    setup({ "cb.channelMessages": () => ({ items: [message("m1", PRIYA, "copy me", 2)], next_cursor: null, directory: directory() }) });
    await openThread();
    await userEvent.click(await screen.findByRole("button", { name: /copy message from priya nair/i }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("copy me");
  });

  it("counts characters near the 4000 limit", async () => {
    setup();
    await openThread();
    const box = await screen.findByRole("textbox", { name: "Message" });
    expect(box).toHaveAttribute("maxlength", "4000");
    expect(screen.queryByText(/\/4000/)).toBeNull();
    await userEvent.click(box);
    await userEvent.paste("x".repeat(3600));
    expect(await screen.findByText("3600/4000")).toBeInTheDocument();
  });

  it.each([
    ["a viewer", { role: "viewer" as const }],
    ["manager preview", { previewManager: true }],
  ])("shows a read-only footer instead of the composer for %s", async (_label, over) => {
    setup({ "cb.session": () => session(over), "cb.channelMessages": () => ({ items: [message("m1", PRIYA, "hello", 2)], next_cursor: null, directory: directory() }) });
    await openThread();
    expect(await screen.findByText("Read-only view")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByRole("button", { name: /reply to/i })).toBeNull();
    // Reading still marks the conversation read: it only moves your own cursor.
    await waitFor(() => expect(calls("cb.markChannelRead")).toHaveLength(1));
  });
});

describe("narrow layout (220px)", () => {
  const files = import.meta.glob(["./ChatView.tsx", "./ThreadView.tsx", "./Composer.tsx", "./NewChannelView.tsx", "./NewDmView.tsx", "./MessageText.tsx", "./chatParts.tsx"], {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;

  it("uses no fixed or minimum widths wider than 220px in the chat views", () => {
    expect(Object.keys(files).length).toBe(7);
    for (const [file, src] of Object.entries(files)) {
      for (const m of src.matchAll(/\b(?:min-)?w-\[(\d+)px\]/g)) {
        expect(Number(m[1]), `${file}: ${m[0]}`).toBeLessThanOrEqual(220);
      }
      for (const m of src.matchAll(/\b(?:min-)?w-(\d+)\b/g)) {
        expect(Number(m[1]) * 4, `${file}: ${m[0]}`).toBeLessThanOrEqual(220);
      }
      expect(src, `${file} must not use dangerouslySetInnerHTML`).not.toMatch(/dangerouslySetInnerHTML/);
    }
  });

  it("lets long names and words truncate or wrap instead of widening the panel", async () => {
    const long = "w".repeat(80);
    setup({
      "cb.channels": () => [channel({ name: long, last_message: { id: "m", created_at: iso(1), sender: PRIYA, preview: long } })],
      "cb.channelMessages": () => ({ items: [message("m1", PRIYA, long, 1)], next_cursor: null, directory: directory() }),
    });
    await openChat();
    const row = await screen.findByRole("button", { name: new RegExp(`#${long}`) });
    expect(within(row).getByText(`#${long}`)).toHaveClass("truncate", "min-w-0");
    expect(row).toHaveClass("min-w-0");
    await userEvent.click(row);
    const log = await screen.findByRole("log");
    const text = await within(log).findByText(long);
    expect(text.className).toMatch(/break-words/);
    expect(log).toHaveClass("min-w-0", "overflow-x-hidden");
  });
});
