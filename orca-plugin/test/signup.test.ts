import { describe, expect, it, vi } from "vitest";
import { createHandlers } from "../worker/handlers";
import { Upstream } from "../worker/upstream";
import { parseAuthConfigInput, parseSignupInput } from "../worker/validate";
import { json, makeFetch, makeOrca, UUID } from "./helpers";

const PW = "correct horse battery";

function setup(opts: { config?: () => Response; signup?: () => Response; settings?: Record<string, unknown> } = {}) {
  const orca = makeOrca({ settings: opts.settings });
  const f = makeFetch((c) => {
    const p = new URL(c.url).pathname;
    if (p.endsWith("/auth/config")) return opts.config?.() ?? json({ signup_enabled: true, invite_code_required: false });
    if (p.endsWith("/auth/signup")) return opts.signup?.() ?? json({ user: { id: UUID }, workspace: { id: UUID, name: "W", role: "owner" } }, 201);
    if (p.endsWith("/auth/login")) return json({ access_token: "acc", refresh_token: "ref", expires_in: 900 });
    if (p.endsWith("/auth/me")) return json({ user: { id: UUID, display_name: "New" }, workspaces: [{ id: UUID, name: "W", role: "owner" }] });
    return json({ items: [] });
  });
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const realtime = { start: vi.fn(), stop: vi.fn() };
  const h = createHandlers({ orca, upstream, realtime: realtime as never });
  const call = (name: string, input: unknown = {}) => h.handlers[name](input, { panel: "p", signal: new AbortController().signal }) as Promise<any>;
  return { orca, f, call, realtime };
}

const good = { email: "new@example.com", password: PW, displayName: "New Person", serverUrl: "http://127.0.0.1:8010" };

describe("signup validation", () => {
  it("accepts a valid payload, trims, and rejects unknown keys and short passwords", () => {
    expect(parseSignupInput({ ...good, displayName: "  Ada ", inviteCode: " code " })).toMatchObject({ displayName: "Ada", inviteCode: "code" });
    expect(() => parseSignupInput({ ...good, password: "short" })).toThrow(/12 characters/);
    expect(() => parseSignupInput({ ...good, displayName: "   " })).toThrow();
    expect(() => parseSignupInput({ ...good, extra: 1 })).toThrow();
    expect(() => parseSignupInput({ ...good, email: "x".repeat(400) })).toThrow();
    expect(parseAuthConfigInput(undefined)).toEqual({});
    expect(() => parseAuthConfigInput({ nope: 1 })).toThrow();
  });
});

describe("cb.authConfig", () => {
  it("returns the server's public sign-up rules", async () => {
    const t = setup({ config: () => json({ signup_enabled: false, invite_code_required: true }) });
    expect(await t.call("cb.authConfig", { serverUrl: "http://127.0.0.1:8010" })).toEqual({ signup_enabled: false, invite_code_required: true, unknown: false });
    expect(t.f.calls[0].url).toBe("http://127.0.0.1:8010/api/v1/auth/config");
    expect(t.f.calls[0].headers.authorization).toBeUndefined();
  });

  it("falls back to permissive defaults flagged unknown when the server cannot answer", async () => {
    const t = setup({ config: () => json({ error: { code: "x" } }, 503) });
    expect(await t.call("cb.authConfig", { serverUrl: "http://127.0.0.1:8010" })).toEqual({ signup_enabled: true, invite_code_required: false, unknown: true });
  });

  it("refuses an insecure or malformed server address", async () => {
    const t = setup();
    await expect(t.call("cb.authConfig", { serverUrl: "http://evil.example.com" })).rejects.toBeTruthy();
    expect(t.f.calls).toHaveLength(0);
  });
});

describe("cb.signup", () => {
  it("creates the account, signs in, remembers the server and never stores the password", async () => {
    const t = setup();
    const s = await t.call("cb.signup", { ...good, inviteCode: "open-sesame" });
    expect(s.signedIn).toBe(true);
    const signup = t.f.calls.find((c) => c.url.endsWith("/auth/signup"))!;
    expect(signup.body).toEqual({ email: "new@example.com", password: PW, display_name: "New Person", invite_code: "open-sesame" });
    expect(signup.headers.authorization).toBeUndefined();
    expect(signup.redirect).toBe("manual");
    expect(t.f.calls.some((c) => c.url.endsWith("/auth/login"))).toBe(true);
    const blob = JSON.stringify([[...t.orca.secrets.values()], [...t.orca.storage.values()], t.orca.settings, t.orca.logs, t.orca.hostCalls]);
    expect(blob).not.toContain(PW);
    expect(blob).not.toContain("open-sesame");
    expect(t.orca.settings.server).toBe("http://127.0.0.1:8010");
  });

  it("omits the invite code when none is given", async () => {
    const t = setup();
    await t.call("cb.signup", good);
    expect(t.f.calls.find((c) => c.url.endsWith("/auth/signup"))!.body).not.toHaveProperty("invite_code");
  });

  it.each([
    [403, "signup_disabled"],
    [403, "invalid_invite_code"],
    [409, "email_taken"],
    [422, "validation_error"],
  ])("surfaces %s %s from the server and signs nobody in", async (status, code) => {
    const t = setup({ signup: () => json({ error: { code, message: "no" } }, status) });
    await expect(t.call("cb.signup", good)).rejects.toMatchObject({ code, status });
    expect(t.f.calls.some((c) => c.url.endsWith("/auth/login"))).toBe(false);
    expect(t.orca.secrets.size).toBe(0);
    expect(t.realtime.stop).not.toHaveBeenCalled();
  });

  it("explains a 429 with the Retry-After wait", async () => {
    const t = setup({ signup: () => new Response(JSON.stringify({ error: { code: "rate_limited" } }), { status: 429, headers: { "retry-after": "42", "content-type": "application/json" } }) });
    await expect(t.call("cb.signup", good)).rejects.toMatchObject({ status: 429, message: expect.stringContaining("42 seconds") });
  });

  it("does not follow a redirect and does not leak the password into the error", async () => {
    const t = setup({ signup: () => new Response(null, { status: 302, headers: { location: "https://evil.example.com" } }) });
    const err = await t.call("cb.signup", good).catch((e) => e);
    expect(err.code).toBe("redirect_refused");
    expect(String(err.message)).not.toContain(PW);
  });

  it("keeps an existing session when a new sign-up fails", async () => {
    const t = setup({ signup: () => json({ error: { code: "email_taken" } }, 409) });
    await t.call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" });
    await expect(t.call("cb.signup", good)).rejects.toMatchObject({ code: "email_taken" });
    expect((await t.call("cb.ping")).signedIn).toBe(true);
  });

  it("rejects a too-short password before any network call", async () => {
    const t = setup();
    await expect(t.call("cb.signup", { ...good, password: "short" })).rejects.toMatchObject({ code: "invalid_params" });
    expect(t.f.calls).toHaveLength(0);
  });
});
