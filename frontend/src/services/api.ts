import type {
  ActivityItem,
  Agent,
  AuthConfig,
  Member,
  AgentRegistration,
  Approval,
  Decision,
  Host,
  HostPairApproval,
  HostPairApproveRequest,
  HostPairLookup,
  HostRegistration,
  Me,
  MemoryCategory,
  MemoryEntry,
  Message,
  Overview,
  Page,
  Project,
  ProjectContext,
  ProjectMember,
  ProvisionAgentsResponse,
  SubagentSpec,
  Task,
  TaskDetail,
  TaskResult,
  TokenResponse,
  User,
  Workflow,
  WorkflowDetail,
  Workspace,
  WorkspaceInvite,
  WorkspaceInviteCreated,
  WorkspaceInvitePreview,
} from "../types/api";
import { mockRequest } from "../mock/handler";
import { apiBaseUrl, isMock } from "./endpoints";

const BASE = apiBaseUrl;
const REFRESH_KEY = "claudebridge.refresh";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    /** Seconds the server asked us to wait (429 Retry-After), when it said. */
    public retryAfter?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Refresh tokens persist across reloads; access tokens live only in memory. */
export const tokenStore = {
  access: null as string | null,
  get refresh(): string | null {
    try {
      return localStorage.getItem(REFRESH_KEY);
    } catch {
      return null;
    }
  },
  set(pair: Pick<TokenResponse, "access_token" | "refresh_token"> | null) {
    this.access = pair?.access_token ?? null;
    try {
      if (pair) localStorage.setItem(REFRESH_KEY, pair.refresh_token);
      else localStorage.removeItem(REFRESH_KEY);
    } catch {
      /* storage unavailable: the session just won't survive a reload */
    }
  },
};

let refreshing: Promise<boolean> | null = null;
let onAuthLost: (() => void) | null = null;
export function setAuthLostHandler(fn: (() => void) | null) {
  onAuthLost = fn;
}

