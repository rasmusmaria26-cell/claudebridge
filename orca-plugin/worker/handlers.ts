import { LOCAL_SERVER, loadHostedSetting, loadServerSetting, safeDashboardOrigin, saveHostedSetting, saveServerSetting, validateServerUrl } from "./config";
import type { Realtime } from "./realtime";
import { cleanOrNull, cleanText } from "./text";
import type { Role, Session, WorkerHost, WorkspaceRef } from "./types";
import { UpstreamError, type Upstream } from "./upstream";
import {
  HandlerError,
  invalid,
  isUuid,
  parseChannelIdInput,
  parseChannelMessagesInput,
  parseCreateChannelInput,
  parseCreateReminderInput,
  parseIdInput,
  parseOpenFileInput,
  parseRemindersInput,
  parseScheduleMessageInput,
  parseSetTypingInput,
  parseSetViewingInput,
  parseCreateTaskInput,
  parseMarkChannelReadInput,
  parseOpenDmInput,
  parseReviewInput,
  parseReactInput,
  parseEditMessageInput,
  parseMessageRefInput,
  parsePinMessageInput,
  parseSendChannelMessageInput,
  parseCreateProjectInput,
  parseActivityInput,
  parseCreateInviteInput,
  parseChangePasswordInput,
  parseCreateMemoryInput,
  parseDecideDecisionInput,
  parseAuthConfigInput,
  parseJoinInviteInput,
  parseSignupInput,
  parseMemorySearchInput,
  parsePreviewInviteInput,
  parseProjectIdInput,
  parseProvisionAgentsInput,
  parseRegisterAgentInput,
  parseUpdateProfileInput,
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
  /** Message notifier hooks: a workspace was chosen (or null after sign-out), and the panel is showing a channel. */
  messages?: { reset(workspaceId: string | null): void; markViewing(channelId: string): void };
}

