import { describe, expect, it, vi } from "vitest";
import { createHandlers } from "../worker/handlers";
import { Upstream } from "../worker/upstream";
import { parseChannelMessagesInput, parseCreateChannelInput, parseOpenDmInput, parseSendChannelMessageInput } from "../worker/validate";
import { json, makeFetch, makeOrca, UUID, UUID2 } from "./helpers";

const WS = UUID;
const CH = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const AGENT = "33333333-3333-4333-8333-333333333333";
const KEY = "key-12345678";

function setup(opts: { role?: string; directoryFails?: boolean; presence?: boolean } = {}) {
  const orca = makeOrca();
  const f = makeFetch((c) => {
    const u = new URL(c.url);
    const p = u.pathname.replace("/api/v1", "");
    if (p === "/auth/login") return json({ access_token: "acc", refresh_token: "ref", expires_in: 900 });
    if (p === "/auth/me") return json({ user: { id: USER, email: "a@b.c", display_name: "Ada" }, workspaces: [{ id: WS, name: "Team", role: opts.role ?? "member" }] });
    if (p === "/channels/directory") return opts.directoryFails ? json({ error: { code: "boom", message: "x" } }, 500) : json({ users: [{ id: USER, display_name: "Ada", handle: "ada", role: "member", ...(opts.presence ? { last_seen_at: "2026-12-16T10:00:00Z", online: true } : {}) }], agents: opts.presence ? [{ id: AGENT, name: "alpha", handle: "alpha", tool: "claude", status: "idle", last_seen_at: null, online: false }] : [] });
    if (p === "/channels" && c.method === "GET") return json([]);
    if (p === "/channels" && c.method === "POST") return json({ id: CH, kind: c.body.kind }, 201);
    if (p === "/channels/dm") return json({ id: CH, kind: "dm" });
    if (p.endsWith("/messages") && c.method === "GET") return json({ items: [{ id: "m1" }], next_cursor: "abc=", readers: [{ kind: "user", id: "u2", name: "Zed", last_read_at: "2026-01-01T00:00:00Z" }] });
    if (p.endsWith("/messages") && c.method === "POST") return json({ id: "m2" }, 201);
    if (p.endsWith("/read")) return json({ channel_id: CH, unread_count: 0 });
    return json({});
  });
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const messages = { reset: vi.fn(), markViewing: vi.fn() };
  const h = createHandlers({ orca, upstream, realtime: { start: vi.fn(), stop: vi.fn() } as never, messages });
  const call = (name: string, input: unknown = {}) => h.handlers[name](input, { panel: "p" }) as Promise<any>;
  const login = () => call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" });
  const reqs = () => f.calls.map((c) => `${c.method} ${new URL(c.url).pathname.replace("/api/v1", "")}${new URL(c.url).search}`);
  return { call, login, f, reqs, messages, h };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return null;
};

