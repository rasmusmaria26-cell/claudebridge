import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../types/api";
import type { Channel, ChannelMessage, Directory, Participant, Reader, Reminder, Scheduled, Snippet } from "./chatTypes";
import { languageOf, looksLikeCode, parseFileRef, snippetRef, tomorrowNine } from "./chatTypes";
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

async function openThread() {
  render(<PanelApp />);
  await userEvent.click(await screen.findByRole("tab", { name: /^Chat/i }));
  await userEvent.click(await screen.findByRole("button", { name: /^#general/ }));
  await screen.findByRole("log");
}



const mineMsg = (id: string, text: string, over: Partial<ChannelMessage> = {}) => message(id, ME, text, 3, over);
const page = (items: ChannelMessage[]) => ({ "cb.channelMessages": () => ({ items, next_cursor: null, directory: directory(), readers: [] }) });
const viewerSession = { "cb.session": () => session({ role: "viewer", workspaces: [{ id: W1, name: "Acme Team", role: "viewer" }] }) };

beforeEach(() => {
  h.request.mockReset();
  h.event = null;
});

describe("edit, delete and pin", () => {
  it("edits my own message inline and shows (edited)", async () => {
    setup({ ...page([mineMsg("m1", "fix the typpo")]), "cb.editMessage": () => ({ ...mineMsg("m1", "fix the typo"), edited_at: iso(0) }) });
    await openThread();
    await userEvent.click(await screen.findByRole("button", { name: "Edit your message" }));
    const box = screen.getByRole("textbox", { name: "Edit message" });
    await userEvent.clear(box);
    await userEvent.type(box, "fix the typo");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls("cb.editMessage")).toHaveLength(1));
    expect(calls("cb.editMessage")[0][1]).toEqual({ channelId: "c-general", messageId: "m1", text: "fix the typo" });
    expect(await screen.findByText(/fix the typo/)).toBeInTheDocument();
    expect(screen.getByText("(edited)")).toBeInTheDocument();
  });

  it("Escape cancels an edit and a failed edit rolls back with an alert", async () => {
    setup({ ...page([mineMsg("m1", "original")]), "cb.editMessage": () => { throw new PanelError("forbidden", "nope"); } });
    await openThread();
    await userEvent.click(await screen.findByRole("button", { name: "Edit your message" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Edit message" }), "{Escape}");
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();
    expect(calls("cb.editMessage")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Edit your message" }));
    const box = screen.getByRole("textbox", { name: "Edit message" });
    await userEvent.clear(box);
    await userEvent.type(box, "changed{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("nope");
    expect(screen.getByText("original")).toBeInTheDocument();
    expect(screen.queryByText("(edited)")).toBeNull();
  });

  it("asks before deleting, then shows a tombstone with no actions", async () => {
    setup({ ...page([mineMsg("m1", "oops pasted a key")]), "cb.deleteMessage": () => ({ ok: true }) });
    await openThread();
    await userEvent.click(await screen.findByRole("button", { name: "Delete your message" }));
    expect(screen.getByRole("alertdialog", { name: "Confirm delete" })).toBeInTheDocument();
    expect(calls("cb.deleteMessage")).toHaveLength(0);
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("oops pasted a key")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Delete your message" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls("cb.deleteMessage")).toHaveLength(1));
    expect(calls("cb.deleteMessage")[0][1]).toEqual({ channelId: "c-general", messageId: "m1" });
    expect(await screen.findByText("This message was deleted")).toBeInTheDocument();
    expect(screen.queryByText("oops pasted a key")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit your message" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Copy message/ })).toBeNull();
  });

  it("offers edit and delete only on my own messages", async () => {
    setup(page([message("m1", PRIYA, "hi", 5), mineMsg("m2", "mine")]));
    await openThread();
    await screen.findByText("mine");
    expect(screen.getAllByRole("button", { name: "Edit your message" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Delete your message" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: /^Pin message from/ })).toHaveLength(2); // anyone can pin
  });

  it("pins a message, shows the 📌 mark, lists it in the pinned bar, and unpins from there", async () => {
    let pinned: ChannelMessage | null = null;
    setup({
      "cb.channelMessages": () => ({ items: [pinned ?? message("m1", PRIYA, "deploy checklist: https://x.test", 5)], next_cursor: null, directory: directory(), readers: [] }),
      "cb.pinMessage": (i) => {
        const on = (i as { on: boolean }).on;
        pinned = message("m1", PRIYA, "deploy checklist: https://x.test", 5, { pinned: on ? { at: iso(0), by: ME.name } : null });
        return pinned;
      },
      "cb.pinnedMessages": () => (pinned?.pinned ? [pinned] : []),
    });
    await openThread();
    expect(screen.queryByTestId("pins")).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "Pin message from Priya Nair" }));
    await waitFor(() => expect(calls("cb.pinMessage")[0]?.[1]).toEqual({ channelId: "c-general", messageId: "m1", on: true }));
    expect(await screen.findByText(/Pinned/, { selector: "[data-pinned] ,[data-pinned]" })).toBeInTheDocument();
    const bar = await screen.findByTestId("pins");
    expect(bar).toHaveTextContent("1 pinned");
    await userEvent.click(within(bar).getByRole("button", { name: /1 pinned/ }));
    expect(within(bar).getByText(/deploy checklist/)).toBeInTheDocument();
    await userEvent.click(within(bar).getByRole("button", { name: "Unpin message from Priya Nair" }));
    await waitFor(() => expect(calls("cb.pinMessage")[1]?.[1]).toMatchObject({ on: false }));
    await waitFor(() => expect(screen.queryByTestId("pins")).toBeNull());
  });

  it("viewers see edited marks, tombstones and pins but get no controls", async () => {
    setup({
      ...viewerSession,
      ...page([mineMsg("m1", "kept", { edited_at: iso(1), pinned: { at: iso(2), by: "Priya Nair" } }), message("m2", PRIYA, "", 4, { deleted: true })]),
      "cb.pinnedMessages": () => [mineMsg("m1", "kept")],
    });
    await openThread();
    expect(await screen.findByText("(edited)")).toBeInTheDocument();
    expect(screen.getByText("This message was deleted")).toBeInTheDocument();
    expect(await screen.findByTestId("pins")).toBeInTheDocument();
    for (const name of [/^Edit your message/, /^Delete your message/, /^Pin message/, /^Unpin message/, /^Reply to/]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByTestId("reaction-bar")).toBeNull();
  });

  it("Preview as Manager hides edit, delete, pin and the emoji bar", async () => {
    setup({ "cb.session": () => session({ previewManager: true }), ...page([mineMsg("m1", "mine")]) });
    await openThread();
    await screen.findByText("mine");
    expect(screen.queryByRole("button", { name: "Edit your message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete your message" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Pin message/ })).toBeNull();
    expect(screen.queryByTestId("reaction-bar")).toBeNull();
  });

  it("refetches on message_edited / message_deleted / pinned events", async () => {
    let text = "before";
    setup({ "cb.channelMessages": () => ({ items: [message("m1", PRIYA, text, 5)], next_cursor: null, directory: directory(), readers: [] }) });
    await openThread();
    expect(await screen.findByText("before")).toBeInTheDocument();
    text = "after";
    act(() => h.event?.({ kind: "channel.message_edited", resource_type: "channel", resource_id: "c-general", data: { message_id: "m1" } }));
    expect(await screen.findByText("after", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(calls("cb.pinnedMessages").length).toBeGreaterThanOrEqual(2); // pins refresh with the same tick
  });

  it("puts the quick emoji above and Reply, Copy, Remind me below the bubble", async () => {
    setup(page([message("m1", PRIYA, "hello", 5)]));
    await openThread();
    const bubble = (await screen.findByText("hello")).closest("div")!;
    const bar = screen.getByTestId("reaction-bar");
    const reply = screen.getByRole("button", { name: "Reply to Priya Nair" });
    expect(bar.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bubble.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Copy message/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Remind me about/ })).toBeInTheDocument();
  });
});
