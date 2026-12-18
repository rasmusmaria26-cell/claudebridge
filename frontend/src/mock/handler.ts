import { ApiError } from "../services/api";
import {
  mockActivity, mockAgents, mockApprovals, mockDecisions, mockHosts, mockMe, mockMembers, mockMemory, mockMessages,
  mockProjects, mockTaskDetail, mockTasks, mockWorkflowDetail, mockWorkflows,
} from "./data";

type Q = Record<string, unknown> | undefined;
const list = (q: Q, key: string): string[] => {
  const v = q?.[key];
  return Array.isArray(v) ? (v as string[]) : v ? [String(v)] : [];
};
const delay = () => new Promise((r) => setTimeout(r, 120));

/** Answers the same routes as the real API, from the in-memory demo dataset. Writes are accepted but not persisted. */
export async function mockRequest(method: string, path: string, query?: Q, body?: unknown): Promise<unknown> {
  await delay();
  const p = path.split("?")[0];
  let m: RegExpMatchArray | null;

  if (method !== "GET") {
    // Pretend every write succeeded so the UI can be clicked through during a demo.
    if (p === "/auth/change-password") return { access_token: "demo", refresh_token: "demo", token_type: "bearer", expires_in: 3600 };
    if (p === "/auth/logout-all") return undefined;
    if (p === "/auth/login") return { access_token: "demo", refresh_token: "demo", token_type: "bearer", expires_in: 3600 };
    if (p === "/agents/register") return { agent: mockAgents[0], token: "cbat_demo_token_not_real" };
    if (p === "/hosts/register") return { host: mockHosts[0], token: "cbht_demo_host_token_not_real" };
    if (p === "/projects") return { ...mockProjects[0], id: "p-new", ...(body as Record<string, unknown> ?? {}) };
    if ((m = p.match(/^\/projects\/([^/]+)\/provision-agents$/))) {
      const proj = mockProjects.find((x) => x.id === m![1]) ?? mockProjects[0];
      return { project: proj, provisioned: [] };
    }
    if (method === "POST" && (m = p.match(/^\/workspaces\/[^/]+\/invites$/))) {
      const b = (body as Record<string, unknown>) ?? {};
      return {
        invite: {
          id: "inv-demo",
          workspace_id: mockMe.workspaces[0].id,
          label: (b.label as string) || null,
          role: (b.role as string) || "member",
          allowed_domain: (b.allowed_domain as string) || null,
          token_prefix: "cbwi_demo_00",
          max_uses: (b.max_uses as number | null) ?? null,
          uses_count: 0,
          expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          last_used_at: null,
          revoked_at: null,
          created_at: new Date().toISOString(),
          created_by_name: mockMe.user.display_name,
        },
        token: "cbwi_demo_invite_token_not_real",
      };
    }
    return undefined;
  }
  if (p === "/auth/config") return { signup_enabled: false, invite_code_required: false };
  if (p === "/auth/me") return mockMe;
  if (p === "/overview") {
    const by: Record<string, number> = {};
    mockTasks.forEach((t) => (by[t.status] = (by[t.status] ?? 0) + 1));
    const count = (s: string) => mockAgents.filter((a) => a.status === s).length;
    return {
      agents: { total: mockAgents.length, online: count("online"), busy: count("busy"), idle: count("idle"), error: count("error"), offline: count("offline") },
      active_projects: mockProjects.length, tasks_by_status: by, running_tasks: by.running ?? 0,
      pending_approvals: mockApprovals.filter((a) => a.status === "pending").length,
      running_workflows: mockWorkflows.filter((w) => w.status === "running").length, messages_last_24h: mockMessages.length * 14,
    };
  }
  if (p === "/activity") return { items: mockActivity, next_cursor: null };
  if (p === "/messages") return { items: mockMessages.slice(0, Number(query?.limit ?? 100)), next_cursor: null };
  if (p === "/agents") return mockAgents;
  if (p === "/hosts") return mockHosts;
  if (p === "/projects") return mockProjects;
  if (p === "/tasks") {
    const status = list(query, "status");
    const items = mockTasks.filter((t) => (!query?.project_id || t.project_id === query.project_id) && (status.length === 0 || status.includes(t.status)));
    return { items, next_cursor: null };
  }
  if (p === "/approvals") {
    const status = list(query, "status");
    return mockApprovals.filter((a) => status.length === 0 || status.includes(a.status));
  }
  if (p === "/workflows") return { items: mockWorkflows.filter((w) => !query?.project_id || w.project_id === query.project_id) };
  if ((m = p.match(/^\/workspaces\/[^/]+\/members$/))) return mockMembers;
  if ((m = p.match(/^\/workspaces\/[^/]+\/invites$/))) return [];
  if ((m = p.match(/^\/projects\/([^/]+)\/members$/))) return mockAgents.slice(0, 5).map((agent) => ({ agent, permissions: agent.role === "reviewer" ? { can_review: true } : {} }));
  if ((m = p.match(/^\/projects\/([^/]+)\/decisions$/))) return mockDecisions.filter((d) => d.project_id === m![1]);
  if ((m = p.match(/^\/projects\/([^/]+)\/context$/))) {
    const project = mockProjects.find((x) => x.id === m![1]);
    if (!project) throw new ApiError(404, "http_404", "Not found");
    const sections: Record<string, unknown[]> = {};
    mockMemory.filter((e) => e.project_id === project.id).forEach((e) => (sections[e.category] ??= []).push({ id: e.id, title: e.title, content: e.content, truncated: false, version: e.version, updated_at: e.updated_at }));
    const counts: Record<string, number> = {};
    mockTasks.filter((t) => t.project_id === project.id).forEach((t) => (counts[t.status] = (counts[t.status] ?? 0) + 1));
    return { project: { id: project.id, name: project.name, description: project.description, repository_url: project.repository_url }, sections, approved_decisions: mockDecisions.filter((d) => d.project_id === project.id && d.status === "approved"), task_counts: counts };
  }
  if ((m = p.match(/^\/tasks\/([^/]+)$/))) {
    const t = mockTaskDetail(m[1]);
    if (!t) throw new ApiError(404, "http_404", "Not found");
    return t;
  }
  if ((m = p.match(/^\/workflows\/([^/]+)$/))) {
    const w = mockWorkflowDetail(m[1]);
    if (!w) throw new ApiError(404, "http_404", "Not found");
    return w;
  }
  throw new ApiError(404, "http_404", `No mock for ${method} ${p}`);
}
