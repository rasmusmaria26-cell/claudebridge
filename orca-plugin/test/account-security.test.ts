import { describe, expect, it, vi } from "vitest";
import { createHandlers } from "../worker/handlers";
import { Upstream } from "../worker/upstream";
import { json, makeFetch, makeOrca, UUID } from "./helpers";

const GOOD = "a-new-passphrase-9";

function setup(role = "member", over: Record<string, () => Response> = {}) {
  const orca = makeOrca();
  const f = makeFetch((c) => {
    const p = new URL(c.url).pathname;
    for (const [suffix, fn] of Object.entries(over)) if (p.endsWith(suffix)) return fn();
    if (p.endsWith("/auth/login")) return json({ access_token: "acc-1", refresh_token: "ref-1", expires_in: 900 });
    if (p.endsWith("/auth/refresh")) return json({ access_token: "acc-r", refresh_token: "ref-r", expires_in: 900 });
    if (p.endsWith("/auth/change-password")) return json({ access_token: "acc-2", refresh_token: "ref-2", expires_in: 900 });
    if (p.endsWith("/auth/logout-all")) return new Response(null, { status: 204 });
    if (p.endsWith("/auth/me")) return json({ user: { id: UUID, email: "a@b.c", display_name: "A" }, workspaces: [{ id: UUID, name: "T", role }] });
    return json({ items: [] });
  });
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const realtime = { start: vi.fn(), stop: vi.fn() };
  const h = createHandlers({ orca, upstream, realtime: realtime as never });
  const call = (name: string, input: unknown = {}) => h.handlers[name](input, { panel: "p", signal: new AbortController().signal }) as Promise<any>;
  const login = () => call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" });
  const paths = () => f.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
  return { orca, f, call, login, realtime, paths, upstream };
}
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return null;
};
const stored = (o: ReturnType<typeof makeOrca>) => JSON.parse([...o.secrets.values()][0]).token;

describe("cb.changePassword", () => {
  it("sends the validated body, adopts the new tokens in memory and keyring and stays signed in", async () => {
    const s = setup();
    await s.login();
    expect(stored(s.orca)).toBe("ref-1");
    expect(await s.call("cb.changePassword", { currentPassword: "old-password-1", newPassword: GOOD })).toEqual({ ok: true });
    const sent = s.f.calls.find((c) => c.url.endsWith("/auth/change-password"))!;
    expect(sent.body).toEqual({ current_password: "old-password-1", new_password: GOOD });
    expect(sent.headers.authorization).toBe("Bearer acc-1");
    expect(stored(s.orca)).toBe("ref-2");
    await s.call("cb.queue"); // still signed in, now on the new access token
    expect(s.f.calls.at(-1)!.headers.authorization).toBe("Bearer acc-2");
    expect(s.upstream.hasSession()).toBe(true);
  });

  it("a wrong current password keeps the session and is not replayed", async () => {
    const s = setup("member", { "/auth/change-password": () => json({ error: { code: "invalid_credentials", message: "Current password is incorrect" } }, 401) });
    await s.login();
    expect(await code(s.call("cb.changePassword", { currentPassword: "nope-nope-1", newPassword: GOOD }))).toBe("invalid_credentials");
    expect(s.paths().filter((p) => p.endsWith("/auth/change-password"))).toHaveLength(1); // one throttle hit, no refresh-and-retry
    expect(s.paths().some((p) => p.endsWith("/auth/refresh"))).toBe(false);
    expect(s.upstream.hasSession()).toBe(true);
    expect(stored(s.orca)).toBe("ref-1");
  });

  it("turns a 429 Retry-After into a readable wait", async () => {
    const s = setup("member", {
      "/auth/change-password": () => new Response(JSON.stringify({ error: { code: "rate_limited", message: "x" } }), { status: 429, headers: { "retry-after": "45" } }),
    });
    await s.login();
    await expect(s.call("cb.changePassword", { currentPassword: "old-password-1", newPassword: GOOD })).rejects.toMatchObject({ status: 429, message: "Too many attempts. Try again in 45 seconds." });
  });

  it("validates input strictly before any network call", async () => {
    const s = setup();
    await s.login();
    const before = s.f.calls.length;
    for (const bad of [
      {},
      { currentPassword: "x", newPassword: "short" },
      { currentPassword: "old-password-1", newPassword: "x".repeat(129) },
      { currentPassword: "", newPassword: GOOD },
      { currentPassword: GOOD, newPassword: GOOD },
      { currentPassword: "old-password-1", newPassword: GOOD, extra: 1 },
      { currentPassword: 5, newPassword: GOOD },
    ]) {
      expect(await code(s.call("cb.changePassword", bad))).toBe("invalid_params");
    }
    expect(s.f.calls).toHaveLength(before);
  });

  it("works for a viewer (own account) but is blocked in Preview as Manager and when signed out", async () => {
    const v = setup("viewer");
    await v.login();
    expect(await v.call("cb.changePassword", { currentPassword: "old-password-1", newPassword: GOOD })).toEqual({ ok: true });

    const p = setup("owner");
    await p.login();
    await p.call("cb.setPreview", { on: true });
    expect(await code(p.call("cb.changePassword", { currentPassword: "old-password-1", newPassword: GOOD }))).toBe("preview_active");
    expect(p.paths().some((x) => x.endsWith("/auth/change-password"))).toBe(false);

    const out = setup();
    expect(await code(out.call("cb.changePassword", { currentPassword: "old-password-1", newPassword: GOOD }))).toBe("not_signed_in");
  });
});

describe("cb.logoutAll", () => {
  it("signs out everywhere, clears the keyring and tokens, and stops realtime", async () => {
    const s = setup("viewer"); // any role
    await s.login();
    const out = await s.call("cb.logoutAll");
    expect(out.signedIn).toBe(false);
    expect(s.paths().filter((p) => p.endsWith("/auth/logout-all"))).toHaveLength(1);
    expect(s.orca.secrets.size).toBe(0);
    expect(s.upstream.hasSession()).toBe(false);
    expect(s.realtime.stop).toHaveBeenCalled();
    expect(await code(s.call("cb.queue"))).toBe("not_signed_in");
  });

  it("keeps the session when the server call fails, so the user can retry", async () => {
    const s = setup("member", { "/auth/logout-all": () => json({ error: { code: "internal", message: "boom" } }, 500) });
    await s.login();
    expect(await code(s.call("cb.logoutAll"))).toBe("internal");
    expect(s.upstream.hasSession()).toBe(true);
    expect(s.orca.secrets.size).toBe(1);
  });

  it("an already-revoked session is just cleared locally", async () => {
    const s = setup("member", { "/auth/logout-all": () => json({ error: { code: "unauthenticated", message: "x" } }, 401) });
    await s.login();
    expect((await s.call("cb.logoutAll")).signedIn).toBe(false);
    expect(s.orca.secrets.size).toBe(0);
  });

  it("is blocked in Preview as Manager and rejects unexpected input", async () => {
    const s = setup("owner");
    await s.login();
    expect(await code(s.call("cb.logoutAll", { all: true }))).toBe("invalid_params");
    await s.call("cb.setPreview", { on: true });
    expect(await code(s.call("cb.logoutAll"))).toBe("preview_active");
    expect(s.upstream.hasSession()).toBe(true);
  });
});
