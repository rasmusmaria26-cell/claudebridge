import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../types/api";
import type { Channel, ChannelMessage, Directory, Participant, Reader, Reminder, Scheduled, Snippet } from "./chatTypes";
import { languageOf, looksLikeCode, parseFileRef, snippetRef, tomorrowNine } from "./chatTypes";
import PanelApp from "./PanelApp";
import { MessageStatus, seenBy } from "./ThreadView";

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

async function openThread() {
  render(<PanelApp />);
  await userEvent.click(await screen.findByRole("tab", { name: /^Chat/i }));
  await userEvent.click(await screen.findByRole("button", { name: /^#general/ }));
  await screen.findByRole("log");
}

const typingEvent = (state: string, actor: Participant = PRIYA, channelId = "c-general") => ({
  kind: "channel.typing",
  resource_type: "channel",
  resource_id: channelId,
  data: { actor, state },
});

beforeEach(() => {
  h.request.mockReset();
  h.event = null;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("snippet helpers", () => {
  it("parses file references and formats them", () => {
    expect(parseFileRef("src/auth.ts:10-28")).toEqual({ path: "src/auth.ts", start: 10, end: 28 });
    expect(parseFileRef("src/auth.ts:L10-L28")).toEqual({ path: "src/auth.ts", start: 10, end: 28 });
    expect(parseFileRef("src/auth.ts:7")).toEqual({ path: "src/auth.ts", start: 7 });
    expect(parseFileRef("hello world")).toBeNull();
    expect(snippetRef(SNIP)).toBe("src/auth.ts:L10-28");
    expect(snippetRef({ file_path: "a.py", start_line: 3 })).toBe("a.py:L3");
    expect(snippetRef({ file_path: "a.py" })).toBe("a.py");
    expect(languageOf("src/auth.ts")).toBe("typescript");
    expect(looksLikeCode("a\nb\nc")).toBe(true);
    expect(looksLikeCode("just a sentence")).toBe(false);
  });

  it("counts a reader as having seen every message at or before their read cursor", () => {
    const m = message("a", ME, "hi", 10);
    const r = (id: string, name: string, minAgo: number): Reader => ({ kind: "user", id, name, last_read_at: iso(minAgo) });
    expect(seenBy(m, [r("x", "X", 0), r("y", "Y", 15), r("z", "Z", 10)]).map((x) => x.name)).toEqual(["X", "Z"]);
    expect(seenBy(m, [])).toEqual([]);
  });
});

describe("emoji picker", () => {
  it("inserts an emoji at the cursor, keeps the text, and sends it", async () => {
    setup({ "cb.sendChannelMessage": () => message("e1", ME, "ship 🚀 it", 0) });
    await openThread();
    const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    await userEvent.type(box, "ship  it");
    box.setSelectionRange(5, 5);
    await userEvent.click(screen.getByRole("button", { name: "Emoji" }));
    await userEvent.click(screen.getByRole("tab", { name: "Work" }));
    await userEvent.click(screen.getByRole("button", { name: "ship launch" }));
    expect(box.value).toBe("ship 🚀 it");
    await userEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(calls("cb.sendChannelMessage")[0][1]).toMatchObject({ text: "ship 🚀 it" }));
  });

  it("switches category, searches by name, and closes when another popover opens", async () => {
    setup();
    await openThread();
    await userEvent.click(screen.getByRole("button", { name: "Emoji" }));
    expect(screen.getByRole("button", { name: "grinning" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Work" }));
    expect(screen.getByRole("button", { name: "bug" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "grinning" })).toBeNull();
    await userEvent.type(screen.getByLabelText("Search emoji"), "heart");
    expect(screen.getByRole("button", { name: "heart eyes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "purple heart" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Search emoji"), "zzzz");
    expect(screen.getByText("No emoji match.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Attach code" }));
    expect(screen.queryByRole("group", { name: "Emoji" })).toBeNull();
  });

  it("is not offered to viewers or in manager preview", async () => {
    setup({ "cb.session": () => session({ role: "viewer" }) });
    await openThread();
    expect(screen.queryByRole("button", { name: "Emoji" })).toBeNull();
  });
});

describe("code snippets", () => {
  it("attaches code with a file, lines and language, and sends it without text", async () => {
    setup({ "cb.sendChannelMessage": () => message("s1", ME, "", 0, { snippet: SNIP }) });
    await openThread();
    await userEvent.click(screen.getByRole("button", { name: "Attach code" }));
    await userEvent.type(screen.getByLabelText("File path"), "src/auth.ts:10-28");
    await userEvent.type(screen.getByLabelText("Code"), "const a = 1;");
    await userEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(calls("cb.sendChannelMessage")).toHaveLength(1));
    expect(calls("cb.sendChannelMessage")[0][1]).toMatchObject({
      channelId: "c-general",
      text: "",
      snippet: { file_path: "src/auth.ts", start_line: 10, end_line: 28, language: "typescript", code: "const a = 1;" },
    });
  });

  it("asks for the missing pieces instead of sending a half snippet", async () => {
    setup();
    await openThread();
    await userEvent.click(screen.getByRole("button", { name: "Attach code" }));
    await userEvent.type(screen.getByLabelText("Code"), "x = 1");
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "see this{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(/file path/i);
    expect(calls("cb.sendChannelMessage")).toHaveLength(0);
  });

  it("opens the attach panel when multi-line code is pasted, and fills the path from a pasted path:line", async () => {
    setup();
    await openThread();
    const box = screen.getByRole("textbox", { name: "Message" });
    await userEvent.click(box);
    await userEvent.paste("function f() {\n  return 1;\n}");
    expect(await screen.findByLabelText("Code")).toHaveValue("function f() {\n  return 1;\n}");
    expect(box).toHaveValue("");
    await userEvent.click(box);
    await userEvent.paste("src/app.ts:5-9");
    expect(screen.getByLabelText("File path")).toHaveValue("src/app.ts");
    expect(screen.getByLabelText("Start line")).toHaveValue("5");
    expect(screen.getByLabelText("End line")).toHaveValue("9");
    expect(box).toHaveValue("");
  });

  it("renders a snippet card with file:lines, Copy, and a block that scrolls inside the card", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    setup({ "cb.channelMessages": () => ({ items: [message("m1", PRIYA, "", 2, { snippet: SNIP })], next_cursor: null, directory: directory(), readers: [] }) });
    await openThread();
    const card = await screen.findByTestId("snippet-card");
    expect(within(card).getByRole("button", { name: /open src\/auth\.ts:L10-28 in orca/i })).toHaveTextContent("src/auth.ts:L10-28");
    const pre = card.querySelector("pre") as HTMLElement;
    expect(pre.textContent).toContain("export function login()");
    expect(pre.className).toMatch(/overflow-auto/);
    expect(pre.className).toMatch(/whitespace-pre\b/);
    expect(card.className).toMatch(/overflow-hidden/);
    expect(card.className).toMatch(/min-w-0/);
    await userEvent.click(within(card).getByRole("button", { name: /copy code/i }));
    expect(writeText).toHaveBeenCalledWith(SNIP.code);
  });

  it("opens the file in ORCA, and says so when no workspace matches", async () => {
    let opened = true;
    setup({
      "cb.channelMessages": () => ({ items: [message("m1", PRIYA, "see", 2, { snippet: SNIP })], next_cursor: null, directory: directory(), readers: [] }),
      "cb.openFile": () => ({ opened }),
    });
    await openThread();
    const card = await screen.findByTestId("snippet-card");
    await userEvent.click(within(card).getByRole("button", { name: /open src\/auth\.ts/i }));
    await waitFor(() => expect(calls("cb.openFile")).toHaveLength(1));
    expect(calls("cb.openFile")[0][1]).toEqual({ path: "src/auth.ts", line: 10 });
    expect(within(card).queryByRole("status")).toBeNull();
    opened = false;
    await userEvent.click(within(card).getByRole("button", { name: /open src\/auth\.ts/i }));
    expect(await within(card).findByRole("status")).toHaveTextContent(/no matching orca workspace/i);
  });
});

describe("typing indicators", () => {
  it("sends typing at most every 3 seconds and stopped on blur and on send", async () => {
    setup({ "cb.sendChannelMessage": () => message("s1", ME, "hi", 0) });
    await openThread();
    const box = screen.getByRole("textbox", { name: "Message" });
    await userEvent.type(box, "hello there");
    expect(calls("cb.setTyping")).toEqual([["cb.setTyping", { channelId: "c-general", state: "typing" }]]);
    await userEvent.tab(); // blur
    await waitFor(() => expect(calls("cb.setTyping")).toHaveLength(2));
    expect(calls("cb.setTyping")[1][1]).toEqual({ channelId: "c-general", state: "stopped" });
    await userEvent.type(box, "again{Enter}");
    await waitFor(() => expect(calls("cb.sendChannelMessage")).toHaveLength(1));
    await waitFor(() => expect(calls("cb.setTyping").map((c) => (c[1] as any).state)).toEqual(["typing", "stopped", "typing", "stopped"]));
  });

  it("shows who is typing, ignores yourself, and expires after about six seconds", async () => {
    setup();
    await openThread();
    const line = screen.getByTestId("typing-indicator");
    expect(line).toHaveTextContent("");
    await waitFor(() => expect(calls("cb.markChannelRead")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 100)); // let the read refresh settle
    const channelCalls = calls("cb.channels").length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    act(() => h.event?.(typingEvent("typing", ME)));
    expect(line).toHaveTextContent("");
    act(() => h.event?.(typingEvent("typing")));
    expect(line).toHaveTextContent("Priya Nair is typing…");
    expect(line.className).toMatch(/truncate/);
    act(() => void vi.advanceTimersByTime(4000));
    expect(line).toHaveTextContent("Priya Nair is typing…");
    act(() => void vi.advanceTimersByTime(2500));
    expect(line).toHaveTextContent("");
    expect(calls("cb.channels")).toHaveLength(channelCalls); // typing never refetches
  });

  it("shows an agent as processing, clears on stopped, and ignores other channels", async () => {
    setup();
    await openThread();
    const line = screen.getByTestId("typing-indicator");
    act(() => h.event?.(typingEvent("processing", ALPHA)));
    expect(line).toHaveTextContent("alpha is processing…");
    act(() => h.event?.(typingEvent("typing", PRIYA)));
    expect(line).toHaveTextContent("alpha and Priya Nair are typing…");
    act(() => h.event?.(typingEvent("stopped", ALPHA)));
    act(() => h.event?.(typingEvent("stopped", PRIYA)));
    expect(line).toHaveTextContent("");
    act(() => h.event?.(typingEvent("typing", PRIYA, "c-other")));
    expect(line).toHaveTextContent("");
  });
});

describe("message status (tick and eye)", () => {
  it("shows a tick on my message until someone has seen it, then an eye, never the words 'Seen by'", async () => {
    setup({
      "cb.channelMessages": () => ({
        items: [message("m2", ME, "second", 2), message("m1", ME, "first", 10)],
        next_cursor: null,
        directory: directory(),
        readers: [{ kind: "user", id: MARCO.id, name: MARCO.name, last_read_at: iso(5) }],
      }),
    });
    await openThread();
    const second = (await screen.findByText("second")).closest("[data-message-id]") as HTMLElement;
    const first = screen.getByText("first").closest("[data-message-id]") as HTMLElement;
    expect(within(second).getByRole("img", { name: "Sent" })).toHaveAttribute("data-status", "sent");
    expect(within(first).getByRole("img", { name: "Seen by Marco Rossi" })).toHaveAttribute("data-status", "seen");
    expect(screen.queryByText(/seen by/i)).toBeNull(); // the names live only in the tooltip
  });

  it("shows no status under other people's messages", async () => {
    setup({ "cb.channelMessages": () => ({ items: [message("m1", PRIYA, "theirs", 3)], next_cursor: null, directory: directory(), readers: [] }) });
    await openThread();
    await screen.findByText("theirs");
    expect(screen.queryByRole("img", { name: "Sent" })).toBeNull();
  });

  it("blinks when a message turns seen, but not when it was already seen on arrival", () => {
    vi.useFakeTimers();
    try {
      const reader: Reader = { kind: "user", id: MARCO.id, name: MARCO.name, last_read_at: iso(0) };
      const { rerender } = render(<MessageStatus readers={[]} />);
      expect(screen.getByRole("img", { name: "Sent" })).not.toHaveAttribute("data-blink");
      rerender(<MessageStatus readers={[reader]} />);
      const eye = screen.getByRole("img", { name: "Seen by Marco Rossi" });
      expect(eye).toHaveAttribute("data-blink", "true");
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(eye).not.toHaveAttribute("data-blink");
    } finally {
      vi.useRealTimers();
    }
    const { container } = render(<MessageStatus readers={[{ kind: "user", id: "u", name: "U", last_read_at: iso(0) }]} />);
    expect(container.querySelector("[data-blink]")).toBeNull();
  });
});

describe("remind me", () => {
  it("sets a reminder from a chat message with the quick presets", async () => {
    setup({ "cb.createReminder": () => ({}) });
    await openThread();
    const before = Date.now();
    await userEvent.click(await screen.findByRole("button", { name: /remind me about message from priya nair/i }));
    expect(screen.getByRole("button", { name: "In 30m" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "In 2h" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tomorrow 9:00 AM" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "In 30m" }));
    await waitFor(() => expect(calls("cb.createReminder")).toHaveLength(1));
    const body = calls("cb.createReminder")[0][1] as Record<string, any>;
    expect(body).toMatchObject({ resourceType: "channel_message", resourceId: "m1", channelId: "c-general" });
    expect(Date.parse(body.remindAt) - before).toBeGreaterThan(29 * 60_000);
    expect(Date.parse(body.remindAt) - before).toBeLessThan(31 * 60_000);
    expect(await screen.findByText(/reminder set for/i)).toBeInTheDocument();
  });

  it("Tomorrow 9:00 AM is 09:00 local tomorrow, sent as UTC", async () => {
    setup({ "cb.createReminder": () => ({}) });
    await openThread();
    await userEvent.click(await screen.findByRole("button", { name: /remind me about message/i }));
    await userEvent.click(screen.getByRole("button", { name: "Tomorrow 9:00 AM" }));
    await waitFor(() => expect(calls("cb.createReminder")).toHaveLength(1));
    const at = new Date((calls("cb.createReminder")[0][1] as any).remindAt);
    expect(at.toISOString()).toBe((calls("cb.createReminder")[0][1] as any).remindAt);
    expect(at.getHours()).toBe(9);
    expect(at.getMinutes()).toBe(0);
    expect(Math.round((at.getTime() - Date.now()) / 3_600_000)).toBeGreaterThan(-1);
    expect(tomorrowNine(Date.parse("2026-12-15T20:00:00Z"))).toMatch(/Z$/);
  });

  it("adds Remind me to a needs-review card (task) for members and viewers, but not in manager preview", async () => {
    const queue = { items: [{ id: "t-1", project_id: "p-1", assigned_agent_id: null, title: "Add invoices", status: "submitted", priority: "normal" }], next_cursor: null };
    setup({ "cb.queue": () => queue, "cb.createReminder": () => ({}) });
    const first = render(<PanelApp />);
    await userEvent.click(await screen.findByRole("button", { name: /remind me about task add invoices/i }));
    await userEvent.click(screen.getByRole("button", { name: "In 2h" }));
    await waitFor(() => expect(calls("cb.createReminder")).toHaveLength(1));
    expect(calls("cb.createReminder")[0][1]).toMatchObject({ resourceType: "task", resourceId: "t-1" });
    first.unmount();

    setup({ "cb.session": () => session({ role: "viewer" }), "cb.queue": () => queue });
    const viewer = render(<PanelApp />);
    expect(await screen.findByRole("button", { name: /remind me about task/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^approve/i })).toBeNull();
    viewer.unmount();

    setup({ "cb.session": () => session({ previewManager: true }), "cb.queue": () => queue });
    render(<PanelApp />);
    await screen.findByText("Add invoices");
    expect(screen.queryByRole("button", { name: /remind me about/i })).toBeNull();
  });

  it("adds Remind me and Ask in chat to the task detail", async () => {
    const t = { id: "t-1", project_id: "p-1", assigned_agent_id: "a-1", title: "Add invoices", status: "submitted", priority: "normal" };
    setup({
      "cb.tasks": () => ({ items: [t], next_cursor: null }),
      "cb.task": () => ({
        ...t,
        description: null,
        acceptance_criteria: [],
        events: [],
        results: [{ id: "r1", task_id: "t-1", agent_id: "a-1", result_summary: "Added the endpoints", git_branch: "feat/invoices", git_commit: "abcdef1234567", test_results: {}, created_at: iso(3) }],
      }),
      "cb.createReminder": () => ({}),
    });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^Tasks/i }));
    await userEvent.click(await screen.findByText("Add invoices"));
    await userEvent.click(await screen.findByRole("button", { name: /remind me about task add invoices/i }));
    await userEvent.click(screen.getByRole("button", { name: "In 30m" }));
    await waitFor(() => expect(calls("cb.createReminder")).toHaveLength(1));

    await userEvent.click(screen.getByRole("button", { name: "Ask in chat" }));
    await userEvent.click(await screen.findByRole("button", { name: /general/ }));
    const box = (await screen.findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement;
    expect(box.value).toContain('About task "Add invoices"');
    expect(box.value).toContain("Branch: feat/invoices @ abcdef1234");
    expect(box.value).toContain("Result: Added the endpoints");
  });
});

describe("reminders list", () => {
  const rem = (over: Partial<Reminder>): Reminder => ({
    id: "r-1",
    resource_type: "task",
    resource_id: "t-1",
    channel_id: null,
    note: "Task: Add invoices",
    remind_at: iso(1),
    status: "fired",
    fired_at: iso(1),
    created_at: iso(60),
    ...over,
  });

  it("shows due reminders highlighted above upcoming ones, dismisses, and refreshes on reminder.due", async () => {
    let list = [rem({}), rem({ id: "r-2", status: "pending", note: "Message from Priya", resource_type: "channel_message", remind_at: new Date(Date.now() + 3_600_000).toISOString() })];
    setup({ "cb.reminders": () => list, "cb.dismissReminder": () => ({}) });
    render(<PanelApp />);
    const section = (await screen.findByRole("region", { name: /^Reminders/ })) as HTMLElement;
    const items = within(section).getAllByRole("listitem");
    expect(items[0]).toHaveAttribute("data-due", "true");
    expect(items[1]).toHaveAttribute("data-due", "false");
    expect(within(items[0]).getByText("due")).toBeInTheDocument();

    await userEvent.click(within(section).getByRole("button", { name: /dismiss reminder: task: add invoices/i }));
    expect(calls("cb.dismissReminder")[0][1]).toEqual({ id: "r-1" });

    const before = calls("cb.reminders").length;
    list = [list[1]];
    act(() => h.event?.({ kind: "reminder.due", resource_type: "reminder", resource_id: "r-2", data: {} }));
    await waitFor(() => expect(calls("cb.reminders").length).toBeGreaterThan(before));
    await waitFor(() => expect(within(screen.getByRole("region", { name: /^Reminders/ })).getAllByRole("listitem")).toHaveLength(1));
  });

  it("lets a viewer dismiss but not Preview as Manager", async () => {
    setup({ "cb.session": () => session({ role: "viewer" }), "cb.reminders": () => [rem({})] });
    const first = render(<PanelApp />);
    expect(await screen.findByRole("button", { name: /dismiss reminder/i })).toBeInTheDocument();
    first.unmount();
    setup({ "cb.session": () => session({ previewManager: true }), "cb.reminders": () => [rem({})] });
    render(<PanelApp />);
    await screen.findByRole("region", { name: /^Reminders/ });
    expect(screen.queryByRole("button", { name: /dismiss reminder/i })).toBeNull();
  });

  it("is hidden when there are none", async () => {
    setup();
    render(<PanelApp />);
    await screen.findByText(/team pulse/i);
    expect(screen.queryByRole("region", { name: /^Reminders/ })).toBeNull();
  });
});

describe("scheduled messages", () => {
  it("schedules with In 1h and clears the draft", async () => {
    setup({ "cb.scheduleMessage": () => ({}) });
    await openThread();
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "ship it");
    await userEvent.click(screen.getByRole("button", { name: "Schedule send" }));
    const before = Date.now();
    await userEvent.click(screen.getByRole("button", { name: "In 1h" }));
    await waitFor(() => expect(calls("cb.scheduleMessage")).toHaveLength(1));
    const body = calls("cb.scheduleMessage")[0][1] as Record<string, any>;
    expect(body).toMatchObject({ channelId: "c-general", text: "ship it" });
    expect(Date.parse(body.sendAt) - before).toBeGreaterThan(59 * 60_000);
    expect(calls("cb.sendChannelMessage")).toHaveLength(0);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(""));
    expect(await screen.findByText(/^Scheduled for/)).toBeInTheDocument();
  });

  it("converts a custom local date and time to UTC, and rejects the past", async () => {
    setup({ "cb.scheduleMessage": () => ({}) });
    await openThread();
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "later");
    await userEvent.click(screen.getByRole("button", { name: "Schedule send" }));
    const d = new Date(Date.now() + 3 * 86_400_000);
    d.setHours(14, 30, 0, 0);
    const pad = (n: number) => String(n).padStart(2, "0");
    const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T14:30`;
    fireEvent.change(screen.getByLabelText("Send at"), { target: { value: local } });
    await userEvent.click(screen.getByRole("button", { name: "Schedule" }));
    await waitFor(() => expect(calls("cb.scheduleMessage")).toHaveLength(1));
    expect((calls("cb.scheduleMessage")[0][1] as any).sendAt).toBe(d.toISOString());

    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "again");
    await userEvent.click(screen.getByRole("button", { name: "Schedule send" }));
    fireEvent.change(screen.getByLabelText("Send at"), { target: { value: "2001-01-01T09:00" } });
    await userEvent.click(screen.getByRole("button", { name: "Schedule" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/future/i);
    expect(calls("cb.scheduleMessage")).toHaveLength(1);
  });

  it("shows an 'N scheduled' pill that expands and cancels", async () => {
    let rows: Scheduled[] = [
      { id: "s-1", channel_id: "c-general", text: "standup notes", snippet: null, in_reply_to_id: null, send_at: new Date(Date.now() + 3_600_000).toISOString(), status: "pending", error: null, created_at: iso(1), sent_at: null },
    ];
    setup({ "cb.scheduledMessages": () => rows, "cb.cancelScheduledMessage": () => ((rows = []), {}) });
    await openThread();
    const pill = await screen.findByRole("button", { name: /1 scheduled/ });
    expect(pill).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("standup notes")).toBeNull();
    await userEvent.click(pill);
    expect(screen.getByText("standup notes")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /cancel scheduled message: standup notes/i }));
    await waitFor(() => expect(calls("cb.cancelScheduledMessage")).toHaveLength(1));
    expect(calls("cb.cancelScheduledMessage")[0][1]).toEqual({ id: "s-1" });
    await waitFor(() => expect(screen.queryByRole("button", { name: /scheduled/ })).toBeNull());
  });
});

describe("read-only enforcement", () => {
  it.each([
    ["a viewer", { role: "viewer" as const }],
    ["manager preview", { previewManager: true }],
  ])("%s gets no compose, attach, schedule, typing or scheduled list", async (_label, over) => {
    setup({ "cb.session": () => session(over) });
    await openThread();
    expect(screen.getByRole("note")).toHaveTextContent(/read-only view/i);
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Attach code" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Schedule send" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^reply to/i })).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls("cb.setTyping")).toHaveLength(0);
    expect(calls("cb.scheduledMessages")).toHaveLength(0);
    expect(calls("cb.scheduleMessage")).toHaveLength(0);
  });

  it("a viewer can still see snippets and the seen eye and set reminders; manager preview cannot set them", async () => {
    const data = () => ({
      items: [message("m1", ME, "", 3, { snippet: SNIP })],
      next_cursor: null,
      directory: directory(),
      readers: [{ kind: "user" as const, id: MARCO.id, name: MARCO.name, last_read_at: iso(0) }],
    });
    setup({ "cb.session": () => session({ role: "viewer" }), "cb.channelMessages": data });
    const first = render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^Chat/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^#general/ }));
    expect(await screen.findByTestId("snippet-card")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /seen by marco rossi/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /remind me about message/i })).toBeInTheDocument();
    first.unmount();

    setup({ "cb.session": () => session({ previewManager: true }), "cb.channelMessages": data });
    render(<PanelApp />);
    await userEvent.click(await screen.findByRole("tab", { name: /^Chat/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^#general/ }));
    await screen.findByTestId("snippet-card");
    expect(screen.queryByRole("button", { name: /remind me about message/i })).toBeNull();
  });
});

describe("narrow layout (220px)", () => {
  const files = import.meta.glob(["./collab.tsx", "./Composer.tsx", "./ThreadView.tsx"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

  it("uses no fixed widths over 220px and never injects HTML", () => {
    expect(Object.keys(files)).toHaveLength(3);
    for (const [file, src] of Object.entries(files)) {
      for (const m of src.matchAll(/\b(?:min-)?w-\[(\d+)px\]/g)) expect(Number(m[1]), `${file}: ${m[0]}`).toBeLessThanOrEqual(220);
      for (const m of src.matchAll(/\b(?:min-)?w-(\d+)\b/g)) expect(Number(m[1]) * 4, `${file}: ${m[0]}`).toBeLessThanOrEqual(220);
      expect(src).not.toMatch(/dangerouslySetInnerHTML/);
    }
  });

  it("keeps the composer controls inside the column: wrapped presets, full-width inputs, truncating chips", async () => {
    setup();
    await openThread();
    await userEvent.click(screen.getByRole("button", { name: "Attach code" }));
    const group = screen.getByRole("group", { name: "Attach code" });
    expect(group).toHaveClass("min-w-0");
    expect(screen.getByLabelText("File path")).toHaveClass("w-full", "min-w-0");
    expect(screen.getByLabelText("Code")).toHaveClass("w-full", "min-w-0", "overflow-auto");
    await userEvent.click(screen.getByRole("button", { name: "Schedule send" }));
    const sched = screen.getByRole("group", { name: "Schedule send" });
    expect(sched.querySelector(".flex-wrap")).not.toBeNull();
    expect(screen.getByLabelText("Send at")).toHaveClass("w-full", "min-w-0");
  });
});
