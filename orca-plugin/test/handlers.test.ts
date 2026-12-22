import { describe, expect, it, vi } from "vitest";
import { createHandlers } from "../worker/handlers";
import { Upstream } from "../worker/upstream";
import { json, makeFetch, makeOrca, UUID, UUID2 } from "./helpers";

const WS_ID = UUID;
const WS2 = UUID2;

interface Opts {
  role?: string;
  workspaces?: { id: string; name: string; role: string }[];
  protection?: "os-keyring" | "unavailable";
  dashboardUrl?: string | null;
  seed?: (o: ReturnType<typeof makeOrca>) => void;
}

function setup(opts: Opts = {}) {
  const workspaces = opts.workspaces ?? [{ id: WS_ID, name: "Team", role: opts.role ?? "member" }];
  const orca = makeOrca({ protection: opts.protection });
  opts.seed?.(orca);
  const f = makeFetch((c) => {
    const u = new URL(c.url);
    if (u.pathname.endsWith("/auth/login")) {
      if (c.body?.password === "bad" || u.hostname === "localhost") return json({ error: { code: "unauthenticated", message: "bad credentials" } }, 401);
      return json({ access_token: "acc", refresh_token: "ref", expires_in: 900 });
    }
    if (u.pathname.endsWith("/auth/refresh")) return json({ access_token: "acc", refresh_token: "ref2", expires_in: 900 });
    if (u.pathname.endsWith("/auth/me")) return json({ user: { id: UUID, email: "a@b.c", display_name: "A" }, workspaces, ...(opts.dashboardUrl !== undefined ? { dashboard_url: opts.dashboardUrl } : {}) });
    if (u.pathname.endsWith("/auth/logout")) return new Response(null, { status: 204 });
    if (u.pathname.endsWith("/auth/profile")) {
      return json({ id: UUID, email: "a@b.c", display_name: c.body?.display_name ?? "A", avatar: c.body?.avatar ?? null });
    }
    if (u.pathname.endsWith("/review")) return json({ id: UUID, status: "completed" });
    return json({ items: [] });
  });
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const realtime = { start: vi.fn(), stop: vi.fn() };
  const h = createHandlers({ orca, upstream, realtime: realtime as never });
  const call = (name: string, input: unknown = {}) => h.handlers[name](input, { panel: "p", signal: new AbortController().signal }) as Promise<any>;
  const login = () => call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" });
  const reqs = () => f.calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`);
  return { orca, f, call, login, realtime, h, reqs, upstream };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return null;
};

describe("handlers", () => {
  it("registers exactly the typed handlers", () => {
    const { h } = setup();
    expect(Object.keys(h.handlers).sort()).toEqual([
      "cb.activity",
      "cb.agents",
      "cb.approvals",
      "cb.authConfig",
      "cb.cancelScheduledMessage",
      "cb.changePassword",
      "cb.channelMessages",
      "cb.channels",
      "cb.context",
      "cb.createChannel",
      "cb.createInvite",
      "cb.createMemory",
      "cb.createProject",
      "cb.createReminder",
      "cb.createTask",
      "cb.decideApproval",
      "cb.decideDecision",
      "cb.decisions",
      "cb.deleteMessage",
      "cb.directory",
      "cb.dismissReminder",
      "cb.editMessage",
      "cb.hosts",
      "cb.invites",
      "cb.joinInvite",
      "cb.login",
      "cb.logout",
      "cb.logoutAll",
      "cb.markChannelRead",
      "cb.memorySearch",
      "cb.messages",
      "cb.openDm",
      "cb.openFile",
      "cb.pinMessage",
      "cb.ping",
      "cb.pinnedMessages",
      "cb.previewInvite",
      "cb.projectContext",
      "cb.projectDecisions",
      "cb.projects",
      "cb.provisionProjectAgents",
      "cb.pulse",
      "cb.queue",
      "cb.reactToMessage",
      "cb.registerAgent",
      "cb.registerHost",
      "cb.reminders",
      "cb.retryTask",
      "cb.review",
      "cb.revokeHost",
      "cb.revokeInvite",
      "cb.scheduleMessage",
      "cb.scheduledMessages",
      "cb.sendChannelMessage",
      "cb.session",
      "cb.setPreview",
      "cb.setTyping",
      "cb.setViewing",
      "cb.setWorkspace",
      "cb.signup",
      "cb.task",
      "cb.tasks",
      "cb.updateProfile",
    ]);
  });

  it("cb.session signed out reports signedIn false and keyring state", async () => {
    const { call } = setup();
    await expect(call("cb.session")).resolves.toEqual({ signedIn: false, me: null, role: null, workspaces: [], workspaceId: null, previewManager: false, keyring: "os-keyring", dashboardUrl: null, servers: { local: "http://127.0.0.1:8010", hosted: null, current: "http://127.0.0.1:8010" } });
  });

  it("cb.session reports memory-only when the keyring is unavailable", async () => {
    const { call, login, orca } = setup({ protection: "unavailable" });
    expect((await call("cb.session")).keyring).toBe("memory-only");
    await login();
    expect((await call("cb.session")).keyring).toBe("memory-only");
    expect(orca.secrets.size).toBe(0);
  });

  it("login persists the validated server URL, returns the session and starts realtime", async () => {
    const { call, login, orca, realtime } = setup({ role: "member" });
    const s = await login();
    expect(s).toEqual({ signedIn: true, me: { id: UUID, displayName: "A" }, role: "member", workspaces: [{ id: WS_ID, name: "Team", role: "member" }], workspaceId: WS_ID, previewManager: false, keyring: "os-keyring", dashboardUrl: null, servers: { local: "http://127.0.0.1:8010", hosted: null, current: "http://127.0.0.1:8010" } });
    expect(orca.settings.server).toBe("http://127.0.0.1:8010");
    expect(realtime.start).toHaveBeenCalledWith(WS_ID);
    expect(JSON.stringify(s)).not.toMatch(/acc|ref/);
    expect((await call("cb.session")).signedIn).toBe(true);
  });

  it("carries a safe dashboardUrl from /auth/me, rejects unsafe values, and clears on logout", async () => {
    const good = setup({ dashboardUrl: "https://claudebridge.onrender.com/tasks" });
    const s = await good.login();
    expect(s.dashboardUrl).toBe("https://claudebridge.onrender.com");
    await good.call("cb.logout");
    expect((await good.call("cb.session")).dashboardUrl).toBeNull();

    const evil = setup({ dashboardUrl: "http://evil.example.com" });
    expect((await evil.login()).dashboardUrl).toBeNull();
  });

  it("a local sign-in does not overwrite the remembered hosted server", async () => {
    const { call, login, orca } = setup({ seed: (o) => { o.settings.hostedServer = "https://cb.example.com/"; } });
    const s = await login();
    expect(orca.settings.hostedServer).toBe("https://cb.example.com/");
    expect(s.servers.hosted).toBe("https://cb.example.com");
    expect(s.servers.local).toBe("http://127.0.0.1:8010");
    expect((await call("cb.session")).servers.hosted).toBe("https://cb.example.com");
  });

  it("login rejects a bad server URL with invalid_params and does no network call", async () => {
    const { call, f } = setup();
    for (const serverUrl of ["http://example.com", "https://x@evil.test", "javascript:alert(1)"]) {
      expect(await code(call("cb.login", { email: "a@b.c", password: "pw", serverUrl }))).toBe("invalid_params");
    }
    expect(f.calls).toHaveLength(0);
  });

  it("login validates email and password", async () => {
    const { call } = setup();
    expect(await code(call("cb.login", { email: "", password: "pw" }))).toBe("invalid_params");
    expect(await code(call("cb.login", { email: "a@b.c", password: 5 }))).toBe("invalid_params");
    expect(await code(call("cb.login", { email: "a@b.c", password: "pw", extra: 1 }))).toBe("invalid_params");
  });

  it("several workspaces: no automatic choice until set; setWorkspace validates membership", async () => {
    const { call, login, realtime } = setup({
      workspaces: [
        { id: WS_ID, name: "A", role: "viewer" },
        { id: WS2, name: "B", role: "admin" },
      ],
    });
    const s = await login();
    expect(s.workspaceId).toBeNull();
    expect(s.role).toBeNull();
    expect(s.workspaces).toHaveLength(2);
    expect(realtime.start).not.toHaveBeenCalled();
    expect(await code(call("cb.queue"))).toBe("no_workspace");
    expect(await code(call("cb.setWorkspace", { workspaceId: "11111111-1111-4111-8111-111111111111" }))).toBe("invalid_params");
    expect(await code(call("cb.setWorkspace", { workspaceId: "nope" }))).toBe("invalid_params");
    const s2 = await call("cb.setWorkspace", { workspaceId: WS2 });
    expect(s2.role).toBe("admin");
    expect(realtime.start).toHaveBeenCalledWith(WS2);
  });

  it("zero workspaces: signed in with an empty list and no role", async () => {
    const { login } = setup({ workspaces: [] });
    const s = await login();
    expect(s).toMatchObject({ signedIn: true, role: null, workspaces: [], workspaceId: null });
  });

  it("the stored workspace choice is reused", async () => {
    const { call, login, orca } = setup({
      workspaces: [
        { id: WS_ID, name: "A", role: "viewer" },
        { id: WS2, name: "B", role: "admin" },
      ],
    });
    orca.storage.set("workspaceId", WS2);
    await login();
    expect((await call("cb.session")).workspaceId).toBe(WS2);
  });

  it("each read handler calls exactly one fixed path", async () => {
    const { call, login, f, reqs } = setup();
    await login();
    const table: [string, RegExp][] = [
      ["cb.queue", new RegExp(`^GET /api/v1/tasks\\?workspace_id=${WS_ID}&status=submitted&status=reviewing&limit=50$`)],
      ["cb.agents", new RegExp(`^GET /api/v1/agents\\?workspace_id=${WS_ID}$`)],
      ["cb.pulse", new RegExp(`^GET /api/v1/overview\\?workspace_id=${WS_ID}$`)],
      ["cb.decisions", new RegExp(`^GET /api/v1/memory/search\\?workspace_id=${WS_ID}&category=technical_decision&limit=10$`)],
      ["cb.messages", new RegExp(`^GET /api/v1/messages\\?workspace_id=${WS_ID}&limit=30$`)],
      ["cb.projects", new RegExp(`^GET /api/v1/projects\\?workspace_id=${WS_ID}$`)],
      ["cb.approvals", new RegExp(`^GET /api/v1/approvals\\?workspace_id=${WS_ID}&status=pending&limit=50$`)],
      ["cb.tasks", new RegExp(`^GET /api/v1/tasks\\?workspace_id=${WS_ID}&limit=100$`)],
    ];
    for (const [name, re] of table) {
      const before = f.calls.length;
      await call(name);
      expect(f.calls.length - before).toBe(name === "cb.queue" ? 2 : 1);
      expect(reqs().slice(before).some((r) => re.test(r))).toBe(true);
    }
  });

  it("cb.messages filters by agentId when valid UUID and rejects bad agentId", async () => {
    const { call, login, f, reqs } = setup();
    await login();
    await call("cb.messages", { agentId: UUID });
    expect(reqs().at(-1)).toBe(`GET /api/v1/messages?workspace_id=${WS_ID}&limit=30&agent_id=${UUID}`);
    const n = f.calls.length;
    expect(await code(call("cb.messages", { agentId: "not-a-uuid" }))).toBe("invalid_params");
    expect(f.calls.length).toBe(n);
  });

  it("cb.task, cb.createTask, cb.retryTask, and cb.decideApproval enforce validation and permissions", async () => {
    const { call, login, f, reqs } = setup({ role: "member" });
    await login();
    await call("cb.task", { taskId: UUID });
    expect(reqs().at(-1)).toBe(`GET /api/v1/tasks/${UUID}`);

    await call("cb.createTask", { projectId: UUID, title: "Fix auth", priority: "high", acceptanceCriteria: ["Tests pass"] });
    const post = f.calls.at(-1)!;
    expect(post.method).toBe("POST");
    expect(new URL(post.url).pathname).toBe("/api/v1/tasks");
    expect(post.body).toEqual({
      project_id: UUID,
      title: "Fix auth",
      description: "",
      priority: "high",
      acceptance_criteria: ["Tests pass"],
    });

    await call("cb.retryTask", { taskId: UUID });
    expect(reqs().at(-1)).toBe(`POST /api/v1/tasks/${UUID}/retry`);

    await call("cb.decideApproval", { approvalId: UUID, decision: "approve" });
    expect(reqs().at(-1)).toBe(`POST /api/v1/approvals/${UUID}/approve`);

    expect(await code(call("cb.createTask", { projectId: UUID, title: "   " }))).toBe("invalid_params");
    expect(await code(call("cb.decideApproval", { approvalId: UUID, decision: "nope" }))).toBe("invalid_params");
  });

  it("write actions are refused for viewers and when previewManager is active", async () => {
    const { call, login, f } = setup({ role: "viewer" });
    await login();
    const before = f.calls.length;
    expect(await code(call("cb.createTask", { projectId: UUID, title: "Blocked" }))).toBe("forbidden");
    expect(await code(call("cb.retryTask", { taskId: UUID }))).toBe("forbidden");
    expect(await code(call("cb.decideApproval", { approvalId: UUID, decision: "reject" }))).toBe("forbidden");
    expect(f.calls.length).toBe(before);
  });

  it("cb.ping makes no network call", async () => {
    const { call, login, f } = setup();
    await login();
    const n = f.calls.length;
    expect(await call("cb.ping")).toMatchObject({ ok: true, signedIn: true });
    expect(f.calls.length).toBe(n);
  });

  it("read handlers fail with not_signed_in when signed out", async () => {
    const { call, f } = setup();
    expect(await code(call("cb.queue"))).toBe("not_signed_in");
    expect(f.calls).toHaveLength(0);
  });

  it("cb.review forwards to POST /tasks/{id}/review with {action, reason, override}", async () => {
    const { call, login, f } = setup({ role: "member" });
    await login();
    await call("cb.review", { taskId: UUID, action: "approve", reason: "ok", override: true });
    const last = f.calls.at(-1)!;
    expect(last.method).toBe("POST");
    expect(new URL(last.url).pathname).toBe(`/api/v1/tasks/${UUID}/review`);
    expect(last.body).toEqual({ action: "approve", reason: "ok", override: true });
    await call("cb.review", { taskId: UUID, action: "reject", reason: "no" });
    expect(f.calls.at(-1)!.body).toEqual({ action: "reject", reason: "no", override: false });
  });

  it("cb.review rejects bad input with invalid_params and makes no call", async () => {
    const { call, login, f } = setup({ role: "member" });
    await login();
    const n = f.calls.length;
    expect(await code(call("cb.review", { taskId: "../x", action: "approve" }))).toBe("invalid_params");
    expect(await code(call("cb.review", { taskId: UUID, action: "delete" }))).toBe("invalid_params");
    expect(await code(call("cb.review", { taskId: UUID, action: "approve", reason: "x".repeat(10_000) }))).toBe("invalid_params");
    expect(f.calls.length).toBe(n);
  });

  it("cb.review is refused for a viewer", async () => {
    const { call, login, f } = setup({ role: "viewer" });
    await login();
    const n = f.calls.length;
    expect(await code(call("cb.review", { taskId: UUID, action: "approve" }))).toBe("forbidden");
    expect(f.calls.length).toBe(n);
  });

  it.each(["member", "admin", "owner"])("cb.review is allowed for %s", async (role) => {
    const { call, login } = setup({ role });
    await login();
    await expect(call("cb.review", { taskId: UUID, action: "approve" })).resolves.toBeDefined();
  });

  it("cb.review is refused while preview-as-manager is on, and works again after it is turned off", async () => {
    const { call, login, f } = setup({ role: "member" });
    await login();
    expect((await call("cb.setPreview", { on: true })).previewManager).toBe(true);
    const n = f.calls.length;
    expect(await code(call("cb.review", { taskId: UUID, action: "approve" }))).toBe("preview_active");
    expect(f.calls.length).toBe(n);
    expect((await call("cb.setPreview", { on: false })).previewManager).toBe(false);
    await expect(call("cb.review", { taskId: UUID, action: "approve" })).resolves.toBeDefined();
  });

  it("cb.setPreview({on:false}) is refused for a viewer, and validates input", async () => {
    const { call, login } = setup({ role: "viewer" });
    await login();
    await call("cb.setPreview", { on: true });
    expect(await code(call("cb.setPreview", { on: false }))).toBe("forbidden");
    expect((await call("cb.session")).previewManager).toBe(true);
    expect(await code(call("cb.setPreview", { on: "no" }))).toBe("invalid_params");
  });

  it("a viewer cannot clear preview even if it was persisted", async () => {
    const { call, login, orca } = setup({ role: "viewer" });
    orca.storage.set("previewManager", true);
    await login();
    expect((await call("cb.session")).previewManager).toBe(true);
  });

  it("logout stops realtime and returns a signed-out session", async () => {
    const { call, login, realtime } = setup();
    await login();
    const s = await call("cb.logout");
    expect(s.signedIn).toBe(false);
    expect(realtime.stop).toHaveBeenCalled();
    expect(await code(call("cb.queue"))).toBe("not_signed_in");
  });

  it("cb.review while signed out is not_signed_in with no network call", async () => {
    const { call, f } = setup({ role: "member" });
    expect(await code(call("cb.review", { taskId: UUID, action: "approve" }))).toBe("not_signed_in");
    expect(f.calls).toHaveLength(0);
  });

  it("the role follows the workspace: after switching to a viewer workspace, review is refused", async () => {
    const { call, login, f } = setup({
      workspaces: [
        { id: WS_ID, name: "A", role: "member" },
        { id: WS2, name: "B", role: "viewer" },
      ],
    });
    await login();
    await call("cb.setWorkspace", { workspaceId: WS_ID });
    await expect(call("cb.review", { taskId: UUID, action: "approve" })).resolves.toBeDefined();
    await call("cb.setWorkspace", { workspaceId: WS2 });
    const n = f.calls.length;
    expect(await code(call("cb.review", { taskId: UUID, action: "approve" }))).toBe("forbidden");
    expect(f.calls.length).toBe(n);
  });

  const coldSeed = (o: ReturnType<typeof makeOrca>) => {
    o.secrets.set("refresh_token", JSON.stringify({ origin: "http://127.0.0.1:8010", token: "ref0" }));
    o.settings.server = "http://127.0.0.1:8010";
  };

  it("cold worker with persisted previewManager=true and role member: cb.review is preview_active", async () => {
    const { call, f } = setup({
      role: "member",
      seed: (o) => {
        coldSeed(o);
        o.storage.set("previewManager", true);
      },
    });
    expect(await code(call("cb.review", { taskId: UUID, action: "approve" }))).toBe("preview_active");
    expect(f.calls.some((c) => c.url.endsWith("/review"))).toBe(false);
  });

  it("cold worker where reading previewManager fails closes the gate (read-only)", async () => {
    const { call, f, orca } = setup({ role: "member", seed: coldSeed });
    orca.fail.add("storage.get");
    expect(await code(call("cb.review", { taskId: UUID, action: "approve" }))).toBe("preview_active");
    expect(f.calls.some((c) => c.url.endsWith("/review"))).toBe(false);
  });

  it("cold worker with no stored preview value allows a member to review", async () => {
    const { call } = setup({ role: "member", seed: coldSeed });
    await expect(call("cb.review", { taskId: UUID, action: "approve" })).resolves.toBeDefined();
  });

  it("fails closed when the server setting cannot be saved after login", async () => {
    const { call, orca, realtime } = setup();
    orca.fail.add("settings.set");
    expect(await code(call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://127.0.0.1:8010" }))).toBe("settings_failed");
    expect(orca.secrets.size).toBe(0);
    expect((await call("cb.session")).signedIn).toBe(false);
    expect(realtime.start).not.toHaveBeenCalled();
  });

  it("a failed login on the same origin keeps the existing session and realtime", async () => {
    const { call, login, realtime } = setup();
    await login();
    realtime.stop.mockClear();
    expect(await code(call("cb.login", { email: "a@b.c", password: "bad", serverUrl: "http://127.0.0.1:8010" }))).toBe("unauthenticated");
    expect(realtime.stop).not.toHaveBeenCalled();
    expect((await call("cb.session")).signedIn).toBe(true);
  });

  it("a failed login to a new origin keeps the previous session", async () => {
    const { call, login, upstream, realtime } = setup();
    await login();
    realtime.stop.mockClear();
    expect(await code(call("cb.login", { email: "a@b.c", password: "pw", serverUrl: "http://localhost:9000" }))).toBe("unauthenticated");
    expect(upstream.serverUrl()!.origin).toBe("http://127.0.0.1:8010");
    expect(realtime.stop).not.toHaveBeenCalled();
    expect((await call("cb.session")).signedIn).toBe(true);
  });

  it("init is retried after a failure", async () => {
    const { call, upstream } = setup();
    vi.spyOn(upstream, "init").mockRejectedValueOnce(new Error("boom"));
    expect(await code(call("cb.ping"))).toBe("internal");
    await expect(call("cb.ping")).resolves.toMatchObject({ ok: true });
  });

  it("drops workspaces whose id is not a UUID before using them in a query", async () => {
    const { call, login, reqs } = setup({
      workspaces: [
        { id: "x&status=completed", name: "evil", role: "member" },
        { id: WS_ID, name: "ok", role: "member" },
      ],
    });
    const s = await login();
    expect(s.workspaces).toEqual([{ id: WS_ID, name: "ok", role: "member" }]);
    expect(s.workspaceId).toBe(WS_ID);
    await call("cb.queue");
    expect(reqs().every((r) => !r.includes("evil") && !r.includes("x&status"))).toBe(true);
  });

  it("supports host runner & orchestrator project RPCs with write gating", async () => {
    const { call, login, reqs } = setup();
    await login();
    await call("cb.hosts");
    await call("cb.registerHost", { name: "laptop-1" });
    await call("cb.revokeHost", { hostId: UUID });
    await call("cb.createProject", { name: "Orch App", orchestratorAgentId: UUID });
    await call("cb.provisionProjectAgents", {
      projectId: UUID,
      orchestratorAgentId: UUID2,
      specs: [{ executor: "codex", count: 1, role: "backend" }],
    });
    expect(reqs()).toContain(`GET /api/v1/hosts?workspace_id=${WS_ID}`);
    expect(reqs()).toContain("POST /api/v1/hosts/register");
    expect(reqs()).toContain(`DELETE /api/v1/hosts/${UUID}`);
    expect(reqs()).toContain("POST /api/v1/projects");
    expect(reqs()).toContain(`POST /api/v1/projects/${UUID}/provision-agents`);
    expect(await code(call("cb.provisionProjectAgents", {
      projectId: UUID,
      orchestratorAgentId: UUID2,
      specs: [{ executor: "nope", count: 1, role: "backend" }],
    }))).toBe("invalid_params");

    const viewer = setup({ role: "viewer" });
    await viewer.login();
    await viewer.call("cb.hosts");
    expect(await code(viewer.call("cb.registerHost", { name: "laptop-1" }))).toBe("forbidden");
    expect(await code(viewer.call("cb.revokeHost", { hostId: UUID }))).toBe("forbidden");
    expect(await code(viewer.call("cb.createProject", { name: "x" }))).toBe("forbidden");
    expect(await code(viewer.call("cb.provisionProjectAgents", { projectId: UUID, orchestratorAgentId: UUID2, specs: [] }))).toBe("forbidden");
  });

  it("supports cb.registerAgent for writable roles and rejects blank or viewer requests", async () => {
    const member = setup({ role: "member" });
    await member.login();
    await member.call("cb.registerAgent", {
      name: "ann-claude",
      role: "developer",
      description: "Works on frontend tasks",
      commanderId: UUID,
    });
    expect(member.reqs()).toContain("POST /api/v1/agents/register");
    expect(await code(member.call("cb.registerAgent", { name: "   ", role: "developer" }))).toBe("invalid_params");
    expect(await code(member.call("cb.registerAgent", { name: "ann-claude", role: "   " }))).toBe("invalid_params");

    const viewer = setup({ role: "viewer" });
    await viewer.login();
    expect(await code(viewer.call("cb.registerAgent", { name: "viewer-bot", role: "developer" }))).toBe("forbidden");
  });

  it("supports cb.updateProfile for any role except Preview as Manager", async () => {
    const { call, login, reqs } = setup({ role: "viewer" });
    await login();
    const updated = (await call("cb.updateProfile", { avatar: "hero:crimson-visor" })) as { me?: { avatar?: string | null } };
    expect(reqs()).toContain("PATCH /api/v1/auth/profile");
    expect(updated.me?.avatar).toBe("hero:crimson-visor");

    expect(await code(call("cb.updateProfile", { avatar: "evil:bad" }))).toBe("invalid_params");
    await call("cb.setPreview", { on: true });
    expect(await code(call("cb.updateProfile", { avatar: "hero:star-shield" }))).toBe("preview_active");
  });
});
