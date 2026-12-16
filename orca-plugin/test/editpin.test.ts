import { describe, expect, it, vi } from "vitest";
import { createHandlers } from "../worker/handlers";
import { createMessageNotifier } from "../worker/notify";
import { Upstream } from "../worker/upstream";
import { parseEditMessageInput, parseMessageRefInput, parsePinMessageInput } from "../worker/validate";
import { json, makeFetch, makeOrca, UUID } from "./helpers";

const WS = UUID;
const CH = "11111111-1111-4111-8111-111111111111";
const MSG = "55555555-5555-4555-8555-555555555555";
const USER = "22222222-2222-4222-8222-222222222222";
const OUT = { id: MSG, text: "fixed", edited_at: "2026-12-16T10:00:00Z", deleted: false, pinned: null };
const PINS = [{ id: MSG, text: "deploy checklist", pinned: { at: "2026-12-16T10:00:00Z", by: "Ada" } }];

function setup(role = "member") {
  const orca = makeOrca();
  const f = makeFetch((c) => {
    const p = new URL(c.url).pathname.replace("/api/v1", "");
    if (p === "/auth/login") return json({ access_token: "acc", refresh_token: "ref", expires_in: 900 });
    if (p === "/auth/me") return json({ user: { id: USER, email: "a@b.c", display_name: "Ada" }, workspaces: [{ id: WS, name: "Team", role }] });
    if (p === "/channels/directory") return json({ users: [], agents: [] });
    if (p.endsWith("/pins")) return json(PINS);
    if (c.method === "DELETE") return new Response(null, { status: 204 });
    if (p.endsWith("/pin") || c.method === "PATCH") return json(OUT);
    return json({});
  });
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const h = createHandlers({ orca, upstream, realtime: { start: vi.fn(), stop: vi.fn() } as never, messages: { reset: vi.fn(), markViewing: vi.fn() } });
  const call = (name: string, input: unknown = {}) => h.handlers[name](input, { panel: "p" }) as Promise<any>;
  const login = () => call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" });
  return { call, login, f };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return null;
};
const ref = { channelId: CH, messageId: MSG };

describe("edit/delete/pin validation", () => {
  it("accepts good input and rejects bad ids, types and unknown fields", () => {
    expect(parseEditMessageInput({ ...ref, text: "hi" })).toEqual({ ...ref, text: "hi" });
    expect(() => parseEditMessageInput({ ...ref, text: "x".repeat(4001) })).toThrow();
    expect(() => parseEditMessageInput({ ...ref, text: 5 })).toThrow();
    expect(() => parseEditMessageInput({ ...ref, channelId: "no", text: "a" })).toThrow();
    expect(() => parseEditMessageInput({ ...ref, text: "a", extra: 1 })).toThrow();
    expect(parseMessageRefInput(ref)).toEqual(ref);
    expect(() => parseMessageRefInput({ channelId: CH })).toThrow();
    expect(parsePinMessageInput({ ...ref, on: false }).on).toBe(false);
    expect(() => parsePinMessageInput({ ...ref, on: "yes" })).toThrow();
    expect(() => parsePinMessageInput({ ...ref })).toThrow();
  });
});

describe("cb.editMessage / deleteMessage / pinMessage / pinnedMessages", () => {
  it("edit PATCHes the whitelisted message path with the text only", async () => {
    const s = setup();
    await s.login();
    expect(await s.call("cb.editMessage", { ...ref, text: "fixed" })).toEqual(OUT);
    const last = s.f.calls.at(-1)!;
    expect(last.method).toBe("PATCH");
    expect(new URL(last.url).pathname).toBe(`/api/v1/channels/${CH}/messages/${MSG}`);
    expect(last.body).toEqual({ text: "fixed" });
  });

  it("delete sends DELETE and returns ok", async () => {
    const s = setup();
    await s.login();
    expect(await s.call("cb.deleteMessage", ref)).toEqual({ ok: true });
    const last = s.f.calls.at(-1)!;
    expect(last.method).toBe("DELETE");
    expect(new URL(last.url).pathname).toBe(`/api/v1/channels/${CH}/messages/${MSG}`);
  });

  it("pin POSTs {on} to the pin endpoint", async () => {
    const s = setup();
    await s.login();
    expect(await s.call("cb.pinMessage", { ...ref, on: true })).toEqual(OUT);
    const last = s.f.calls.at(-1)!;
    expect(last.method).toBe("POST");
    expect(new URL(last.url).pathname).toBe(`/api/v1/channels/${CH}/messages/${MSG}/pin`);
    expect(last.body).toEqual({ on: true });
  });

  it("pinnedMessages GETs the pins and is readable by a viewer", async () => {
    const s = setup("viewer");
    await s.login();
    expect(await s.call("cb.pinnedMessages", { channelId: CH })).toEqual(PINS);
    const last = s.f.calls.at(-1)!;
    expect(last.method).toBe("GET");
    expect(new URL(last.url).pathname).toBe(`/api/v1/channels/${CH}/pins`);
  });

  it("viewers are refused edit, delete and pin without any request", async () => {
    const s = setup("viewer");
    await s.login();
    const before = s.f.calls.length;
    expect(await code(s.call("cb.editMessage", { ...ref, text: "a" }))).toBe("forbidden");
    expect(await code(s.call("cb.deleteMessage", ref))).toBe("forbidden");
    expect(await code(s.call("cb.pinMessage", { ...ref, on: true }))).toBe("forbidden");
    expect(s.f.calls.length).toBe(before);
  });

  it("manager preview is refused for edit, delete and pin without any request", async () => {
    const s = setup();
    await s.login();
    await s.call("cb.setPreview", { on: true });
    const before = s.f.calls.length;
    expect(await code(s.call("cb.editMessage", { ...ref, text: "a" }))).toBe("preview_active");
    expect(await code(s.call("cb.deleteMessage", ref))).toBe("preview_active");
    expect(await code(s.call("cb.pinMessage", { ...ref, on: true }))).toBe("preview_active");
    expect(s.f.calls.length).toBe(before);
  });

  it("is refused before signing in and rejects invalid input before any request", async () => {
    const s = setup();
    expect(await code(s.call("cb.editMessage", { ...ref, text: "a" }))).toBe("not_signed_in");
    await s.login();
    const before = s.f.calls.length;
    expect(await code(s.call("cb.editMessage", { ...ref, text: 5 }))).toBe("invalid_params");
    expect(await code(s.call("cb.pinMessage", { ...ref, on: "x" }))).toBe("invalid_params");
    expect(s.f.calls.length).toBe(before);
  });
});

describe("message notifier", () => {
  it("ignores edit, delete and pin events (no refetch, no alert)", async () => {
    const orca = makeOrca();
    const upstream = new Upstream({ orca, fetchImpl: makeFetch(() => json([])).fn });
    const get = vi.spyOn(upstream, "get").mockImplementation((async () => []) as never);
    const n = createMessageNotifier({ orca, upstream, state: () => ({ role: "member", previewManager: false, workspaceId: WS, userId: USER }) as never, now: () => 1_000_000 });
    n.reset(WS);
    await vi.waitFor(() => expect(get).toHaveBeenCalled());
    const calls = get.mock.calls.length;
    for (const kind of ["channel.message_edited", "channel.message_deleted", "channel.pinned"]) {
      await n.handle({ kind, resource_type: "channel", resource_id: CH, data: { message_id: MSG } });
    }
    expect(get.mock.calls.length).toBe(calls);
    expect(orca.notifications).toHaveLength(0);
  });
});