describe("channel input validation", () => {
  it("createChannel enforces the name pattern, kind, lengths and uuid lists", () => {
    const ok = parseCreateChannelInput({ name: "backend-team", kind: "group", memberUserIds: [USER, USER], memberAgentIds: [AGENT], description: " hi " });
    expect(ok).toEqual({ name: "backend-team", kind: "group", description: "hi", member_user_ids: [USER], member_agent_ids: [AGENT] });
    for (const bad of [
      { name: "Upper", kind: "group" },
      { name: "-lead", kind: "group" },
      { name: "a".repeat(41), kind: "channel" },
      { name: "x", kind: "dm" },
      { name: "x", kind: "group", description: "d".repeat(501) },
      { name: "x", kind: "group", projectId: "nope" },
      { name: "x", kind: "group", memberUserIds: ["nope"] },
      { name: "x", kind: "group", memberAgentIds: Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`) },
      { name: "x", kind: "group", extra: 1 },
    ]) {
      expect(() => parseCreateChannelInput(bad)).toThrowError(expect.objectContaining({ code: "invalid_params" }));
    }
  });

  it("openDm needs exactly one of userId or agentId", () => {
    expect(parseOpenDmInput({ userId: USER })).toEqual({ user_id: USER });
    expect(parseOpenDmInput({ agentId: AGENT })).toEqual({ agent_id: AGENT });
    for (const bad of [{}, { userId: USER, agentId: AGENT }, { userId: "x" }, { userId: USER, other: 1 }]) {
      expect(() => parseOpenDmInput(bad)).toThrowError(expect.objectContaining({ code: "invalid_params" }));
    }
  });

  it("sendChannelMessage allows 4000 characters (not 2000), needs a key, and rejects blanks and extras", () => {
    expect(parseSendChannelMessageInput({ channelId: CH, text: "x".repeat(4000), idempotencyKey: KEY }).text).toHaveLength(4000);
    for (const bad of [
      { channelId: CH, text: "x".repeat(4001), idempotencyKey: KEY },
      { channelId: CH, text: "   ", idempotencyKey: KEY },
      { channelId: CH, text: "" , idempotencyKey: KEY },
      { channelId: CH, text: "hi" },
      { channelId: CH, text: "hi", idempotencyKey: "short" },
      { channelId: CH, text: "hi", idempotencyKey: "has space 1234" },
      { channelId: CH, text: "hi", idempotencyKey: KEY, inReplyToId: "nope" },
      { channelId: "nope", text: "hi", idempotencyKey: KEY },
      { channelId: CH, text: "hi", idempotencyKey: KEY, workspaceId: UUID2 },
    ]) {
      expect(() => parseSendChannelMessageInput(bad)).toThrowError(expect.objectContaining({ code: "invalid_params" }));
    }
  });

  it("channelMessages caps the cursor and rejects unknown fields", () => {
    expect(parseChannelMessagesInput({ channelId: CH, cursor: "abc" })).toEqual({ channelId: CH, cursor: "abc" });
    expect(() => parseChannelMessagesInput({ channelId: CH, cursor: "c".repeat(513) })).toThrow();
    expect(() => parseChannelMessagesInput({ channelId: CH, workspace_id: WS })).toThrow();
  });
});

describe("channel handlers", () => {
  it("cb.session carries the signed-in user", async () => {
    const { login } = setup();
    expect((await login()).me).toEqual({ id: USER, displayName: "Ada" });
  });

  it("directory presence (last_seen_at, online) reaches the panel unchanged, from cb.directory and cb.channelMessages", async () => {
    const { call, login } = setup({ presence: true });
    await login();
    const d = await call("cb.directory");
    expect(d.users[0]).toMatchObject({ last_seen_at: "2026-12-16T10:00:00Z", online: true });
    expect(d.agents[0]).toMatchObject({ last_seen_at: null, online: false });
    const page = await call("cb.channelMessages", { channelId: CH });
    expect(page.directory.users[0].online).toBe(true);
  });

  it("read handlers use the selected workspace and never one from input", async () => {
    const { call, login, reqs } = setup();
    await login();
    await call("cb.channels");
    await call("cb.directory");
    const r = await call("cb.channelMessages", { channelId: CH, cursor: "abc=" });
    expect(r).toEqual({ items: [{ id: "m1" }], next_cursor: "abc=", readers: [{ kind: "user", id: "u2", name: "Zed", last_read_at: "2026-01-01T00:00:00Z" }], directory: { users: [{ id: USER, display_name: "Ada", handle: "ada", role: "member" }], agents: [] } });
    const list = reqs().filter((x) => x.includes("/channels"));
    expect(list).toContain(`GET /channels?workspace_id=${WS}`);
    expect(list).toContain(`GET /channels/directory?workspace_id=${WS}`);
    expect(list.some((x) => x.startsWith(`GET /channels/${CH}/messages?workspace_id=${WS}&limit=50&cursor=abc%3D`))).toBe(true);
    expect(await code(call("cb.channelMessages", { channelId: CH, workspaceId: UUID2 }))).toBe("invalid_params");
  });

  it("the directory is cached for a minute and a failed directory does not break the messages", async () => {
    const a = setup();
    await a.login();
    await a.call("cb.channelMessages", { channelId: CH });
    await a.call("cb.channelMessages", { channelId: CH });
    await a.call("cb.directory");
    expect(a.reqs().filter((x) => x.includes("/channels/directory"))).toHaveLength(1);

    const b = setup({ directoryFails: true });
    await b.login();
    const r = await b.call("cb.channelMessages", { channelId: CH });
    expect(r.items).toHaveLength(1);
    expect(r.directory).toEqual({ users: [], agents: [] });
    expect(await code(b.call("cb.directory"))).toBe("boom");
  });

  it("members create channels, open DMs and send, with the workspace taken from the session", async () => {
    const { call, login, f } = setup();
    await login();
    await call("cb.createChannel", { name: "dev", kind: "group", memberUserIds: [USER] });
    await call("cb.openDm", { agentId: AGENT });
    await call("cb.sendChannelMessage", { channelId: CH, text: "hi @ada", idempotencyKey: KEY, inReplyToId: USER });
    const posts = f.calls.filter((c) => c.method === "POST" && c.url.includes("/channels"));
    expect(posts.map((c) => [new URL(c.url).pathname.replace("/api/v1", ""), c.body])).toEqual([
      ["/channels", { name: "dev", kind: "group", member_user_ids: [USER], member_agent_ids: [], workspace_id: WS }],
      ["/channels/dm", { agent_id: AGENT, workspace_id: WS }],
      [`/channels/${CH}/messages`, { text: "hi @ada", idempotency_key: KEY, in_reply_to_id: USER }],
    ]);
  });

  it("viewers cannot create, open a DM or send, and no request is made", async () => {
    const { call, login, f } = setup({ role: "viewer" });
    await login();
    const before = f.calls.length;
    expect(await code(call("cb.createChannel", { name: "dev", kind: "channel" }))).toBe("forbidden");
    expect(await code(call("cb.openDm", { userId: USER }))).toBe("forbidden");
    expect(await code(call("cb.sendChannelMessage", { channelId: CH, text: "hi", idempotencyKey: KEY }))).toBe("forbidden");
    expect(f.calls.length).toBe(before);
    // reading is fine
    await call("cb.channels");
  });

  it("manager preview refuses the same writes but still lets you read", async () => {
    const { call, login, f } = setup({ role: "member" });
    await login();
    await call("cb.setPreview", { on: true });
    const before = f.calls.length;
    expect(await code(call("cb.createChannel", { name: "dev", kind: "channel" }))).toBe("preview_active");
    expect(await code(call("cb.openDm", { userId: USER }))).toBe("preview_active");
    expect(await code(call("cb.sendChannelMessage", { channelId: CH, text: "hi", idempotencyKey: KEY }))).toBe("preview_active");
    expect(f.calls.length).toBe(before);
    await call("cb.channels");
  });

  it("markChannelRead is allowed for viewers and in preview, and tells the notifier the channel is being viewed", async () => {
    const v = setup({ role: "viewer" });
    await v.login();
    await expect(v.call("cb.markChannelRead", { channelId: CH })).resolves.toEqual({ channel_id: CH, unread_count: 0 });
    expect(v.messages.markViewing).toHaveBeenCalledWith(CH);
    const m = setup({ role: "member" });
    await m.login();
    await m.call("cb.setPreview", { on: true });
    await m.call("cb.markChannelRead", { channelId: CH });
    expect(m.reqs()).toContain(`POST /channels/${CH}/read`);
  });

  it("signed-out and workspace-less callers are refused", async () => {
    const { call } = setup();
    expect(await code(call("cb.channels"))).toBe("not_signed_in");
    expect(await code(call("cb.markChannelRead", { channelId: CH }))).toBe("not_signed_in");
  });

  it("the notifier is reset when a workspace is chosen and when the user signs out", async () => {
    const { call, login, messages } = setup();
    await login();
    expect(messages.reset).toHaveBeenCalledWith(WS);
    await call("cb.logout");
    expect(messages.reset).toHaveBeenCalledWith(null);
  });
});

describe("upstream path whitelist", () => {
  it("only the fixed channel paths are typed in, and each passes the path guard", async () => {
    const orca = makeOrca();
    const f = makeFetch((c) => (c.url.endsWith("/auth/login") ? json({ access_token: "acc", refresh_token: "ref", expires_in: 900 }) : json({})));
    const up = new Upstream({ orca, fetchImpl: f.fn });
    up.setServer(new URL("http://127.0.0.1:8010"));
    await up.login("a@b.c", "pw");
    const get = async (p: string) => up.get(p as never);
    for (const p of [`/channels?workspace_id=${WS}`, `/channels/directory?workspace_id=${WS}`, `/channels/${CH}/messages?workspace_id=${WS}&limit=50&cursor=ab%3D`]) {
      await expect(get(p)).resolves.toBeDefined();
    }
    await expect(up.post("/channels", {})).resolves.toBeDefined();
    await expect(up.post("/channels/dm", {})).resolves.toBeDefined();
    await expect(up.post(`/channels/${CH}/messages` as never, {})).resolves.toBeDefined();
    await expect(up.post(`/channels/${CH}/read` as never, {})).resolves.toBeDefined();
    // anything that does not look like a plain path is refused before a request is made
    const n = f.calls.length;
    for (const p of ["//evil.example/x", "/channels/../auth/me?x= y", "http://evil.example/", "/channels?\nx"]) {
      await expect(get(p)).rejects.toMatchObject({ code: "invalid_path" });
    }
    expect(f.calls.length).toBe(n);
  });
});
