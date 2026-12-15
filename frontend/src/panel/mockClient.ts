import { isBlocking } from "../components/ci";
import { mockAgents, mockApprovals, mockHosts, mockMessages, mockProjects, mockTaskDetail, mockTasks } from "../mock/data";
import type { Overview, Project, Task } from "../types/api";
import { PanelError, type Session } from "./client";

/** Canned answers for every worker handler, so the panel can be developed in a plain browser (`VITE_MOCK=1`). */
const WS = "11111111-1111-4111-8111-111111111111";
let session: Session = {
  signedIn: true,
  role: "member",
  workspaces: [{ id: WS, name: "Acme Platform Team", role: "member" }],
  workspaceId: WS,
  previewManager: false,
  keyring: "os-keyring",
};

const pulse = (): Overview => {
  const by: Record<string, number> = {};
  mockTasks.forEach((t) => (by[t.status] = (by[t.status] ?? 0) + 1));
  return {
    agents: { total: mockAgents.length, online: 0, busy: 0, idle: 0, error: 0, offline: 0 },
    active_projects: mockProjects.length,
    tasks_by_status: by,
    running_tasks: by.running ?? 0,
    pending_approvals: mockApprovals.filter((a) => a.status === "pending").length,
    running_workflows: 0,
    messages_last_24h: mockMessages.length,
  };
};

const withProjectName = (t: Task) => ({
  ...t,
  project_name: mockProjects.find((p) => p.id === t.project_id)?.name ?? null,
});

const delay = () => new Promise((r) => setTimeout(r, 80));

export const mockClient = {
  async request(name: string, input?: unknown): Promise<unknown> {
    await delay();
    switch (name) {
      case "cb.ping":
        return { ok: true, signedIn: session.signedIn };
      case "cb.session":
        return session;
      case "cb.login":
        return (session = { ...session, signedIn: true });
      case "cb.logout":
        return (session = { ...session, signedIn: false, role: null, workspaces: [], workspaceId: null });
      case "cb.setWorkspace":
        return (session = { ...session, workspaceId: (input as { workspaceId: string }).workspaceId });
      case "cb.queue":
        return {
          items: mockTasks.filter((t) => t.status === "submitted" || t.status === "reviewing").map(withProjectName),
          next_cursor: null,
        };
      case "cb.tasks": {
        const pid = (input as { projectId?: string } | undefined)?.projectId;
        const items = (pid ? mockTasks.filter((t) => t.project_id === pid) : mockTasks).map(withProjectName);
        return { items, next_cursor: null };
      }
      case "cb.task": {
        const id = (input as { taskId: string }).taskId;
        const detail = mockTaskDetail(id);
        if (!detail) throw new PanelError("not_found", "Task not found");
        return detail;
      }
      case "cb.projects":
        return mockProjects;
      case "cb.hosts":
        return mockHosts;
      case "cb.registerHost": {
        const b = input as { name: string };
        const h = {
          id: `h-${Date.now()}`,
          workspace_id: WS,
          owner_id: "u-1",
          name: b.name,
          status: "offline" as const,
          installed_executors: [],
          configured_project_ids: [],
          runner_version: null,
          last_seen_at: null,
          created_at: new Date().toISOString(),
        };
        mockHosts.unshift(h);
        return { host: h, token: "cbht_demo_host_token_not_real" };
      }
      case "cb.revokeHost": {
        const { hostId } = input as { hostId: string };
        const h = mockHosts.find((x) => x.id === hostId);
        if (!h) throw new PanelError("not_found", "Host not found");
        h.status = "revoked";
        return h;
      }
      case "cb.createProject": {
        const b = input as { name: string; description?: string; repositoryUrl?: string; orchestratorAgentId?: string };
        const p: Project = {
          id: `p-${Date.now()}`,
          workspace_id: WS,
          name: b.name,
          description: b.description ?? null,
          repository_url: b.repositoryUrl ?? null,
          orchestrator_agent_id: b.orchestratorAgentId ?? null,
          status: "active",
          created_at: new Date().toISOString(),
        };
        mockProjects.unshift(p);
        return p;
      }
      case "cb.provisionProjectAgents": {
        const b = input as { projectId: string; orchestratorAgentId: string };
        const p = mockProjects.find((x) => x.id === b.projectId) ?? mockProjects[0];
        if (p) p.orchestrator_agent_id = b.orchestratorAgentId;
        return { project: p, provisioned: [] };
      }
      case "cb.context":
        return { repo: "Acme Platform Team", branch: "feat/invoice-endpoints" };
      case "cb.agents":
        return mockAgents;
      case "cb.pulse":
        return pulse();
      case "cb.decisions":
        return [];
      case "cb.messages":
        return { items: mockMessages, next_cursor: null };
      case "cb.approvals":
        return mockApprovals.filter((a) => a.status === "pending");
      case "cb.createTask": {
        const b = input as {
          projectId: string;
          title: string;
          description?: string;
          priority?: Task["priority"];
          assignedAgentId?: string;
          acceptanceCriteria?: string[];
        };
        const now = new Date().toISOString();
        const created: Task = {
          id: `t-${Date.now()}`,
          project_id: b.projectId,
          created_by_agent_id: null,
          created_by_user_id: "u-1",
          assigned_agent_id: b.assignedAgentId ?? null,
          parent_task_id: null,
          title: b.title,
          description: b.description ?? "",
          acceptance_criteria: b.acceptanceCriteria ?? [],
          priority: b.priority ?? "normal",
          status: b.assignedAgentId ? "assigned" : "pending",
          retry_count: 0,
          max_retries: 2,
          timeout_seconds: 1800,
          max_turns: 20,
          max_budget_usd: null,
          dependencies: [],
          created_at: now,
          updated_at: now,
          started_at: null,
          completed_at: null,
        };
        mockTasks.unshift(created);
        return created;
      }
      case "cb.retryTask": {
        const id = (input as { taskId: string }).taskId;
        const t = mockTasks.find((x) => x.id === id);
        if (!t) throw new PanelError("action_failed", "Task not found");
        t.status = t.assigned_agent_id ? "assigned" : "pending";
        return t;
      }
      case "cb.decideApproval": {
        const { approvalId, decision } = input as { approvalId: string; decision: "approve" | "reject" };
        const a = mockApprovals.find((x) => x.id === approvalId);
        if (!a) throw new PanelError("action_failed", "Approval not found");
        a.status = decision === "approve" ? "approved" : "rejected";
        return a;
      }
      case "cb.review": {
        const i = input as { taskId: string; action: string; reason?: string; override?: boolean };
        const t = mockTasks.find((x) => x.id === i.taskId);
        if (!t) throw new PanelError("action_failed", "Task not found");
        if (i.action === "reject" && !i.reason) throw new PanelError("action_failed", "A reason is required");
        if (i.action === "approve" && isBlocking(t.ci_status) && !(i.override && i.reason)) {
          throw new PanelError("action_failed", "CI gate blocks this approval; override with a reason");
        }
        t.status = i.action === "approve" ? "completed" : "assigned";
        return t;
      }
      case "cb.setPreview":
        return (session = { ...session, previewManager: !!(input as { on: boolean }).on });
      default:
        throw new PanelError("unknown_method", `No mock for ${name}`);
    }
  },
};
