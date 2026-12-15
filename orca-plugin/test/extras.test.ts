import { describe, expect, it, vi } from "vitest";
import { createHandlers } from "../worker/handlers";
import { Upstream } from "../worker/upstream";
import { json, makeFetch, makeOrca, UUID, UUID2 } from "./helpers";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const T1 = "33333333-3333-4333-8333-333333333333";
const T2 = "44444444-4444-4444-8444-444444444444";

function setup(opts: { workspaces?: { id: string; name: string; role: string }[]; role?: string; projects?: () => Response; tasks?: unknown } = {}) {
  const orca = makeOrca();
  const f = makeFetch((c) => {
    const u = new URL(c.url);
    if (u.pathname.endsWith("/auth/login")) return json({ access_token: "acc", refresh_token: "ref", expires_in: 900 });
    if (u.pathname.endsWith("/auth/me")) return json({ user: { id: UUID, email: "a@b.c", display_name: "A" }, workspaces: opts.workspaces ?? [{ id: UUID, name: "Team", role: opts.role ?? "member" }] });
    if (u.pathname.endsWith("/api/v1/projects")) return opts.projects ? opts.projects() : json([{ id: P1, name: "Alpha" }, { id: P2, name: "B".repeat(300) }]);
    if (u.pathname === `/api/v1/tasks/${T1}`) return json({ id: T1, title: "Fix\u0007 the \n bug " + "x".repeat(200) });
    if (u.pathname.endsWith("/api/v1/tasks")) return json(opts.tasks ?? { items: [{ id: T1, project_id: P1, title: "t1" }, { id: T2, project_id: P2, title: "t2" }, { id: "x", project_id: "99999999-9999-4999-8999-999999999999", title: "t3" }, { id: "y", title: "t4" }], next_cursor: null });
    return json({});
  });
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const realtime = { start: vi.fn(), stop: vi.fn() };
  const h = createHandlers({ orca, upstream, realtime: realtime as never });
  const call = (name: string, input: unknown = {}) => h.handlers[name](input, { panel: "p" }) as Promise<any>;
  const login = () => call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" });
  const reqs = () => f.calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`);
  return { orca, f, call, login, reqs, h, upstream };
}

describe("cb.queue project names", () => {
  it("adds project_name, capped, null when unknown or missing", async () => {
    const { call, login, reqs } = setup();
    await login();
    const r = await call("cb.queue");
    expect(r.items.map((t: any) => t.project_name)).toEqual(["Alpha", "B".repeat(120), null, null]);
    expect(reqs().filter((x) => x.includes("/projects"))).toEqual([`GET /api/v1/projects?workspace_id=${UUID}`]);
    expect(r.items[0]).toMatchObject({ id: T1, title: "t1", project_id: P1 });
  });

  it("caches the project map for 60 seconds", async () => {
    vi.useFakeTimers();
    try {
      const { call, login, reqs } = setup();
      await login();
      await call("cb.queue");
      await call("cb.queue");
      expect(reqs().filter((x) => x.includes("/projects"))).toHaveLength(1);
      vi.advanceTimersByTime(61_000);
      await call("cb.queue");
      expect(reqs().filter((x) => x.includes("/projects"))).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a projects failure does not fail the queue", async () => {
    const { call, login } = setup({ projects: () => json({ error: { code: "x", message: "m" } }, 500) });
    await login();
    const r = await call("cb.queue");
    expect(r.items).toHaveLength(4);
    expect(r.items.every((t: any) => t.project_name === null)).toBe(true);
  });

  it("ignores malformed project rows", async () => {
    const { call, login } = setup({ projects: () => json([{ id: P1, name: 5 }, null, { id: "nope", name: "x" }, { id: P2, name: "ok\u0000" }]) });
    await login();
    const r = await call("cb.queue");
    expect(r.items.map((t: any) => t.project_name)).toEqual([null, "ok", null, null]);
  });
});

describe("cb.context", () => {
  it("returns only repo and branch, sanitised", async () => {
    const { call, login, orca } = setup();
    orca.context = { workspaceId: "w", branch: "feat/x\u0007y", displayName: "my-repo", terminals: [{ id: "t" }], path: "C:\\secret" };
    await login();
    expect(await call("cb.context")).toEqual({ repo: "my-repo", branch: "feat/xy" });
    expect(orca.hostCalls).toContain("workspace.readContext");
  });

  it("derives only the name from a url or path and drops credentials", async () => {
    const { call, login, orca } = setup();
    await login();
    for (const [dn, want] of [
      ["https://user:pw@github.com/acme/widget.git", "acme/widget"],
      ["git@github.com:acme/widget.git", "acme/widget"],
      ["C:\\Users\\me\\code\\widget", "widget"],
      ["/home/me/widget", "widget"],
    ] as const) {
      orca.context = { branch: "main", displayName: dn };
      const r = await call("cb.context");
      expect(r.repo).toBe(want);
      expect(JSON.stringify(r)).not.toMatch(/pw|user|Users|home/);
    }
  });

  it("caps length at 120", async () => {
    const { call, login, orca } = setup();
    orca.context = { branch: "b".repeat(500), displayName: "r".repeat(500) };
    await login();
    const r = await call("cb.context");
    expect(r.repo).toHaveLength(120);
    expect(r.branch).toHaveLength(120);
  });

  it("null/failure/unavailable/odd shapes give nulls", async () => {
    const { call, orca } = setup();
    const nulls = { repo: null, branch: null };
    orca.context = null;
    expect(await call("cb.context")).toEqual(nulls);
    orca.context = { branch: 5, displayName: {} };
    expect(await call("cb.context")).toEqual(nulls);
    orca.context = "str";
    expect(await call("cb.context")).toEqual(nulls);
    orca.context = { branch: "m", displayName: "r" };
    orca.fail.add("workspace.readContext");
    expect(await call("cb.context")).toEqual(nulls);
    orca.fail.clear();
    orca.available.delete("workspace.readContext");
    orca.hostCalls.length = 0;
    expect(await call("cb.context")).toEqual(nulls);
    expect(orca.hostCalls).not.toContain("workspace.readContext");
  });

  it("rejects input and works signed out", async () => {
    const { call } = setup();
    await expect(call("cb.context", { x: 1 })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(call("cb.context", {})).resolves.toEqual({ repo: null, branch: null });
  });
});


const projectCalls = (reqs: () => string[]) => reqs().filter((x) => x.includes("/projects")).length;

describe("project name cache guards", () => {
  it("is reset on logout then login", async () => {
    const { call, login, reqs } = setup();
    await login();
    await call("cb.queue");
    await call("cb.logout");
    await login();
    await call("cb.queue");
    expect(projectCalls(reqs)).toBe(2);
  });

  it("is per workspace: a workspace switch fetches projects again", async () => {
    const { call, login, reqs } = setup({ workspaces: [{ id: UUID, name: "A", role: "member" }, { id: UUID2, name: "B", role: "member" }] });
    await login();
    await call("cb.setWorkspace", { workspaceId: UUID });
    await call("cb.queue");
    await call("cb.setWorkspace", { workspaceId: UUID2 });
    await call("cb.queue");
    expect(projectCalls(reqs)).toBe(2);
    await call("cb.queue");
    expect(projectCalls(reqs)).toBe(2);
  });

  it("does not cache a failed projects fetch", async () => {
    const { call, login, reqs } = setup({ projects: () => json({ error: { code: "x", message: "m" } }, 500) });
    await login();
    await call("cb.queue");
    await call("cb.queue");
    expect(projectCalls(reqs)).toBe(2);
  });
});

describe("repoName hardening", () => {
  it("returns only a last segment for windows paths, file urls and windows scp tails", async () => {
    const { call, login, orca } = setup();
    await login();
    for (const [dn, want] of [
      ["user@host:C:\\Users\\bob\\proj", "proj"],
      ["file:///C:/Users/bob/proj", "proj"],
      ["C:\\Users\\bob\\proj", "proj"],
      ["user@host:acme/widget.git", "acme/widget"],
    ] as const) {
      orca.context = { branch: "main", displayName: dn };
      const r = await call("cb.context");
      expect(r.repo).toBe(want);
      expect(JSON.stringify(r)).not.toMatch(/bob|user|Users|C:/);
    }
  });
});