const ROLES: readonly string[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly string[] = ["owner", "admin", "member"];

const NAME_MAX = 120;
const PROJECTS_TTL_MS = 60_000;
const DIRECTORY_TTL_MS = 60_000;
const EMPTY_DIRECTORY = { users: [], agents: [] };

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
  const messages = deps.messages;

  let initPromise: Promise<void> | null = null;
  let workspaces: WorkspaceRef[] | null = null; // null until /auth/me has been read in this worker run
  let workspaceId: string | null = null;
  let previewManager = false;
  let hostedServer: string | null = null;
  let streamingFor: string | null = null;
  let projectNames: { ws: string; at: number; map: Map<string, string> } | null = null;
  let me: { id: string; displayName: string } | null = null;
  let dashboardUrl: string | null = null;
  let directory: { ws: string; at: number; data: unknown } | null = null;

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
    return { signedIn: false, me: null, role: null, workspaces: [], workspaceId: null, previewManager, keyring: upstream.keyring(), dashboardUrl: null, servers: serverChoices() };
  }

  function serverChoices(): Session["servers"] {
    return { local: LOCAL_SERVER, hosted: hostedServer, current: upstream.serverUrl()?.origin ?? null };
  }

  function resetState(): void {
    workspaces = null;
    workspaceId = null;
    streamingFor = null;
    projectNames = null;
    me = null;
    dashboardUrl = null;
    directory = null;
    messages?.reset(null);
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

  /** Teammates and bots for pickers. Cached for a minute; a failure is not cached and, unless `strict`, becomes an empty list. */
  async function loadDirectory(ws: string, strict: boolean): Promise<unknown> {
    if (directory && directory.ws === ws && Date.now() - directory.at < DIRECTORY_TTL_MS) return directory.data;
    try {
      const data = await upstream.get<unknown>(`/channels/directory?workspace_id=${ws}`);
      directory = { ws, at: Date.now(), data };
      return data;
    } catch (e) {
      if (strict) throw e;
      return EMPTY_DIRECTORY;
    }
  }

  /** Reads /auth/me, picks the workspace and keeps the realtime connection on it. */
  async function loadSession(): Promise<Session> {
    if (!upstream.hasSession()) return signedOutSession();
    let meBody;
    try {
      meBody = await upstream.me();
    } catch (e) {
      if (e instanceof UpstreamError && e.code === "signed_out") {
        realtime.stop();
        resetState();
        return signedOutSession();
      }
      throw e;
    }
    const u = (meBody as any)?.user;
    const avatar = u && typeof u.avatar === "string" ? cleanOrNull(u.avatar, 64) : null;
    me = u && isUuid(u.id) ? { id: u.id.toLowerCase(), displayName: cleanText(u.display_name, NAME_MAX), ...(avatar ? { avatar } : {}) } : null;
    dashboardUrl = safeDashboardOrigin((meBody as any)?.dashboard_url);
    workspaces = Array.isArray(meBody.workspaces) ? meBody.workspaces.filter((w) => w && isUuid(w.id) && typeof w.name === "string" && typeof w.role === "string") : [];
    const stored = await storageGet("workspaceId");
    const keep = workspaceId ?? (typeof stored === "string" ? stored : null);
    if (keep && workspaces.some((w) => w.id === keep)) workspaceId = keep;
    else workspaceId = workspaces.length === 1 ? workspaces[0].id : null;
    syncRealtime();
    return buildSession();
  }

  function buildSession(): Session {
    return { signedIn: true, me, role: currentRole(), workspaces: workspaces ?? [], workspaceId, previewManager, keyring: upstream.keyring(), dashboardUrl, servers: serverChoices() };
  }

  function syncRealtime(): void {
    if (workspaceId && (streamingFor !== workspaceId || realtime.isActive?.() === false)) {
      if (streamingFor !== workspaceId) messages?.reset(workspaceId);
      streamingFor = workspaceId;
      realtime.start(workspaceId);
    } else if (!workspaceId && streamingFor) {
      streamingFor = null;
      messages?.reset(null);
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

  async function assertAdmin(verb: string): Promise<string> {
    const ws = await needWorkspace();
    const role = currentRole();
    if (role !== "owner" && role !== "admin") throw new HandlerError("forbidden", `Only owners and admins can ${verb}`);
    if (previewManager) throw new HandlerError("preview_active", `Turn off Preview as Manager to ${verb}`);
    return ws;
  }

  function resolveOptionalServer(raw?: string): URL | null {
    if (raw === undefined || raw === "") return null;
    try {
      return validateServerUrl(raw);
    } catch (e) {
      if (e instanceof HandlerError) throw e;
      throw invalid("serverUrl must be https://, or http:// for localhost only");
    }
  }

  async function persistServer(url: URL | null): Promise<void> {
    if (!url) return;
    if (!(await saveServerSetting(orca, url))) {
      await upstream.logout(); // fail closed: do not keep a session the next start cannot match to its server
      throw new HandlerError("settings_failed", "Could not save the server setting");
    }
    await saveHostedSetting(orca, url);
    hostedServer = await loadHostedSetting(orca);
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
      const rawUrl = o.serverUrl === undefined || o.serverUrl === null || o.serverUrl === "" ? undefined : requireString("serverUrl", o.serverUrl, 2048);
      const url = resolveOptionalServer(rawUrl);
      if (!url && !upstream.serverUrl()) throw invalid("serverUrl is required");
      // A failed login (wrong password, unreachable server) leaves any existing session and stream alone.
      await upstream.login(email, password, url ?? undefined);
      realtime.stop();
      resetState();
      await persistServer(url);
      return loadSession();
    },

    // Public sign-up rules, so the form can show the right fields. Any failure answers with permissive
    // defaults flagged `unknown`: the server stays the authority and the form still works offline-ish.
    "cb.authConfig": async (input) => {
      const r = parseAuthConfigInput(input);
      await init();
      const url = resolveOptionalServer(r.serverUrl);
      if (!url && !upstream.serverUrl()) throw invalid("serverUrl is required");
      try {
        const c = await upstream.authConfig<{ signup_enabled?: unknown; invite_code_required?: unknown }>(url ?? undefined);
        return { signup_enabled: c?.signup_enabled !== false, invite_code_required: c?.invite_code_required === true, unknown: false };
      } catch {
        return { signup_enabled: true, invite_code_required: false, unknown: true };
      }
    },

    "cb.signup": async (input) => {
      const r = parseSignupInput(input);
      await init();
      const url = resolveOptionalServer(r.serverUrl);
      if (!url && !upstream.serverUrl()) throw invalid("serverUrl is required");
      // A failed sign-up (closed server, taken email, unreachable) leaves any existing session and stream alone.
      await upstream.signup(
        { email: r.email, password: r.password, display_name: r.displayName, ...(r.inviteCode ? { invite_code: r.inviteCode } : {}) },
        url ?? undefined,
      );
      realtime.stop();
      resetState();
      await persistServer(url);
      return loadSession();
    },

    "cb.previewInvite": async (input) => {
      const r = parsePreviewInviteInput(input);
      await init();
      const url = resolveOptionalServer(r.serverUrl);
      if (!url && !upstream.serverUrl()) throw invalid("serverUrl is required");
      return upstream.previewInvite(r.token, url ?? undefined);
    },

    "cb.joinInvite": async (input) => {
      const r = parseJoinInviteInput(input);
      await init();
      let joinedWsId: string | null = null;
      if (r.mode === "accept") {
        await ensureSession();
        const ws = await upstream.post<{ id?: string }>(`/invites/${encodeURIComponent(r.token)}/accept`, {});
        joinedWsId = typeof ws?.id === "string" ? ws.id : null;
      } else {
        const url = resolveOptionalServer(r.serverUrl);
        if (!url && !upstream.serverUrl()) throw invalid("serverUrl is required");
        if (r.mode === "signup") {
          const out = await upstream.signupWithInvite(
            {
              email: r.email!,
              password: r.password!,
              display_name: r.displayName!,
              workspace_invite_token: r.token,
            },
            url ?? undefined,
          );
          joinedWsId = out.workspace_id ?? null;
        } else {
          await upstream.login(r.email!, r.password!, url ?? undefined);
          const ws = await upstream.post<{ id?: string }>(`/invites/${encodeURIComponent(r.token)}/accept`, {});
          joinedWsId = typeof ws?.id === "string" ? ws.id : null;
        }
        realtime.stop();
        resetState();
        await persistServer(url);
      }
      if (joinedWsId) {
        workspaceId = joinedWsId;
        await storageSet("workspaceId", joinedWsId);
      }
      workspaces = null;
      return loadSession();
    },

    "cb.logout": async () => {
      await init();
      realtime.stop();
      await upstream.logout();
      resetState();
      return signedOutSession();
    },

    // Both act on the caller's own account, so any signed-in role may use them (viewers included);
    // Preview as Manager is read-only, so it blocks them like every other write.
    "cb.changePassword": async (input) => {
      const r = parseChangePasswordInput(input);
      await ensureSession();
      if (previewManager) throw new HandlerError("preview_active", "Turn off Preview as Manager to change your password");
      await upstream.changePassword(r.currentPassword, r.newPassword);
      return { ok: true };
    },

    "cb.updateProfile": async (input) => {
      const body = parseUpdateProfileInput(input);
      await ensureSession();
      if (previewManager) throw new HandlerError("preview_active", "Turn off Preview as Manager to update your profile");
      const updated = await upstream.patch<{ avatar?: string | null; display_name?: string }>("/auth/profile", body);
      directory = null;
      if (me) {
        const nextAvatar = updated && typeof updated.avatar === "string" ? cleanOrNull(updated.avatar, 64) : null;
        me = {
          id: me.id,
          displayName: updated && typeof updated.display_name === "string" ? cleanText(updated.display_name, NAME_MAX) : me.displayName,
          ...(nextAvatar ? { avatar: nextAvatar } : {}),
        };
      }
      return buildSession();
    },

    "cb.logoutAll": async (input) => {
      requireObject(input ?? {}, []);
      await ensureSession();
      if (previewManager) throw new HandlerError("preview_active", "Turn off Preview as Manager to sign out all devices");
      await upstream.logoutAll();
      realtime.stop();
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

    "cb.memorySearch": async (input) => {
      const r = parseMemorySearchInput(input);
      const ws = await needWorkspace();
      const qs = new URLSearchParams({ workspace_id: ws, limit: String(r.limit) });
      if (r.q) qs.set("q", r.q);
      if (r.projectId) qs.set("project_id", r.projectId);
      if (r.category) qs.set("category", r.category);
      return upstream.get(`/memory/search?${qs}`);
    },

    "cb.createMemory": async (input) => {
      const body = parseCreateMemoryInput(input);
      await assertWritable("save project memory");
      return upstream.post("/memory", body);
    },

    "cb.projectContext": async (input) => {
      const r = parseProjectIdInput(input);
      await needWorkspace();
      return upstream.get(`/projects/${r.projectId}/context`);
    },

    "cb.projectDecisions": async (input) => {
      const r = parseProjectIdInput(input);
      await needWorkspace();
      return upstream.get(`/projects/${r.projectId}/decisions`);
    },

    "cb.decideDecision": async (input) => {
      const r = parseDecideDecisionInput(input);
      await assertWritable("decide technical decisions");
      return upstream.post(`/decisions/${r.decisionId}/${r.decision}`, {});
    },

    "cb.activity": async (input) => {
      const r = parseActivityInput(input);
      const ws = await needWorkspace();
      const qs = new URLSearchParams({ workspace_id: ws, limit: String(r.limit) });
      if (r.resourceType) qs.set("resource_type", r.resourceType);
      if (r.actionPrefix) qs.set("action_prefix", r.actionPrefix);
      if (r.cursor) qs.set("cursor", r.cursor);
      return upstream.get(`/activity?${qs}`);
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

    "cb.registerAgent": async (input) => {
      const body = parseRegisterAgentInput(input);
      const ws = await assertWritable("register agents");
      return upstream.post("/agents/register", { workspace_id: ws, ...body });
    },

    "cb.revokeHost": async (input) => {
      const o = requireObject(input, ["hostId"]);
      const hostId = requireUuid("hostId", o.hostId);
      await assertWritable("revoke host runners");
      return upstream.del(`/hosts/${hostId}`);
    },

    "cb.invites": async () => {
      const ws = await assertAdmin("view invite links");
      return upstream.get(`/workspaces/${ws}/invites`);
    },

    "cb.createInvite": async (input) => {
      const body = parseCreateInviteInput(input);
      const ws = await assertAdmin("create invite links");
      return upstream.post(`/workspaces/${ws}/invites`, body);
    },

    "cb.revokeInvite": async (input) => {
      const r = parseIdInput(input);
      const ws = await assertAdmin("revoke invite links");
      return upstream.delete(`/workspaces/${ws}/invites/${r.id}`);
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

    "cb.channels": async () => {
      const ws = await needWorkspace();
      return upstream.get(`/channels?workspace_id=${ws}`);
    },

    "cb.directory": async () => {
      const ws = await needWorkspace();
      return loadDirectory(ws, true);
    },

    "cb.channelMessages": async (input) => {
      const r = parseChannelMessagesInput(input);
      const ws = await needWorkspace();
      const qs = new URLSearchParams({ workspace_id: ws, limit: "50" });
      if (r.cursor) qs.set("cursor", r.cursor);
      const [page, dir] = await Promise.all([upstream.get<any>(`/channels/${r.channelId}/messages?${qs}`), loadDirectory(ws, false)]);
      const items = page && typeof page === "object" && Array.isArray(page.items) ? page.items : [];
      const next = page && typeof page === "object" && typeof page.next_cursor === "string" ? page.next_cursor : null;
      const readers = page && typeof page === "object" && Array.isArray(page.readers) ? page.readers.slice(0, 100) : [];
      return { items, next_cursor: next, readers, directory: dir };
    },

    "cb.createChannel": async (input) => {
      const body = parseCreateChannelInput(input);
      const ws = await assertWritable("create channels");
      return upstream.post("/channels", { ...body, workspace_id: ws });
    },

    "cb.openDm": async (input) => {
      const body = parseOpenDmInput(input);
      const ws = await assertWritable("start direct messages");
      return upstream.post("/channels/dm", { ...body, workspace_id: ws });
    },

    "cb.sendChannelMessage": async (input) => {
      const r = parseSendChannelMessageInput(input);
      await assertWritable("send messages");
      messages?.markViewing(r.channelId); // you are in the conversation: your own message is not an alert
      return upstream.post(`/channels/${r.channelId}/messages`, {
        text: r.text,
        ...(r.snippet ? { snippet: r.snippet } : {}),
        idempotency_key: r.idempotency_key,
        ...(r.in_reply_to_id ? { in_reply_to_id: r.in_reply_to_id } : {}),
      });
    },

    "cb.reactToMessage": async (input) => {
      const r = parseReactInput(input);
      await assertWritable("react to messages");
      return upstream.post(`/channels/${r.channelId}/messages/${r.messageId}/react`, { emoji: r.emoji, on: r.on });
    },

    // The server only lets the author edit/delete; the worker enforces the writer role and preview here.
    "cb.editMessage": async (input) => {
      const r = parseEditMessageInput(input);
      await assertWritable("edit messages");
      return upstream.patch(`/channels/${r.channelId}/messages/${r.messageId}`, { text: r.text });
    },

    "cb.deleteMessage": async (input) => {
      const r = parseMessageRefInput(input);
      await assertWritable("delete messages");
      await upstream.delete(`/channels/${r.channelId}/messages/${r.messageId}`);
      return { ok: true };
    },

    "cb.pinMessage": async (input) => {
      const r = parsePinMessageInput(input);
      await assertWritable("pin messages");
      return upstream.post(`/channels/${r.channelId}/messages/${r.messageId}/pin`, { on: r.on });
    },

    "cb.pinnedMessages": async (input) => {
      const r = parseChannelIdInput(input);
      await needWorkspace();
      const pins = await upstream.get<any>(`/channels/${r.channelId}/pins`);
      return Array.isArray(pins) ? pins.slice(0, 50) : [];
    },

    // Best effort: a lost typing signal is harmless, so ClaudeBridge errors are swallowed.
    "cb.setTyping": async (input) => {
      const r = parseSetTypingInput(input);
      await assertWritable("send messages");
      try {
        await upstream.post(`/channels/${r.channelId}/typing`, { state: r.state });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },

    // Read-level and best effort: viewers and manager preview send it too; errors are swallowed.
    "cb.setViewing": async (input) => {
      const r = parseSetViewingInput(input);
      await needWorkspace();
      try {
        await upstream.post(`/channels/${r.channelId}/viewing`, { state: r.state });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },

    // Reminders are personal, so a viewer may set them; manager preview is read-only, so it may not.
    "cb.createReminder": async (input) => {
      const body = parseCreateReminderInput(input);
      const ws = await needWorkspace();
      if (previewManager) throw new HandlerError("preview_active", "Turn off Preview as Manager to set reminders");
      return upstream.post("/reminders", { ...body, workspace_id: ws });
    },

    "cb.reminders": async (input) => {
      const r = parseRemindersInput(input);
      const ws = await needWorkspace();
      return upstream.get(`/reminders?workspace_id=${ws}&status=${r.status}`);
    },

    "cb.dismissReminder": async (input) => {
      const r = parseIdInput(input);
      await needWorkspace();
      if (previewManager) throw new HandlerError("preview_active", "Turn off Preview as Manager to dismiss reminders");
      return upstream.post(`/reminders/${r.id}/dismiss`, {});
    },

    "cb.scheduleMessage": async (input) => {
      const r = parseScheduleMessageInput(input);
      await assertWritable("schedule messages");
      return upstream.post(`/channels/${r.channelId}/schedule`, r.body);
    },

    "cb.scheduledMessages": async (input) => {
      const r = parseChannelIdInput(input);
      const ws = await needWorkspace();
      return upstream.get(`/channels/${r.channelId}/scheduled?workspace_id=${ws}`);
    },

    "cb.cancelScheduledMessage": async (input) => {
      const r = parseIdInput(input);
      await assertWritable("cancel scheduled messages");
      return upstream.delete(`/scheduled-messages/${r.id}`);
    },

    // Local only: opens a file of the focused (or only) ORCA workspace; never touches ClaudeBridge.
    "cb.openFile": async (input) => {
      const r = parseOpenFileInput(input);
      if (typeof orca.host.has === "function" && !orca.host.has("editor.open")) return { opened: false, reason: "unavailable" };
      try {
        let id: string | null = null;
        const ctx = await orca.host.call("workspace.readContext", {});
        if (ctx && typeof ctx.workspaceId === "string" && ctx.workspaceId) id = ctx.workspaceId;
        if (!id) {
          const list = await orca.host.call("workspace.list", {});
          const rows = Array.isArray(list?.workspaces) ? list.workspaces : [];
          if (rows.length === 1 && typeof rows[0]?.id === "string") id = rows[0].id;
        }
        if (!id) return { opened: false, reason: "no_workspace" };
        await orca.host.call("editor.open", { workspaceId: id, path: r.path });
        return { opened: true };
      } catch {
        return { opened: false, reason: "unavailable" };
      }
    },

    // Moves only the caller's own read cursor, so it is allowed for viewers and in manager preview.
    "cb.markChannelRead": async (input) => {
      const r = parseMarkChannelReadInput(input);
      await needWorkspace();
      messages?.markViewing(r.channelId);
      return upstream.post(`/channels/${r.channelId}/read`, {});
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

  return { handlers: wrapped, init, notifyState: () => ({ role: currentRole(), previewManager, workspaceId, userId: me?.id ?? null }) };
}
