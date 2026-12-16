import { describe, expect, it, vi } from "vitest";
import { createHandlers } from "../worker/handlers";
import { createApprovalNotifier, createMessageNotifier, createReminderNotifier } from "../worker/notify";
import { Upstream } from "../worker/upstream";
import {
  parseCreateReminderInput,
  parseOpenFileInput,
  parseRelativePath,
  parseScheduleMessageInput,
  parseSendChannelMessageInput,
  parseSetTypingInput,
  parseSetViewingInput,
  parseSnippet,
} from "../worker/validate";
import { json, makeFetch, makeOrca, UUID } from "./helpers";

const CH = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const ITEM = "44444444-4444-4444-8444-444444444444";
const KEY = "key-12345678";
const FUTURE = () => new Date(Date.now() + 3600_000).toISOString();

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return null;
};

describe("snippet validation", () => {
  it("accepts a full snippet and rejects bad shapes", () => {
    expect(parseSnippet({ file_path: "src/a.ts", start_line: 3, end_line: 9, language: "ts", code: "x" })).toEqual({ file_path: "src/a.ts", start_line: 3, end_line: 9, language: "ts", code: "x" });
    expect(parseSnippet(undefined)).toBeUndefined();
    for (const bad of [
      { file_path: "", code: "x" },
      { file_path: "a".repeat(501), code: "x" },
      { file_path: "a\nb", code: "x" },
      { file_path: "a", code: "" },
      { file_path: "a", code: "x".repeat(8001) },
      { file_path: "a", code: "x", start_line: 0 },
      { file_path: "a", code: "x", start_line: 1.5 },
      { file_path: "a", code: "x", end_line: 3 },
      { file_path: "a", code: "x", start_line: 5, end_line: 4 },
      { file_path: "a", code: "x", language: "no spaces" },
      { file_path: "a", code: "x", extra: 1 },
    ]) expect(() => parseSnippet(bad), JSON.stringify(bad).slice(0, 60)).toThrow();
  });

  it("a snippet lets the text be empty, and nothing else does", () => {
    const base = { channelId: CH, idempotencyKey: KEY };
    expect(parseSendChannelMessageInput({ ...base, text: "", snippet: { file_path: "a", code: "x" } }).text).toBe("");
    expect(() => parseSendChannelMessageInput({ ...base, text: "" })).toThrow();
    expect(() => parseSendChannelMessageInput({ ...base, text: "  " })).toThrow();
  });
});