/** Single-flight refresh so concurrent 401s trigger one rotation. */
export function refreshSession(): Promise<boolean> {
  if (refreshing) return refreshing;
  const refresh = tokenStore.refresh;
  if (!refresh) return Promise.resolve(false);
  refreshing = (async () => {
    try {
      const res = await fetch(`${BASE}/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: refresh }),
      });
      if (!res.ok) return false;
      tokenStore.set((await res.json()) as TokenResponse);
      return true;
    } catch {
      return false;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

type Query = Record<string, string | number | boolean | string[] | undefined | null>;

function qs(query?: Query): string {
  if (!query) return "";
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) v.forEach((x) => p.append(k, x));
    else p.append(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

async function isInvalidCredentials(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { error?: { code?: string } };
    return body?.error?.code === "invalid_credentials";
  } catch {
    return false;
  }
}

async function request<T>(
  method: string,
  path: string,
  opts: { query?: Query; body?: unknown; auth?: boolean; retried?: boolean } = {},
): Promise<T> {
  const { query, body, auth = true, retried = false } = opts;
  if (isMock) return (await mockRequest(method, path, query, body)) as T;
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (auth && tokenStore.access) headers.Authorization = `Bearer ${tokenStore.access}`;
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}${qs(query)}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "network_error", "Cannot reach the ClaudeBridge server");
  }
  // A wrong *current password* is also a 401, but it is not a lost session: do not sign out.
  const wrongPassword = res.status === 401 && (await isInvalidCredentials(res));
  if (res.status === 401 && auth && !retried && !wrongPassword) {
    if (await refreshSession()) return request<T>(method, path, { ...opts, retried: true });
    tokenStore.set(null);
    onAuthLost?.();
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
    const wait = Number(res.headers.get("retry-after"));
    throw new ApiError(
      res.status,
      err?.code ?? `http_${res.status}`,
      err?.message ?? res.statusText,
      Number.isFinite(wait) && wait > 0 ? wait : undefined,
    );
  }
  return data as T;
}

const get = <T>(path: string, query?: Query) => request<T>("GET", path, { query });
const post = <T>(path: string, body?: unknown) => request<T>("POST", path, { body: body ?? {} });

export const api = {
  // auth
  authConfig: () => request<AuthConfig>("GET", "/auth/config", { auth: false }),
  signup: (email: string, password: string, display_name: string, invite_code?: string, workspace_invite_token?: string) =>
    request<unknown>("POST", "/auth/signup", { body: { email, password, display_name, invite_code, workspace_invite_token }, auth: false }),
  login: (email: string, password: string) =>
    request<TokenResponse>("POST", "/auth/login", { body: { email, password }, auth: false }),
  logout: (refresh_token: string) => request<void>("POST", "/auth/logout", { body: { refresh_token }, auth: false }),
  me: () => get<Me>("/auth/me"),
  updateProfile: (b: { avatar?: string | null; display_name?: string }) =>
    request<User>("PATCH", "/auth/profile", { body: b }),
  /** Changes the password, signs every other device out and returns fresh tokens for this one. */
  changePassword: (current_password: string, new_password: string) =>
    request<TokenResponse>("POST", "/auth/change-password", { body: { current_password, new_password } }),
  /** Signs every device (including this one) out; all tokens stop working at once. */
  logoutAll: () => request<void>("POST", "/auth/logout-all", { body: {} }),

  // dashboard data
  overview: (workspace_id: string) => get<Overview>("/overview", { workspace_id }),
  activity: (workspace_id: string, q: { resource_type?: string; action_prefix?: string; cursor?: string; limit?: number } = {}) =>
    get<Page<ActivityItem>>("/activity", { workspace_id, ...q }),
  messages: (workspace_id: string, q: { agent_id?: string; project_id?: string; cursor?: string; limit?: number } = {}) =>
    get<Page<Message>>("/messages", { workspace_id, ...q }),

  // team & invites
  members: (workspace_id: string) => get<Member[]>(`/workspaces/${workspace_id}/members`),
  addMember: (workspace_id: string, email: string, role: string) =>
    post<Member>(`/workspaces/${workspace_id}/members`, { email, role }),
  setMemberRole: (workspace_id: string, user_id: string, role: string) =>
    request<Member>("PATCH", `/workspaces/${workspace_id}/members/${user_id}`, { body: { role } }),
  removeMember: (workspace_id: string, user_id: string) =>
    request<void>("DELETE", `/workspaces/${workspace_id}/members/${user_id}`),
  workspaceInvites: (workspace_id: string) => get<WorkspaceInvite[]>(`/workspaces/${workspace_id}/invites`),
  createWorkspaceInvite: (
    workspace_id: string,
    b: { role: string; expires_in_hours?: number; max_uses?: number | null; label?: string; allowed_domain?: string },
  ) => post<WorkspaceInviteCreated>(`/workspaces/${workspace_id}/invites`, b),
  revokeWorkspaceInvite: (workspace_id: string, invite_id: string) =>
    request<void>("DELETE", `/workspaces/${workspace_id}/invites/${invite_id}`),
  previewInvite: (token: string) => request<WorkspaceInvitePreview>("GET", `/invites/${encodeURIComponent(token)}`, { auth: false }),
  acceptInvite: (token: string) => post<Workspace>(`/invites/${encodeURIComponent(token)}/accept`, {}),

  // agents & hosts
  agents: (workspace_id: string) => get<Agent[]>("/agents", { workspace_id }),
  registerAgent: (b: { workspace_id: string; name: string; role: string; description?: string; capabilities?: Record<string, unknown>; commander_id?: string }) =>
    post<AgentRegistration>("/agents/register", b),
  setCommander: (id: string, commander_id: string | null) => request<Agent>("PUT", `/agents/${id}/commander`, { body: { commander_id } }),
  rotateAgent: (id: string) => post<AgentRegistration>(`/agents/${id}/credentials/rotate`),
  revokeAgent: (id: string) => post<{ revoked: number }>(`/agents/${id}/credentials/revoke`),
  deleteAgent: (id: string) => request<void>("DELETE", `/agents/${id}`),
  hosts: (workspace_id: string) => get<Host[]>("/hosts", { workspace_id }),
  registerHost: (b: { workspace_id: string; name: string }) => post<HostRegistration>("/hosts/register", b),
  hostPairLookup: (code: string) => get<HostPairLookup>("/hosts/pair/lookup", { code }),
  hostPairApprove: (b: HostPairApproveRequest) => post<HostPairApproval>("/hosts/pair/approve", b),
  hostPairDeny: (user_code: string) => post<{ status: "denied" }>("/hosts/pair/deny", { user_code }),
  revokeHost: (id: string) => request<Host>("DELETE", `/hosts/${id}`),

  // projects
  projects: (workspace_id: string) => get<Project[]>("/projects", { workspace_id }),
  createProject: (b: { workspace_id: string; name: string; description?: string; repository_url?: string; orchestrator_agent_id?: string }) =>
    post<Project>("/projects", b),
  provisionProjectAgents: (project_id: string, b: { orchestrator_agent_id: string; specs: SubagentSpec[] }) =>
    post<ProvisionAgentsResponse>(`/projects/${project_id}/provision-agents`, b),
  projectMembers: (id: string) => get<ProjectMember[]>(`/projects/${id}/members`),
  addProjectAgent: (id: string, agent_id: string, permissions: Record<string, unknown> = {}) =>
    request<void>("POST", `/projects/${id}/agents`, { body: { agent_id, permissions } }),
  createMemory: (b: { project_id: string; category: MemoryCategory; title: string; content: string; metadata?: Record<string, unknown> }) =>
    post<MemoryEntry>("/memory", b),
  projectContext: (id: string) => get<ProjectContext>(`/projects/${id}/context`),
  decisions: (id: string) => get<Decision[]>(`/projects/${id}/decisions`),
  approveDecision: (id: string) => post<Decision>(`/decisions/${id}/approve`),
  rejectDecision: (id: string) => post<Decision>(`/decisions/${id}/reject`),

  // tasks
  tasks: (workspace_id: string, q: { project_id?: string; status?: string[]; limit?: number; cursor?: string } = {}) =>
    get<Page<Task>>("/tasks", { workspace_id, limit: 100, ...q }),
  task: (id: string) => get<TaskDetail>(`/tasks/${id}`),
  createTask: (b: {
    project_id: string;
    title: string;
    description?: string;
    assigned_agent_id?: string;
    priority?: string;
    acceptance_criteria?: string[];
    dependencies?: string[];
    parent_task_id?: string;
    timeout_seconds?: number;
    max_turns?: number;
    max_budget_usd?: number;
    max_retries?: number;
  }) => post<Task>("/tasks", b),
  setTaskStatus: (id: string, status: string, reason?: string) =>
    request<Task>("PATCH", `/tasks/${id}/status`, { body: { status, reason } }),
  reviewTask: (id: string, action: "request_review" | "approve" | "reject", reason?: string, override?: boolean) =>
    post<Task>(`/tasks/${id}/review`, { action, reason, ...(override ? { override: true } : {}) }),
  /** Asks the runner to re-read the pull request's CI checks from GitHub. */
  refreshCi: (id: string) => post<TaskResult>(`/tasks/${id}/ci/refresh`),
  assignTask: (id: string, agent_id: string) => post<Task>(`/tasks/${id}/assign`, { agent_id }),
  retryTask: (id: string) => post<Task>(`/tasks/${id}/retry`),

  // approvals
  approvals: (workspace_id: string, status?: string[]) => get<Approval[]>("/approvals", { workspace_id, status }),
  approve: (id: string) => post<Approval>(`/approvals/${id}/approve`),
  reject: (id: string) => post<Approval>(`/approvals/${id}/reject`),

  // workflows
  workflows: (workspace_id: string, project_id?: string) =>
    get<{ items: Workflow[] }>("/workflows", { workspace_id, project_id }),
  workflow: (id: string) => get<WorkflowDetail>(`/workflows/${id}`),
  cancelWorkflow: (id: string) => post<WorkflowDetail>(`/workflows/${id}/cancel`),
  resumeWorkflow: (id: string) => post<WorkflowDetail>(`/workflows/${id}/resume`),
  executeWorkflow: (id: string) => post<WorkflowDetail>(`/workflows/${id}/execute`),
};
