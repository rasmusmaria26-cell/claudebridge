import { describe, expect, it, vi } from "vitest";
import { createHandlers } from "../worker/handlers";
import { createMessageNotifier } from "../worker/notify";
import { Upstream } from "../worker/upstream";
import { parseReactInput } from "../worker/validate";
import { json, makeFetch, makeOrca, UUID } from "./helpers";

const WS = UUID;
const CH = "11111111-1111-4111-8111-111111111111";
const MSG = "55555555-5555-4555-8555-555555555555";
const USER = "22222222-2222-4222-8222-222222222222";
const REACTIONS = [{ emoji: "👍", count: 2, reacted_by_me: true, by: ["Ada", "Zed"] }];

function setup(role = "member") {
  const orca = makeOrca();
  const f = makeFetch((c) => {
    const p = new URL(c.url).pathname.replace("/api/v1", "");
    if (p === "/auth/login") return json({ access_token: "acc", refresh_token: "ref", expires_in: 900 });
    if (p === "/auth/me") return json({ user: { id: USER, email: "a@b.c", display_name: "Ada" }, workspaces: [{ id: WS, name: "Team", role }] });
    if (p === "/channels/directory") return json({ users: [], agents: [] });
    if (p.endsWith("/react")) return json(REACTIONS);
    if (p.endsWith("/messages") && c.method === "GET") return json({ items: [{ id: MSG, text: "hi", reactions: REACTIONS }], next_cursor: null, readers: [] });
    return json({});
  });
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const h = createHandlers({ orca, upstream, realtime: { start: vi.fn(), stop: vi.fn() } as never, messages: { reset: vi.fn(), markViewing: vi.fn() } });
  const call = (name: string, input: unknown = {}) => h.handlers[name](input, { panel: "p" }) as Promise<any>;
  const login = () => call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" });
  return { call, login, f, orca };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return null;
};

describe("reaction input validation", () => {
  const base = { channelId: CH, messageId: MSG, on: true };

  it("accepts plain, ZWJ, skin-tone, flag and multi-codepoint emoji", () => {
    for (const emoji of ["👍", "❤️", "👍🏽", "👩‍💻", "🇮🇳", "🏳️‍🌈", "🙏", "✅"]) {
      expect(parseReactInput({ ...base, emoji })).toEqual({ channelId: CH, messageId: MSG, emoji, on: true });
    }
    expect(parseReactInput({ ...base, emoji: "👍", on: false }).on).toBe(false);
  });

  it("rejects letters, digits, whitespace, control characters, empty and over-long values", () => {
    for (const emoji of ["a", "👍a", "1", "👍 ", " ", "\t", "👍\n", "\u0000", "\u007f", "", "ab", "<b>", "👍".repeat(17), "x".repeat(100), "!", "?!"]) {
      expect(() => parseReactInput({ ...base, emoji }), JSON.stringify(emoji)).toThrow();
    }
    // 16 code points is the limit
    expect(parseReactInput({ ...base, emoji: "👍".repeat(16) }).emoji).toHaveLength(32);
  });

  it("rejects bad ids, non-boolean on, non-string emoji, and unknown fields", () => {
    expect(() => parseReactInput({ ...base, emoji: "👍", channelId: "nope" })).toThrow();
    expect(() => parseReactInput({ ...base, emoji: "👍", messageId: "nope" })).toThrow();
    expect(() => parseReactInput({ ...base, emoji: "👍", on: "yes" })).toThrow();
    expect(() => parseReactInput({ ...base, emoji: "👍", on: undefined })).toThrow();
    expect(() => parseReactInput({ ...base, emoji: 5 })).toThrow();
    expect(() => parseReactInput({ ...base, emoji: "👍", workspaceId: UUID })).toThrow();
    expect(() => parseReactInput("👍")).toThrow();
  });
});

describe("cb.reactToMessage", () => {
  it("posts to the whitelisted react endpoint and returns the new reactions", async () => {
    const s = setup();
    await s.login();
    const out = await s.call("cb.reactToMessage", { channelId: CH, messageId: MSG, emoji: "👍", on: true });
    expect(out).toEqual(REACTIONS);
    const last = s.f.calls.at(-1)!;
    expect(last.method).toBe("POST");
    expect(new URL(last.url).pathname).toBe(`/api/v1/channels/${CH}/messages/${MSG}/react`);
    expect(last.body).toEqual({ emoji: "👍", on: true });
  });

  it("a viewer is refused without any request", async () => {
    const s = setup("viewer");
    await s.login();
    const before = s.f.calls.length;
    expect(await code(s.call("cb.reactToMessage", { channelId: CH, messageId: MSG, emoji: "👍", on: true }))).toBe("forbidden");
    expect(s.f.calls.length).toBe(before);
  });

  it("manager preview is refused without any request", async () => {
    const s = setup();
    await s.login();
    await s.call("cb.setPreview", { on: true });
    const before = s.f.calls.length;
    expect(await code(s.call("cb.reactToMessage", { channelId: CH, messageId: MSG, emoji: "👍", on: true }))).toBe("preview_active");
    expect(s.f.calls.length).toBe(before);
  });

  it("is refused before signing in and rejects invalid emoji before any request", async () => {
    const s = setup();
    expect(await code(s.call("cb.reactToMessage", { channelId: CH, messageId: MSG, emoji: "👍", on: true }))).toBe("not_signed_in");
    await s.login();
    const before = s.f.calls.length;
    expect(await code(s.call("cb.reactToMessage", { channelId: CH, messageId: MSG, emoji: "hello", on: true }))).toBe("invalid_params");
    expect(s.f.calls.length).toBe(before);
  });

  it("cb.channelMessages passes each message's reactions through untouched", async () => {
    const s = setup();
    await s.login();
    const page = await s.call("cb.channelMessages", { channelId: CH });
    expect(page.items[0].reactions).toEqual(REACTIONS);
  });
});

describe("message notifier and reactions", () => {
  it("ignores channel.reaction events entirely (no refetch, no alert)", async () => {
    const orca = makeOrca();
    const upstream = new Upstream({ orca, fetchImpl: makeFetch(() => json([])).fn });
    const get = vi.spyOn(upstream, "get").mockImplementation((async () => []) as never);
    const n = createMessageNotifier({ orca, upstream, state: () => ({ role: "member", previewManager: false, workspaceId: WS, userId: USER }) as never, now: () => 1_000_000 });
    n.reset(WS);
    await vi.waitFor(() => expect(get).toHaveBeenCalled());
    const calls = get.mock.calls.length;
    await n.handle({ kind: "channel.reaction", resource_type: "channel", resource_id: CH, data: { message_id: MSG } });
    expect(get.mock.calls.length).toBe(calls);
    expect(orca.notifications).toHaveLength(0);
  });
});