describe("other collab validation", () => {
  it("typing state", () => {
    expect(parseSetTypingInput({ channelId: CH, state: "processing" })).toEqual({ channelId: CH, state: "processing" });
    expect(() => parseSetTypingInput({ channelId: CH, state: "dancing" })).toThrow();
  });

  it("viewing state", () => {
    expect(parseSetViewingInput({ channelId: CH, state: "viewing" })).toEqual({ channelId: CH, state: "viewing" });
    expect(parseSetViewingInput({ channelId: CH, state: "left" }).state).toBe("left");
    for (const bad of [{ channelId: CH, state: "typing" }, { channelId: "nope", state: "left" }, { channelId: CH }, { channelId: CH, state: "left", x: 1 }]) {
      expect(() => parseSetViewingInput(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("reminders need a future time within a year, a channel for a message, and a short note", () => {
    const ok = parseCreateReminderInput({ resourceType: "task", resourceId: ITEM, remindAt: FUTURE(), note: " call " });
    expect(ok.note).toBe("call");
    expect(ok.resource_type).toBe("task");
    for (const bad of [
      { resourceType: "task", resourceId: ITEM, remindAt: "2020-01-01T00:00:00Z" },
      { resourceType: "task", resourceId: ITEM, remindAt: new Date(Date.now() + 400 * 86400_000).toISOString() },
      { resourceType: "task", resourceId: ITEM, remindAt: "tomorrow" },
      { resourceType: "task", resourceId: ITEM, remindAt: "2099-01-01T00:00:00" },
      { resourceType: "channel_message", resourceId: ITEM, remindAt: FUTURE() },
      { resourceType: "other", resourceId: ITEM, remindAt: FUTURE() },
      { resourceType: "task", resourceId: ITEM, remindAt: FUTURE(), note: "n".repeat(201) },
    ]) expect(() => parseCreateReminderInput(bad), JSON.stringify(bad)).toThrow();
  });

  it("scheduled messages", () => {
    const r = parseScheduleMessageInput({ channelId: CH, text: "hi", sendAt: FUTURE() });
    expect(r.body.text).toBe("hi");
    expect(() => parseScheduleMessageInput({ channelId: CH, text: "hi", sendAt: "2020-01-01T00:00:00Z" })).toThrow();
    expect(() => parseScheduleMessageInput({ channelId: CH, text: "x".repeat(4001), sendAt: FUTURE() })).toThrow();
  });

  it("openFile paths must stay inside the workspace", () => {
    expect(parseRelativePath("src\\a/./b.ts")).toBe("src/a/b.ts");
    for (const bad of ["../x", "a/../../x", "/etc/passwd", "C:\\x", "c:/x", "\\\\host\\share", "//host/x", "~/x", "", ".", "a\u0000b", "x".repeat(501)]) {
      expect(() => parseRelativePath(bad), bad).toThrow();
    }
    expect(parseOpenFileInput({ path: "a.ts", line: 4 })).toEqual({ path: "a.ts", line: 4 });
    expect(() => parseOpenFileInput({ path: "a.ts", line: 0 })).toThrow();
  });
});

function setup(opts: { role?: string; typingFails?: boolean; viewingFails?: boolean } = {}) {
  const orca = makeOrca();
  orca.available.add("editor.open").add("workspace.list");
  const f = makeFetch((c) => {
    const p = new URL(c.url).pathname.replace("/api/v1", "");
    if (p === "/auth/login") return json({ access_token: "acc", refresh_token: "ref", expires_in: 900 });
    if (p === "/auth/me") return json({ user: { id: USER, email: "a@b.c", display_name: "Ada" }, workspaces: [{ id: UUID, name: "Team", role: opts.role ?? "member" }] });
    if (p.endsWith("/typing") && opts.typingFails) return json({ error: { code: "boom", message: "x" } }, 500);
    if (p.endsWith("/typing")) return new Response(null, { status: 204 });
    if (p.endsWith("/viewing") && opts.viewingFails) return json({ error: { code: "boom", message: "x" } }, 500);
    if (p.endsWith("/viewing")) return new Response(null, { status: 204 });
    if (p.startsWith("/scheduled-messages/")) return json({ id: ITEM, status: "cancelled" });
    return json({ id: ITEM });
  });
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const h = createHandlers({ orca, upstream, realtime: { start: vi.fn(), stop: vi.fn() } as never, messages: { reset: vi.fn(), markViewing: vi.fn() } });
  const call = (name: string, input: unknown = {}) => h.handlers[name](input, { panel: "p" }) as Promise<any>;
  const login = () => call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" });
  const reqs = () => f.calls.map((c) => `${c.method} ${new URL(c.url).pathname.replace("/api/v1", "")}${new URL(c.url).search}`);
  return { orca, call, login, f, reqs };
}

describe("collab handlers", () => {
  it("send message passes a snippet through; typing, reminders and scheduling use the whitelisted endpoints", async () => {
    const s = setup();
    await s.login();
    await s.call("cb.sendChannelMessage", { channelId: CH, text: "see", snippet: { file_path: "a.ts", code: "x" }, idempotencyKey: KEY });
    expect(s.f.calls.at(-1)!.body.snippet).toEqual({ file_path: "a.ts", code: "x" });
    expect(await s.call("cb.setTyping", { channelId: CH, state: "typing" })).toEqual({ ok: true });
    await s.call("cb.createReminder", { resourceType: "task", resourceId: ITEM, remindAt: FUTURE() });
    await s.call("cb.reminders", {});
    await s.call("cb.dismissReminder", { id: ITEM });
    await s.call("cb.scheduleMessage", { channelId: CH, text: "later", sendAt: FUTURE() });
    await s.call("cb.scheduledMessages", { channelId: CH });
    await s.call("cb.cancelScheduledMessage", { id: ITEM });
    const r = s.reqs().slice(-8);
    expect(r[1]).toBe(`POST /channels/${CH}/typing`);
    expect(r[2]).toBe("POST /reminders");
    expect(r[3]).toBe(`GET /reminders?workspace_id=${UUID}&status=active`);
    expect(r[4]).toBe(`POST /reminders/${ITEM}/dismiss`);
    expect(r[5]).toBe(`POST /channels/${CH}/schedule`);
    expect(r[6]).toBe(`GET /channels/${CH}/scheduled?workspace_id=${UUID}`);
    expect(r[7]).toBe(`DELETE /scheduled-messages/${ITEM}`);
    expect(s.f.calls.find((c) => c.url.endsWith("/reminders") && c.method === "POST")!.body.workspace_id).toBe(UUID);
  });

  it("typing swallows a server error", async () => {
    const s = setup({ typingFails: true });
    await s.login();
    expect(await s.call("cb.setTyping", { channelId: CH, state: "stopped" })).toEqual({ ok: false });
  });

  it("viewing is read-level: members, viewers and manager preview all send it; errors are swallowed", async () => {
    for (const role of ["member", "viewer"]) {
      const s = setup({ role });
      await s.login();
      expect(await s.call("cb.setViewing", { channelId: CH, state: "viewing" })).toEqual({ ok: true });
      expect(s.reqs().at(-1)).toBe(`POST /channels/${CH}/viewing`);
      expect(s.f.calls.at(-1)!.body).toEqual({ state: "viewing" });
    }
    const p = setup();
    await p.login();
    await p.call("cb.setPreview", { on: true });
    expect(await p.call("cb.setViewing", { channelId: CH, state: "left" })).toEqual({ ok: true });
    const f = setup({ viewingFails: true });
    await f.login();
    expect(await f.call("cb.setViewing", { channelId: CH, state: "left" })).toEqual({ ok: false });
    expect(await code(f.call("cb.setViewing", { channelId: CH, state: "bogus" }))).toBe("invalid_params");
  });

  it("a viewer can read and set reminders but cannot write, type or schedule", async () => {
    const s = setup({ role: "viewer" });
    await s.login();
    await s.call("cb.createReminder", { resourceType: "task", resourceId: ITEM, remindAt: FUTURE() });
    await s.call("cb.dismissReminder", { id: ITEM });
    await s.call("cb.reminders", {});
    await s.call("cb.scheduledMessages", { channelId: CH });
    const before = s.f.calls.length;
    expect(await code(s.call("cb.setTyping", { channelId: CH, state: "typing" }))).toBe("forbidden");
    expect(await code(s.call("cb.scheduleMessage", { channelId: CH, text: "x", sendAt: FUTURE() }))).toBe("forbidden");
    expect(await code(s.call("cb.cancelScheduledMessage", { id: ITEM }))).toBe("forbidden");
    expect(await code(s.call("cb.sendChannelMessage", { channelId: CH, text: "x", idempotencyKey: KEY }))).toBe("forbidden");
    expect(s.f.calls.length).toBe(before);
  });

  it("manager preview blocks every write including reminders, but not reads", async () => {
    const s = setup();
    await s.login();
    await s.call("cb.setPreview", { on: true });
    const before = s.f.calls.length;
    for (const [n, i] of [
      ["cb.setTyping", { channelId: CH, state: "typing" }],
      ["cb.createReminder", { resourceType: "task", resourceId: ITEM, remindAt: FUTURE() }],
      ["cb.dismissReminder", { id: ITEM }],
      ["cb.scheduleMessage", { channelId: CH, text: "x", sendAt: FUTURE() }],
      ["cb.cancelScheduledMessage", { id: ITEM }],
    ] as const) expect(await code(s.call(n, i)), n).toBe("preview_active");
    expect(s.f.calls.length).toBe(before);
    await s.call("cb.reminders", {});
    expect(s.f.calls.length).toBe(before + 1);
  });

  it("invalid input never reaches the network", async () => {
    const s = setup();
    await s.login();
    const before = s.f.calls.length;
    expect(await code(s.call("cb.createReminder", { resourceType: "task", resourceId: "x", remindAt: FUTURE() }))).toBe("invalid_params");
    expect(await code(s.call("cb.scheduleMessage", { channelId: CH, text: "x", sendAt: "soon" }))).toBe("invalid_params");
    expect(s.f.calls.length).toBe(before);
  });

  it("openFile opens in the focused workspace, falls back to the only workspace, and refuses traversal", async () => {
    const s = setup();
    s.orca.context = { workspaceId: "w1", branch: "b", displayName: "d", terminals: [] };
    expect(await s.call("cb.openFile", { path: "src/a.ts", line: 3 })).toEqual({ opened: true });
    expect(s.orca.opened).toEqual([{ workspaceId: "w1", path: "src/a.ts" }]);
    s.orca.context = null;
    expect(await s.call("cb.openFile", { path: "a.ts" })).toEqual({ opened: false, reason: "no_workspace" });
    s.orca.workspaces = [{ id: "only" }];
    expect(await s.call("cb.openFile", { path: "a.ts" })).toEqual({ opened: true });
    expect(s.orca.opened.at(-1)).toEqual({ workspaceId: "only", path: "a.ts" });
    s.orca.workspaces = [{ id: "a" }, { id: "b" }];
    expect((await s.call("cb.openFile", { path: "a.ts" })).reason).toBe("no_workspace");
    const n = s.orca.opened.length;
    expect(await code(s.call("cb.openFile", { path: "../../secret" }))).toBe("invalid_params");
    expect(await code(s.call("cb.openFile", { path: "C:\\Windows\\x" }))).toBe("invalid_params");
    expect(s.orca.opened.length).toBe(n);
  });

  it("openFile reports unavailable when ORCA lacks editor.open or the host call fails; works signed out and as a viewer", async () => {
    const s = setup({ role: "viewer" });
    s.orca.available.delete("editor.open");
    expect(await s.call("cb.openFile", { path: "a.ts" })).toEqual({ opened: false, reason: "unavailable" });
    s.orca.available.add("editor.open");
    s.orca.context = { workspaceId: "w1", branch: "b", displayName: "d", terminals: [] };
    s.orca.fail.add("editor.open");
    expect(await s.call("cb.openFile", { path: "a.ts" })).toEqual({ opened: false, reason: "unavailable" });
  });
});

// ---- notifiers ----

const st = (over: object = {}) => ({ role: "member" as string | null, previewManager: false, workspaceId: UUID as string | null, userId: USER as string | null, ...over });

function notifierSetup(make: typeof createApprovalNotifier | typeof createReminderNotifier, rows: unknown, state = st(), settings: Record<string, unknown> = {}) {
  const orca = makeOrca({ settings });
  const upstream = new Upstream({ orca, fetchImpl: makeFetch(() => json({})).fn });
  const get = vi.spyOn(upstream, "get").mockImplementation((async () => rows) as never);
  let now = 1_000_000;
  const n = make({ orca, upstream, state: () => state, now: () => now });
  return { orca, n, get, tick: (ms: number) => (now += ms) };
}

const aEv = (id = ITEM) => ({ kind: "approval.requested", resource_type: "approval", resource_id: id, data: {} });
const aRow = (over: object = {}) => ({ id: ITEM, status: "pending", action_type: "git push --force", risk_level: "high", ...over });

describe("approval notifier", () => {
  it("announces a pending approval once, with a sanitized short body", async () => {
    const m = notifierSetup(createApprovalNotifier, [aRow({ action_type: "rm -rf\n\u0007" + "x".repeat(300) })]);
    await m.n.handle(aEv());
    expect(m.orca.notifications).toHaveLength(1);
    expect(m.orca.notifications[0].title).toBe("Approval needed");
    expect(m.orca.notifications[0].body!.length).toBeLessThanOrEqual(80);
    expect(m.orca.notifications[0].body).toMatch(/^high risk: rm -rf/);
    m.tick(60_000);
    await m.n.handle(aEv());
    expect(m.orca.notifications).toHaveLength(1);
  });

  it("is silent for viewers, preview, the setting off, decided approvals, other events and fetch failures", async () => {
    const cases: [object, Record<string, unknown>, unknown][] = [
      [{ role: "viewer" }, {}, [aRow()]],
      [{ previewManager: true }, {}, [aRow()]],
      [{ workspaceId: null }, {}, [aRow()]],
      [{}, { notifyOnApprovals: false }, [aRow()]],
      [{}, {}, [aRow({ status: "approved" })]],
      [{}, {}, []],
    ];
    for (const [state, settings, rows] of cases) {
      const m = notifierSetup(createApprovalNotifier, rows, st(state), settings);
      await m.n.handle(aEv());
      expect(m.orca.notifications).toHaveLength(0);
    }
    const m = notifierSetup(createApprovalNotifier, [aRow()]);
    await m.n.handle({ kind: "approval.approved", resource_type: "approval", resource_id: ITEM });
    await m.n.handle(aEv("nope"));
    await m.n.handle(null);
    expect(m.get).not.toHaveBeenCalled();
    m.get.mockRejectedValue(new Error("down"));
    await m.n.handle(aEv());
    expect(m.orca.notifications).toHaveLength(0);
  });

  it("is rate limited across different approvals", async () => {
    const other = "55555555-5555-4555-8555-555555555555";
    const m = notifierSetup(createApprovalNotifier, [aRow(), aRow({ id: other })]);
    await m.n.handle(aEv());
    await m.n.handle(aEv(other));
    expect(m.orca.notifications).toHaveLength(1);
    m.tick(11_000);
    await m.n.handle(aEv(other));
    expect(m.orca.notifications).toHaveLength(2);
  });
});

const rEv = (id = ITEM) => ({ kind: "reminder.due", resource_type: "reminder", resource_id: id, data: {} });
const rRow = (over: object = {}) => ({ id: ITEM, status: "fired", note: "Review the deploy", ...over });

describe("reminder notifier", () => {
  it("announces a due reminder once, even in preview and for a viewer", async () => {
    for (const state of [st(), st({ role: "viewer" }), st({ previewManager: true })]) {
      const m = notifierSetup(createReminderNotifier, [rRow({ note: "Review\n" + "y".repeat(300) })], state);
      await m.n.handle(rEv());
      await m.n.handle(rEv());
      expect(m.orca.notifications).toHaveLength(1);
      expect(m.orca.notifications[0].title).toBe("Reminder");
      expect(m.orca.notifications[0].body!.length).toBeLessThanOrEqual(80);
      expect(m.get).toHaveBeenCalledTimes(1);
    }
  });

  it("uses a fallback body for a reminder without a note, and handles several due at once", async () => {
    const other = "55555555-5555-4555-8555-555555555555";
    const m = notifierSetup(createReminderNotifier, [rRow({ note: null }), rRow({ id: other, note: "two" })]);
    await Promise.all([m.n.handle(rEv()), m.n.handle(rEv(other))]);
    expect(m.orca.notifications.map((n) => n.body).sort()).toEqual(["A reminder is due", "two"]);
  });

  it("is silent when switched off, not yet fired, unknown, or the fetch fails (and retries after a failure)", async () => {
    const off = notifierSetup(createReminderNotifier, [rRow()], st(), { notifyOnReminders: false });
    await off.n.handle(rEv());
    expect(off.orca.notifications).toHaveLength(0);
    const pending = notifierSetup(createReminderNotifier, [rRow({ status: "pending" })]);
    await pending.n.handle(rEv());
    expect(pending.orca.notifications).toHaveLength(0);
    const m = notifierSetup(createReminderNotifier, [rRow()]);
    m.get.mockRejectedValueOnce(new Error("down"));
    await m.n.handle(rEv());
    expect(m.orca.notifications).toHaveLength(0);
    await m.n.handle(rEv());
    expect(m.orca.notifications).toHaveLength(1);
    await m.n.handle({ kind: "reminder.due", resource_type: "task", resource_id: ITEM });
    await m.n.handle(rEv("bad"));
  });
});

describe("message notifier ignores your own messages", () => {
  it("does not alert when the latest message in a DM was sent by the signed-in user", async () => {
    const orca = makeOrca();
    const upstream = new Upstream({ orca, fetchImpl: makeFetch(() => json({})).fn });
    const dm = "66666666-6666-4666-8666-666666666666";
    const row = (unread: number, sender: string) => ({
      id: dm,
      kind: "dm",
      name: null,
      unread_count: unread,
      unread_mentions: 0,
      last_message: { id: `m${unread}`, sender: { kind: "user", id: sender, name: "x" }, preview: "hi" },
      dm_peer: { kind: "user", id: "77777777-7777-4777-8777-777777777777", name: "Bob" },
    });
    let list: unknown[] = [row(0, USER)];
    vi.spyOn(upstream, "get").mockImplementation((async () => list) as never);
    let now = 1_000_000;
    const n = createMessageNotifier({ orca, upstream, state: () => st(), now: () => now });
    n.reset(UUID);
    await vi.waitFor(() => expect(n.sizes().channels).toBe(1));
    now += 3000;
    list = [row(1, USER)];
    await n.handle({ kind: "channel.message_posted", resource_type: "channel", resource_id: dm });
    expect(orca.notifications).toHaveLength(0);
    now += 3000;
    list = [row(2, "77777777-7777-4777-8777-777777777777")];
    await n.handle({ kind: "channel.message_posted", resource_type: "channel", resource_id: dm });
    expect(orca.notifications).toHaveLength(1);
  });
});
