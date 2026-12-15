import { LOCAL_SERVER, loadHostedSetting, loadServerSetting, saveHostedSetting, saveServerSetting, validateServerUrl } from "./config";
import type { Realtime } from "./realtime";
import { cleanOrNull, cleanText } from "./text";
import type { Role, Session, WorkerHost, WorkspaceRef } from "./types";
import { UpstreamError, type Upstream } from "./upstream";
import {
  HandlerError,
  invalid,
  isUuid,
  parseCreateProjectInput,
  parseCreateTaskInput,
  parseProvisionAgentsInput,
  parseReviewInput,
  requireBool,
  requireObject,
  requireString,
  requireUuid,
} from "./validate";

type Handler = (input: unknown, ctx: { panel?: string; signal?: AbortSignal }) => Promise<unknown>;

interface Deps {
  orca: WorkerHost;
  upstream: Upstream;
  realtime: Pick<Realtime, "start" | "stop"> & Partial<Pick<Realtime, "isActive">>;
}

const ROLES: readonly string[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly string[] = ["owner", "admin", "member"];

const NAME_MAX = 120;
const PROJECTS_TTL_MS = 60_000;

/** A repo name from a workspace label that may be a name, a path or a git remote; never userinfo or full paths. */
function repoName(raw: unknown): string | null {
  const s = cleanText(raw, 2000);
  if (!s) return null;
  const segs = (p: string) => p.split(/[\\/]/).filter(Boolean);
  const last = (p: string, n: number) => segs(p).slice(-n);
  let tail: string[] | null = null;
  if (/^file:/i.test(s)) {
    tail = last(s.replace(/^file:/i, ""), 1);
  } else if (s.includes("://")) {
    try {
      tail = last(new URL(s).pathname, 2);
    } catch {
      return null;
    }
  } else {
    const scp = /^[^\s/\\@]+@[^:\s/\\]+:(.+)$/.exec(s);
    if (scp) tail = last(scp[1], /^[A-Za-z]:|\\/.test(scp[1]) ? 1 : 2);
    else if (/[\\/]/.test(s)) tail = last(s, 1);
  }
  const name = (tail ? tail.join("/") : s).replace(/\.git$/i, "");
  return cleanOrNull(name, NAME_MAX);
}

export function createHandlers(deps: Deps) {
  const { orca, upstream, realtime } = deps;

  let initPromise: Promise<void> | null = null;
  let workspaces: WorkspaceRef[] | null = null; // null until /auth/me has been read in this worker run
  let workspaceId: string | null = null;
  let previewManager = false;
  let hostedServer: string | null = null;
  let streamingFor: string | null = null;
  let projectNames: { ws: string; at: number; map: Map<string, string> } | null = null;

  async function storageGet(key: string): Promise<unknown> {
    try {
      return (await orca.host.call("storage.get", { key }))?.value ?? null;
    } catch {
      return null;
    }
  }

  async function storageSet(key: string, value: unknown): Promise<void> {
    try {
      await orca.host.call("storage.set", { key, value });
    } catch {
      orca.log(`could not persist ${key}`);
    }
  }

  function init(): Promise<void> {
    initPromise ??= (async () => {
      try {
        upstream.setServer(validateServerUrl(await loadServerSetting(orca)));
      } catch {
        // An invalid saved setting means "not configured": sign-in supplies one.
      }
      await upstream.init();
      hostedServer = await loadHostedSetting(orca);
      try {
        const v = (await orca.host.call("storage.get", { key: "previewManager" }))?.value;
        previewManager = v === true || (v !== null && v !== undefined && v !== false); // anything odd means read-only
      } catch {
        previewManager = true; // cannot tell: fail closed
      }
    })().catch((e) => {
      initPromise = null; // let the next request try again
      throw e;
    });
    return initPromise;
  }

  function currentRole(): Role | null {
    const w = workspaces?.find((x) => x.id === workspaceId);
    return w && ROLES.includes(w.role) ? (w.role as Role) : null;
  }

  function signedOutSession(): Session {
    return { signedIn: false, role: null, workspaces: [], workspaceId: null, previewManager, keyring: upstream.keyring(), servers: serverChoices() };
  }

  function serverChoices(): Session["servers"] {
    return { local: LOCAL_SERVER, hosted: hostedServer, current: upstream.serverUrl()?.origin ?? null };
  }

  function resetState(): void {
    workspaces = null;
    workspaceId = null;
    streamingFor = null;
    projectNames = null;
  }

  async function projectNameMap(ws: string): Promise<Map<string, string>> {
    if (projectNames && projectNames.ws === ws && Date.now() - projectNames.at < PROJECTS_TTL_MS) return projectNames.map;
    const map = new Map<string, string>();
    try {
      const rows = await upstream.get<unknown>(`/projects?workspace_id=${ws}`);
      if (Array.isArray(rows)) {
        for (const r of rows) {
          const name = cleanOrNull((r as any)?.name, NAME_MAX);
          if (r && isUuid((r as any).id) && name) map.set((r as any).id.toLowerCase(), name);
        }
      }
    } catch {
      return map; // names are a nicety: do not cache a failure and do not fail the queue
    }
    projectNames = { ws, at: Date.now(), map };
    return map;
  }

  /** Reads /auth/me, picks the workspace and keeps the realtime connection on it. */
  async function loadSession(): Promise<Session> {
    if (!upstream.hasSession()) return signedOutSession();
    let me;
    try {
      me = await upstream.me();
    } catch (e) {
      if (e instanceof UpstreamError && e.code === "signed_out") {
        realtime.stop();
        resetState();
        return signedOutSession();
      }
      throw e;
    }
    workspaces = Array.isArray(me.workspaces) ? me.workspaces.filter((w) => w && isUuid(w.id) && typeof w.name === "string" && typeof w.role === "string") : [];
    const stored = await storageGet("workspaceId");
    const keep = workspaceId ?? (typeof stored === "string" ? stored : null);
    if (keep && workspaces.some((w) => w.id === keep)) workspaceId = keep;
    else workspaceId = workspaces.length === 1 ? workspaces[0].id : null;
    syncRealtime();
    return buildSession();
  }

  function buildSession(): Session {
    return { signedIn: true, role: currentRole(), workspaces: workspaces ?? [], workspaceId, previewManager, keyring: upstream.keyring(), servers: serverChoices() };
  }

  function syncRealtime(): void {
    if (workspaceId && (streamingFor !== workspaceId || realtime.isActive?.() === false)) {
      streamingFor = workspaceId;
      realtime.start(workspaceId);
    } else if (!workspaceId && streamingFor) {
      streamingFor = null;
      realtime.stop();
    }
  }

  /** Signed in with the memberships loaded (loads them once after a worker restart). */
  async function ensureSession(): Promise<void> {
    await init();
    if (!upstream.hasSession()) throw new HandlerError("not_signed_in", "Sign in first");
    if (workspaces === null) {
      const s = await loadSession();
      if (!s.signedIn) throw new HandlerError("not_signed_in", "Sign in first");
    }
  }

  async function needWorkspace(): Promise<string> {
    await ensureSession();
    if (!workspaceId) throw new HandlerError("no_workspace", "Choose a workspace first");
    return workspaceId;
  }

  async function assertWritable(verb: string): Promise<string> {
    const ws = await needWorkspace();
    const role = currentRole();
    if (!role || !WRITE_ROLES.includes(role)) throw new HandlerError("forbidden", `Your role cannot ${verb}`);
    if (previewManager) throw new HandlerError("preview_active", `Turn off Preview as Manager to ${verb}`);
    return ws;
  }

  const handlers: Record<string, Handler> = {
    "cb.ping": async () => {
      await init();
      return { ok: true, signedIn: upstream.hasSession() };
    },

    "cb.session": async () => {
      await init();
      return loadSession();
    },

    "cb.login": async (input) => {
      const o = requireObject(input, ["email", "password", "serverUrl"]);
      const email = requireString("email", o.email, 320);
      const password = requireString("password", o.password, 1024);
      await init();
      let url: URL | null = null;
      if (o.serverUrl !== undefined && o.serverUrl !== "") {
        try {
          url = validateServerUrl(requireString("serverUrl", o.serverUrl, 2048));
        } catch (e) {
          if (e instanceof HandlerError) throw e;
          throw invalid("serverUrl must be https://, or http:// for localhost only");
        }
      }
      if (!url && !upstream.serverUrl()) throw invalid("serverUrl is required");
      // A failed login (wrong password, unreachable server) leaves any existing session and stream alone.
      await upstream.login(email, password, url ?? undefined);
      realtime.stop();
      resetState();
      if (url && !(await saveServerSetting(orca, url))) {
        await upstream.logout(); // fail closed: do not keep a session the next start cannot match to its server
        throw new HandlerError("settings_failed", "Could not save the server setting");
      }
      if (url) {
        await saveHostedSetting(orca, url);
        hostedServer = await loadHostedSetting(orca);
      }
      return loadSession();
    },

    "cb.logout": async () => {
      await init();
      realtime.stop();
      await upstream.logout();
      resetState();
      return signedOutSession();
    },

    "cb.setWorkspace": async (input) => {
      const o = requireObject(input, ["workspaceId"]);
      const id = requireUuid("workspaceId", o.workspaceId);
      await ensureSession();
      const match = workspaces?.find((w) => w.id.toLowerCase() === id);
      if (!match) throw invalid("workspaceId is not one of your workspaces");
      workspaceId = match.id;
      await storageSet("workspaceId", match.id);
      syncRealtime();
      return buildSession();
    },

    "cb.queue": async () => {
      const ws = await needWorkspace();
      const [page, names] = await Promise.all([upstream.get<any>(`/tasks?workspace_id=${ws}&status=submitted&status=reviewing&limit=50`), projectNameMap(ws)]);
      if (!page || typeof page !== "object" || !Array.isArray(page.items)) return page;
      const items = page.items.map((t: any) => ({
        ...t,
        project_name: t && typeof t.project_id === "string" ? (names.get(t.project_id.toLowerCase()) ?? null) : null,
      }));
      return { ...page, items };
    },

    "cb.context": async (input) => {
      requireObject(input, []);
      const none = { repo: null, branch: null };
      if (typeof orca.host.has !== "function" || !orca.host.has("workspace.readContext")) return none;
      try {
        const c = await orca.host.call("workspace.readContext", {});
        if (!c || typeof c !== "object") return none;
        return { repo: repoName(c.displayName), branch: cleanOrNull(c.branch, NAME_MAX) };
      } catch {
        return none;
      }
    },

    "cb.agents": async () => {
      const ws = await needWorkspace();
      return upstream.get(`/agents?workspace_id=${ws}`);
    },

    "cb.pulse": async () => {
      const ws = await needWorkspace();
      return upstream.get(`/overview?workspace_id=${ws}`);
    },

    "cb.decisions": async () => {
      const ws = await needWorkspace();
      return upstream.get(`/memory/search?workspace_id=${ws}&category=technical_decision&limit=10`);
    },

    "cb.messages": async (input) => {
      const o = requireObject(input, ["agentId"]);
      const ws = await needWorkspace();
      const agentId = o.agentId !== undefined && o.agentId !== null && o.agentId !== "" ? requireUuid("agentId", o.agentId) : null;
      const qs = new URLSearchParams({ workspace_id: ws, limit: "30" });
      if (agentId) qs.set("agent_id", agentId);
      return upstream.get(`/messages?${qs}`);
    },

    "cb.tasks": async (input) => {
      const o = requireObject(input, ["projectId"]);
      const ws = await needWorkspace();
      const projectId = o.projectId !== undefined && o.projectId !== null && o.projectId !== "" ? requireUuid("projectId", o.projectId) : null;
      const qs = new URLSearchParams({ workspace_id: ws, limit: "100" });
      if (projectId) qs.set("project_id", projectId);
      const [page, names] = await Promise.all([upstream.get<any>(`/tasks?${qs}`), projectNameMap(ws)]);
      if (!page || typeof page !== "object" || !Array.isArray(page.items)) return page;
      const items = page.items.map((t: any) => ({
        ...t,
        project_name: t && typeof t.project_id === "string" ? (names.get(t.project_id.toLowerCase()) ?? null) : null,
      }));
      return { ...page, items };
    },

    "cb.task": async (input) => {
      const o = requireObject(input, ["taskId"]);
      const taskId = requireUuid("taskId", o.taskId);
      await needWorkspace();
      return upstream.get(`/tasks/${taskId}`);
    },

    "cb.projects": async () => {
      const ws = await needWorkspace();
      return upstream.get(`/projects?workspace_id=${ws}`);
    },

    "cb.hosts": async () => {
      const ws = await needWorkspace();
      return upstream.get(`/hosts?workspace_id=${ws}`);
    },

    "cb.registerHost": async (input) => {
      const o = requireObject(input, ["name"]);
      const name = requireString("name", o.name, 120, 1).trim();
      if (!name) throw invalid("name cannot be blank");
      const ws = await assertWritable("register host runners");
      return upstream.post("/hosts/register", { workspace_id: ws, name });
    },

    "cb.revokeHost": async (input) => {
      const o = requireObject(input, ["hostId"]);
      const hostId = requireUuid("hostId", o.hostId);
      await assertWritable("revoke host runners");
      return upstream.del(`/hosts/${hostId}`);
    },

    "cb.createProject": async (input) => {
      const parsed = parseCreateProjectInput(input);
      const ws = await assertWritable("create projects");
      projectNames = null;
      return upstream.post("/projects", { workspace_id: ws, ...parsed });
    },

    "cb.provisionProjectAgents": async (input) => {
      const parsed = parseProvisionAgentsInput(input);
      await assertWritable("provision sub-agents");
      return upstream.post(`/projects/${parsed.projectId}/provision-agents`, {
        orchestrator_agent_id: parsed.orchestrator_agent_id,
        specs: parsed.specs,
      });
    },

    "cb.approvals": async () => {
      const ws = await needWorkspace();
      return upstream.get(`/approvals?workspace_id=${ws}&status=pending&limit=50`);
    },

    "cb.createTask": async (input) => {
      const body = parseCreateTaskInput(input);
      await assertWritable("create tasks");
      return upstream.post("/tasks", body);
    },

    "cb.retryTask": async (input) => {
      const o = requireObject(input, ["taskId"]);
      const taskId = requireUuid("taskId", o.taskId);
      await assertWritable("retry tasks");
      return upstream.post(`/tasks/${taskId}/retry`, {});
    },

    "cb.decideApproval": async (input) => {
      const o = requireObject(input, ["approvalId", "decision"]);
      const approvalId = requireUuid("approvalId", o.approvalId);
      if (o.decision !== "approve" && o.decision !== "reject") throw invalid("decision must be approve or reject");
      await assertWritable("decide approvals");
      return upstream.post(`/approvals/${approvalId}/${o.decision}`, {});
    },

    "cb.review": async (input) => {
      const r = parseReviewInput(input);
      await assertWritable("review tasks");
      return upstream.post(`/tasks/${r.taskId}/review`, { action: r.action, reason: r.reason, override: r.override });
    },

    "cb.setPreview": async (input) => {
      const o = requireObject(input, ["on"]);
      const on = requireBool("on", o.on);
      await ensureSession();
      if (!on && currentRole() === "viewer") throw new HandlerError("forbidden", "A viewer always sees the manager view");
      previewManager = on;
      await storageSet("previewManager", on);
      return buildSession();
    },
  };

  const wrapped: Record<string, Handler> = {};
  for (const [name, fn] of Object.entries(handlers)) {
    wrapped[name] = async (input, ctx) => {
      try {
        return await fn(input, ctx);
      } catch (e) {
        if (e instanceof HandlerError || e instanceof UpstreamError) throw e;
        const code = (e as { code?: unknown })?.code;
        if (code === "invalid_server_url") throw invalid("serverUrl must be https://, or http:// for localhost only");
        orca.log(`${name} failed: ${e instanceof Error ? e.message : "unknown error"}`);
        throw new HandlerError("internal", "Unexpected error in the ClaudeBridge worker");
      }
    };
  }

  return { handlers: wrapped, init, notifyState: () => ({ role: currentRole(), previewManager, workspaceId }) };
}
