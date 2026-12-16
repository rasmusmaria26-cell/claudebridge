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


const reactEvent = { kind: "channel.reaction", resource_type: "channel", resource_id: "c-general", data: { message_id: "m1" } };
const R = (emoji: string, count: number, mine: boolean, by: string[] = []) => ({ emoji, count, reacted_by_me: mine, by });
const withReactions = (reactions: unknown[]) => ({
  "cb.channelMessages": () => ({ items: [message("m1", PRIYA, "hello", 5, { reactions } as Partial<ChannelMessage>)], next_cursor: null, directory: directory(), readers: [] }),
});

beforeEach(() => {
  h.request.mockReset();
  h.event = null;
});

describe("message reactions", () => {
  it("bubble wrappers are full width so short text and emoji keep one line; bar buttons never squish", async () => {
    setup({
      "cb.channelMessages": () => ({
        items: [message("m1", PRIYA, "\u{1F62D}\u{1F62D}", 5), message("m2", ME, "bimbilikabilapi", 4)],
        next_cursor: null,
        directory: directory(),
        readers: [],
      }),
    });
    await openThread();
    const wraps = document.querySelectorAll('[data-bubble-wrap="true"]');
    expect(wraps.length).toBeGreaterThanOrEqual(2);
    wraps.forEach((w) => expect(w).toHaveClass("w-full", "min-w-0"));
    const bubble = screen.getByText("bimbilikabilapi").closest("div.rounded-2xl") as HTMLElement;
    expect(bubble).toHaveClass("max-w-[88%]", "break-words", "px-2.5", "py-1.5");
    expect(bubble.className).not.toContain("overflow-wrap:anywhere");
    const bars = await screen.findAllByTestId("reaction-bar");
    expect(bars[0]).toHaveClass("flex-wrap", "gap-1", "max-w-full", "bottom-full");
    within(bars[0]).getAllByRole("button").forEach((b) => expect(b).toHaveClass("shrink-0", "inline-flex", "items-center", "justify-center", "h-6", "w-6"));
    expect(screen.getByRole("log")).toHaveClass("overflow-x-hidden");
  });

  it("shows the quick emoji directly (no React button); one tap sends cb.reactToMessage on", async () => {
    setup({ "cb.reactToMessage": () => [R("👍", 1, true, ["Demo Lead"])] });
    await openThread();
    expect(screen.queryByRole("button", { name: /^React to message/ })).toBeNull();
    expect(await screen.findByTestId("reaction-bar")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "React with 👍" }));
    await waitFor(() => expect(calls("cb.reactToMessage")).toHaveLength(1));
    expect(calls("cb.reactToMessage")[0][1]).toEqual({ channelId: "c-general", messageId: "m1", emoji: "👍", on: true });
    const chip = await screen.findByRole("button", { name: /👍 1/ });
    expect(chip).toHaveAttribute("aria-pressed", "true");
  });

  it('"+" opens the full emoji picker under the message and picking reacts', async () => {
    setup({ "cb.reactToMessage": () => [R("🤗", 1, true, ["Demo Lead"])] });
    await openThread();
    await userEvent.click(await screen.findByRole("button", { name: "More emoji" }));
    const more = await screen.findByTestId("more-emoji");
    await userEvent.click(within(more).getByRole("button", { name: "hug" }));
    await waitFor(() => expect(calls("cb.reactToMessage")[0]?.[1]).toMatchObject({ emoji: "🤗", on: true }));
    expect(screen.queryByTestId("more-emoji")).toBeNull();
  });

  it("renders chip counts, highlights mine, and clicking my chip turns it off", async () => {
    setup({ ...withReactions([R("👍", 2, true, ["Demo Lead", "Priya Nair"]), R("🎉", 1, false, ["Marco Rossi"])]), "cb.reactToMessage": () => [R("👍", 1, false, ["Priya Nair"]), R("🎉", 1, false, ["Marco Rossi"])] });
    await openThread();
    const mine = await screen.findByRole("button", { name: /👍 2/ });
    expect(mine).toHaveAttribute("data-reacted", "true");
    expect(screen.getByRole("button", { name: /🎉 1/ })).toHaveAttribute("data-reacted", "false");
    await userEvent.click(mine);
    await waitFor(() => expect(calls("cb.reactToMessage")).toHaveLength(1));
    expect(calls("cb.reactToMessage")[0][1]).toMatchObject({ emoji: "👍", on: false });
    await waitFor(() => expect(screen.getByRole("button", { name: /👍 1/ })).toHaveAttribute("data-reacted", "false"));
  });

  it("updates optimistically and rolls back with an alert on failure", async () => {
    let fail!: (e: Error) => void;
    setup({ ...withReactions([R("🎉", 1, false, ["Marco Rossi"])]), "cb.reactToMessage": () => new Promise((_, rej) => { fail = rej; }) });
    await openThread();
    await userEvent.click(await screen.findByRole("button", { name: /🎉 1/ }));
    expect(await screen.findByRole("button", { name: /🎉 2/ })).toHaveAttribute("data-reacted", "true");
    await act(async () => fail(new PanelError("forbidden", "nope")));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /🎉 1/ })).toHaveAttribute("data-reacted", "false");
  });

  it("is read-only for viewers: chips shown, no React button, no toggle", async () => {
    setup({ ...withReactions([R("👍", 1, false, ["Priya Nair"])]), "cb.session": () => session({ role: "viewer", workspaces: [{ id: W1, name: "Acme Team", role: "viewer" }] }) });
    await openThread();
    expect(await screen.findByRole("img", { name: /👍 1/ })).toBeInTheDocument();
    expect(screen.queryByTestId("reaction-bar")).toBeNull();
    expect(screen.queryByRole("button", { name: /👍 1/ })).toBeNull();
  });

  it("is read-only in Preview as Manager", async () => {
    setup({ ...withReactions([R("👍", 1, false, ["Priya Nair"])]), "cb.session": () => session({ previewManager: true }) });
    await openThread();
    expect(await screen.findByRole("img", { name: /👍 1/ })).toBeInTheDocument();
    expect(screen.queryByTestId("reaction-bar")).toBeNull();
  });

  it("refetches messages on a channel.reaction event", async () => {
    let reactions: unknown[] = [];
    setup({ "cb.channelMessages": () => ({ items: [message("m1", PRIYA, "hello", 5, { reactions } as Partial<ChannelMessage>)], next_cursor: null, directory: directory(), readers: [] }) });
    await openThread();
    expect(screen.queryByRole("button", { name: /😂 \d/ })).toBeNull();
    reactions = [R("😂", 3, false, ["Priya Nair", "Marco Rossi", "x"])];
    act(() => h.event?.(reactEvent));
    expect(await screen.findByRole("button", { name: /😂 3/ }, { timeout: 3000 })).toBeInTheDocument();
  });
});
