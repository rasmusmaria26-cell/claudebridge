import { describe, expect, it } from "vitest";
import { Upstream } from "../worker/upstream";
import { deferred, json, makeFetch, makeOrca } from "./helpers";

const BASE = new URL("http://127.0.0.1:8010");
const tokens = (n: number, expires = 900) => json({ access_token: `acc-${n}`, refresh_token: `ref-${n}`, token_type: "bearer", expires_in: expires });

function setup(route: Parameters<typeof makeFetch>[0], orcaOpts = {}) {
  const orca = makeOrca(orcaOpts);
  const f = makeFetch(route);
  let t = 1_000_000;
  const up = new Upstream({ orca, fetchImpl: f.fn, now: () => t });
  up.setServer(BASE);
  return { orca, f, up, advance: (ms: number) => (t += ms) };
}

describe("Upstream", () => {
  it("login stores only the refresh token via secrets.set, never the access token", async () => {
    const { orca, up } = setup(() => tokens(1));
    await up.init();
    await up.login("a@b.c", "pw");
    expect([...orca.secrets.keys()]).toEqual(["refresh_token"]);
    expect(JSON.parse(orca.secrets.get("refresh_token")!)).toEqual({ origin: "http://127.0.0.1:8010", token: "ref-1" });
    expect(JSON.stringify([...orca.secrets, ...orca.storage, orca.settings])).not.toContain("acc-1");
    expect(await up.accessToken()).toBe("acc-1");
    expect(up.keyring()).toBe("os-keyring");
  });

  it("memory-only when the keyring is unavailable: nothing persisted", async () => {
    const { orca, up } = setup(() => tokens(1), { protection: "unavailable" });
    await up.init();
    await up.login("a@b.c", "pw");
    expect(orca.secrets.size).toBe(0);
    expect(orca.hostCalls).not.toContain("secrets.set");
    expect(up.keyring()).toBe("memory-only");
    expect(up.hasSession()).toBe(true);
  });

  it("restores a stored refresh token on init", async () => {
    const { orca, up } = setup(() => tokens(2));
    orca.secrets.set("refresh_token", JSON.stringify({ origin: "http://127.0.0.1:8010", token: "ref-0" }));
    await up.init();
    expect(up.hasSession()).toBe(true);
    expect(await up.accessToken()).toBe("acc-2");
    expect(JSON.parse(orca.secrets.get("refresh_token")!).token).toBe("ref-2");
  });

  it("refreshes once under concurrent calls (single flight)", async () => {
    let n = 1;
    const { f, up, advance } = setup((c) => (c.url.endsWith("/auth/login") ? tokens(1, 60) : tokens(++n)));
    await up.init();
    await up.login("a@b.c", "pw");
    advance(120_000); // expired
    const out = await Promise.all([up.accessToken(), up.accessToken(), up.accessToken()]);
    expect(new Set(out)).toEqual(new Set(["acc-2"]));
    expect(f.calls.filter((c) => c.url.endsWith("/auth/refresh"))).toHaveLength(1);
    expect(f.calls.find((c) => c.url.endsWith("/auth/refresh"))!.body).toEqual({ refresh_token: "ref-1" });
  });

  it("retries once on 401 with a fresh token", async () => {
    let meCalls = 0;
    const { f, up } = setup((c) => {
      if (c.url.endsWith("/auth/login")) return tokens(1);
      if (c.url.endsWith("/auth/refresh")) return tokens(2);
      meCalls++;
      return c.headers.authorization === "Bearer acc-2" ? json({ ok: 1 }) : json({ error: { code: "unauthenticated", message: "x" } }, 401);
    });
    await up.init();
    await up.login("a@b.c", "pw");
    expect(await up.get("/auth/me")).toEqual({ ok: 1 });
    expect(meCalls).toBe(2);
    expect(f.calls.filter((c) => c.url.endsWith("/auth/refresh"))).toHaveLength(1);
  });

  it("does not loop when the retry is also 401", async () => {
    const { f, up } = setup((c) => (c.url.includes("/auth/login") ? tokens(1) : c.url.includes("/auth/refresh") ? tokens(2) : json({ error: { code: "unauthenticated", message: "x" } }, 401)));
    await up.init();
    await up.login("a@b.c", "pw");
    await expect(up.get("/auth/me")).rejects.toMatchObject({ status: 401 });
    expect(f.calls.filter((c) => c.url.endsWith("/auth/me"))).toHaveLength(2);
  });

  it("clears the stored refresh token and reports signed out when refresh returns 401", async () => {
    const { orca, up, advance, f } = setup((c) => (c.url.endsWith("/auth/login") ? tokens(1, 60) : json({ error: { code: "unauthenticated", message: "revoked" } }, 401)));
    await up.init();
    await up.login("a@b.c", "pw");
    advance(120_000);
    await expect(up.accessToken()).rejects.toMatchObject({ code: "signed_out" });
    expect(orca.secrets.has("refresh_token")).toBe(false);
    expect(up.hasSession()).toBe(false);
    // No retry storm: further calls fail locally without touching the network.
    const before = f.calls.length;
    await expect(up.accessToken()).rejects.toMatchObject({ code: "signed_out" });
    expect(f.calls.length).toBe(before);
  });

  it("keeps the session on a network failure during refresh", async () => {
    let fail = false;
    const { up, advance } = setup((c) => {
      if (fail) throw new TypeError("fetch failed");
      return tokens(1, 60);
    });
    await up.init();
    await up.login("a@b.c", "pw");
    advance(120_000);
    fail = true;
    await expect(up.accessToken()).rejects.toMatchObject({ code: "upstream_unreachable" });
    expect(up.hasSession()).toBe(true);
  });

  it("refuses a redirect to another origin and never follows redirects", async () => {
    const { f, up } = setup(() => new Response(null, { status: 302, headers: { location: "https://evil.test/steal" } }));
    await up.init();
    await expect(up.login("a@b.c", "pw")).rejects.toMatchObject({ code: "redirect_refused" });
    expect(f.calls.every((c) => c.redirect === "manual")).toBe(true);
    expect(f.calls.every((c) => c.url.startsWith("http://127.0.0.1:8010/api/v1/"))).toBe(true);
  });

  it("sends requests only to the configured origin and never puts a token in the URL", async () => {
    const { f, up } = setup((c) => (c.url.endsWith("/auth/login") ? tokens(1) : json({ items: [] })));
    await up.init();
    await up.login("a@b.c", "pw");
    await up.get("/tasks?status=submitted&limit=50");
    for (const c of f.calls) {
      expect(new URL(c.url).origin).toBe(BASE.origin);
      expect(c.url).not.toMatch(/acc-1|ref-1/);
    }
  });

  it("logout calls the server, deletes the secret and clears memory", async () => {
    const { orca, up, f } = setup(() => tokens(1));
    await up.init();
    await up.login("a@b.c", "pw");
    await up.logout();
    expect(f.calls.at(-1)!.url).toMatch(/\/auth\/logout$/);
    expect(orca.secrets.size).toBe(0);
    expect(up.hasSession()).toBe(false);
  });

  it("surfaces server error code and message", async () => {
    const { up } = setup((c) => (c.url.endsWith("/auth/login") ? tokens(1) : json({ error: { code: "conflict", message: "CI is failing" } }, 409)));
    await up.init();
    await up.login("a@b.c", "pw");
    await expect(up.post("/tasks/x/review" as never, {})).rejects.toMatchObject({ code: "conflict", status: 409, message: "CI is failing" });
  });

  it("ignores and deletes a stored refresh token bound to another origin, or in the legacy plain format", async () => {
    for (const stored of [JSON.stringify({ origin: "https://other.test", token: "ref-x" }), "ref-plain", "{bad json", JSON.stringify({ token: "ref-x" })]) {
      const { orca, up, f } = setup(() => tokens(2));
      orca.secrets.set("refresh_token", stored);
      await up.init();
      expect(up.hasSession()).toBe(false);
      expect(orca.secrets.has("refresh_token")).toBe(false);
      expect(f.calls).toHaveLength(0);
    }
  });

  describe("session epoch (refresh racing with logout, login and setServer)", () => {
    function racing() {
      const gate = deferred<Response>();
      let loginN = 1;
      const s = setup((c) => {
        if (c.url.endsWith("/auth/login")) return tokens(loginN++, 60);
        if (c.url.endsWith("/auth/refresh")) return gate.promise;
        if (c.url.endsWith("/auth/logout")) return new Response(null, { status: 204 });
        return json({});
      });
      const setCalls = () => s.orca.hostCalls.filter((n) => n === "secrets.set").length;
      return { ...s, gate, setCalls };
    }

    it("logout during an in-flight refresh leaves the session signed out and writes nothing", async () => {
      const r = racing();
      await r.up.init();
      await r.up.login("a@b.c", "pw");
      r.advance(120_000);
      const p = r.up.accessToken().catch((e) => e);
      await Promise.resolve();
      await Promise.resolve();
      const before = r.setCalls();
      await r.up.logout();
      r.gate.resolve(tokens(9));
      await p;
      expect(r.up.hasSession()).toBe(false);
      expect(r.orca.secrets.size).toBe(0);
      expect(r.setCalls()).toBe(before);
      await expect(r.up.accessToken()).rejects.toMatchObject({ code: "signed_out" });
    });

    it("setServer to another origin during a refresh does not adopt the old server's tokens", async () => {
      const r = racing();
      await r.up.init();
      await r.up.login("a@b.c", "pw");
      r.advance(120_000);
      const p = r.up.accessToken().catch((e) => e);
      await Promise.resolve();
      await Promise.resolve();
      const before = r.setCalls();
      r.up.setServer(new URL("http://localhost:9000"));
      r.gate.resolve(tokens(9));
      await p;
      expect(r.up.hasSession()).toBe(false);
      expect(r.setCalls()).toBe(before);
    });

    it("a stale 401 from an old refresh does not wipe a newer login", async () => {
      const r = racing();
      await r.up.init();
      await r.up.login("a@b.c", "pw"); // acc-1
      r.advance(120_000);
      const p = r.up.accessToken().catch((e) => e);
      await Promise.resolve();
      await Promise.resolve();
      await r.up.login("a@b.c", "pw"); // acc-2, newer session
      r.gate.resolve(json({ error: { code: "unauthenticated", message: "revoked" } }, 401));
      await p;
      expect(r.up.hasSession()).toBe(true);
      expect(await r.up.accessToken()).toBe("acc-2");
      expect(JSON.parse(r.orca.secrets.get("refresh_token")!).token).toBe("ref-2");
    });
  });

  it("login to a new origin that fails keeps the previous session untouched", async () => {
    const { up } = setup((c) => (new URL(c.url).hostname === "localhost" ? json({ error: { code: "unauthenticated", message: "bad" } }, 401) : tokens(1)));
    await up.init();
    await up.login("a@b.c", "pw");
    await expect(up.login("a@b.c", "bad", new URL("http://localhost:9000"))).rejects.toMatchObject({ status: 401 });
    expect(up.serverUrl()!.origin).toBe("http://127.0.0.1:8010");
    expect(await up.accessToken()).toBe("acc-1");
  });

  describe("origin guard", () => {
    it.each(["//evil.test/x", "https://evil.test/x", "@evil.test/x", "/\\evil.test", "auth/me", "http://127.0.0.1:8010/x"])("refuses the crafted path %j before any request", async (path) => {
      const { up, f } = setup(() => json({}));
      await up.init();
      await expect((up as any).raw("GET", path)).rejects.toMatchObject({ code: "invalid_path" });
      expect(f.calls).toHaveLength(0);
    });
  });

  describe("redirects are refused with every status and endpoint", () => {
    const loc = { location: "https://evil.test/steal" };
    it.each([301, 302, 303, 307, 308])("status %i", async (status) => {
      const redirect = () => new Response(null, { status, headers: loc });
      // login
      let s = setup(redirect);
      await s.up.init();
      await expect(s.up.login("a@b.c", "pw")).rejects.toMatchObject({ code: "redirect_refused" });
      expect(s.f.calls).toHaveLength(1);
      expect(s.f.calls[0].redirect).toBe("manual");
      // refresh: session kept, nothing followed
      let mode = "ok";
      s = setup((c) => (mode === "ok" ? tokens(1, 60) : redirect()));
      await s.up.init();
      await s.up.login("a@b.c", "pw");
      s.advance(120_000);
      mode = "redirect";
      const n = s.f.calls.length;
      await expect(s.up.accessToken()).rejects.toMatchObject({ code: "redirect_refused" });
      expect(s.f.calls.length - n).toBe(1);
      expect(s.up.hasSession()).toBe(true);
      expect(s.f.calls.at(-1)!.redirect).toBe("manual");
      // authed GET
      mode = "ok";
      s = setup((c) => (c.url.endsWith("/auth/login") ? tokens(1) : redirect()));
      await s.up.init();
      await s.up.login("a@b.c", "pw");
      await expect(s.up.get("/auth/me")).rejects.toMatchObject({ code: "redirect_refused" });
      expect(s.f.calls.at(-1)!.url).toBe("http://127.0.0.1:8010/api/v1/auth/me");
      // logout: best effort, no follow, session cleared
      s = setup((c) => (c.url.endsWith("/auth/login") ? tokens(1) : redirect()));
      await s.up.init();
      await s.up.login("a@b.c", "pw");
      const m = s.f.calls.length;
      await s.up.logout();
      expect(s.f.calls.length - m).toBe(1);
      expect(s.up.hasSession()).toBe(false);
    });
  });

  it("keeps the session when refresh fails with a 5xx", async () => {
    let fail = false;
    const { up, advance } = setup(() => (fail ? json({}, 503) : tokens(1, 60)));
    await up.init();
    await up.login("a@b.c", "pw");
    advance(120_000);
    fail = true;
    await expect(up.accessToken()).rejects.toMatchObject({ status: 503 });
    expect(up.hasSession()).toBe(true);
  });

  it("falls back to memory-only when the keyring write fails, and keeps working", async () => {
    const { orca, up } = setup(() => tokens(1));
    await up.init();
    orca.fail.add("secrets.set");
    await up.login("a@b.c", "pw");
    expect(up.keyring()).toBe("memory-only");
    expect(orca.secrets.size).toBe(0);
    expect(await up.accessToken()).toBe("acc-1");
  });
});
