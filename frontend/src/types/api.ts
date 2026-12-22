export type ExecutorKind = "claude" | "codex" | "agy";
export type AgentStatus = "offline" | "online" | "busy" | "idle" | "error";
export type TaskStatus =
  | "pending"
  | "assigned"
  | "accepted"
  | "running"
  | "submitted"
  | "reviewing"
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked";
export type Priority = "low" | "normal" | "high" | "urgent";
export type DeliveryStatus = "queued" | "delivered" | "read" | "failed";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";
export type RiskLevel = "low" | "medium" | "high";
export type WorkflowStatus = "draft" | "running" | "paused" | "completed" | "failed" | "cancelled";
export type StepStatus =
  | "waiting"
  | "awaiting_approval"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped";
export type DecisionStatus = "proposed" | "approved" | "rejected" | "superseded";
/** Categories accepted by POST /memory. Technical decisions go through the decisions endpoint. */
export type MemoryCategory = "project_context" | "architecture" | "discovery" | "task_finding" | "lesson_learned";
export const MEMORY_CATEGORIES: MemoryCategory[] = ["project_context", "architecture", "discovery", "task_finding", "lesson_learned"];

/** Gate state of a task's pull request, judged by the server against the submitted commit. */
export type CiStatus = "passing" | "failing" | "pending" | "unknown" | "no_checks" | "stale" | "closed" | "merged";
export interface PullRequest {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  repo?: string | null;
  head_sha?: string;
  /** What reviewers decided on GitHub; informational, never a ClaudeBridge approval. */
  review_decision?: "approved" | "changes_requested" | "review_required" | null;
}
/** One check as reported by `gh pr checks`. This is CI evidence, unlike the agent's own `test_results`. */
export interface CiCheck {
  name: string;
  state: string;
  bucket: "pass" | "fail" | "pending" | "skipping" | "cancel";
  link: string | null;
  workflow: string | null;
}

export interface User {
  id: string;
  email: string;
  display_name: string;
  avatar?: string | null;
}
export interface Workspace {
  id: string;
  name: string;
  role: "owner" | "admin" | "member" | "viewer";
}
export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}
export interface AuthConfig {
  signup_enabled: boolean;
  invite_code_required: boolean;
}
export interface Member {
  user_id: string;
  email: string;
  display_name: string;
  role: "owner" | "admin" | "member" | "viewer";
  avatar?: string | null;
}
export interface WorkspaceInvite {
  id: string;
  workspace_id: string;
  label: string | null;
  role: "owner" | "admin" | "member" | "viewer";
  allowed_domain: string | null;
  token_prefix: string;
  max_uses: number | null;
  uses_count: number;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
  created_by_name: string | null;
}
export interface WorkspaceInviteCreated {
  invite: WorkspaceInvite;
  token: string;
}
export interface WorkspaceInvitePreview {
  workspace_name: string;
  role: "owner" | "admin" | "member" | "viewer";
  inviter_name: string | null;
  allowed_domain: string | null;
  expires_at: string;
}
export interface Me {
  user: User;
  workspaces: Workspace[];
  dashboard_url?: string | null;
}

export interface CurrentTask {
  id: string;
  title: string;
  status: string;
}
export interface Agent {
  id: string;
  workspace_id: string;
  name: string;
  role: string;
  description: string | null;
  capabilities: Record<string, unknown>;
  /** The agent that directs this one; null when it leads its own unit. */
  commander_id: string | null;
  executor?: string | null;
  host_id?: string | null;
  /** Who owns the bot; owner_name is a display name only (never an email). */
  owner_id?: string | null;
  owner_name?: string | null;
  status: AgentStatus;
  last_seen_at: string | null;
  runner_version: string | null;
  runner_health: Record<string, unknown>;
  current_task: CurrentTask | null;
}
export interface AgentRegistration {
  agent: Agent;
  token: string;
}

export interface Project {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  repository_url: string | null;
  orchestrator_agent_id?: string | null;
  status: "active" | "archived";
  created_at: string;
}
export interface Host {
  id: string;
  workspace_id: string;
  owner_id: string;
  name: string;
  status: "online" | "offline" | "revoked";
  installed_executors: string[];
  configured_project_ids: string[];
  runner_version: string | null;
  last_seen_at: string | null;
  created_at: string;
}
export interface HostRegistration {
  host: Host;
  token: string;
}
export interface HostPairClient {
  client_name: string | null;
  os: string | null;
  runner_version: string | null;
  requested_host_name: string | null;
  ip: string | null;
  created_at: string;
}
export interface HostPairLookup {
  user_code: string;
  status: string;
  client: HostPairClient;
  loopback_port: number | null;
  hosts: { id: string; workspace_id: string; name: string }[];
}
export interface HostPairApproveRequest {
  user_code: string;
  workspace_id: string;
  host_name: string;
  replace_host_id?: string;
}
export interface HostPairApproval {
  status: "approved";
  bind_token: string | null;
}
export interface SubagentSpec {
  executor: ExecutorKind;
  count: number;
  role: string;
  name_prefix?: string;
}
export interface ProvisionedAgent {
  agent: Agent;
  hosting: string;
  reason: string;
}
export interface ProvisionAgentsResponse {
  project: Project;
  provisioned: ProvisionedAgent[];
}
export interface ProjectMember {
  agent: Agent;
  permissions: Record<string, unknown>;
}

export interface Message {
  id: string;
  workspace_id: string;
  project_id: string | null;
  sender_agent_id: string;
  receiver_agent_id: string | null;
  // Team chat (channels, groups, DMs) is read through /channels; the dashboard monitor never lists it.
  sender_user_id?: string | null;
  receiver_user_id?: string | null;
  channel_id?: string | null;
  in_reply_to_id: string | null;
  message_type: string;
  subject: string | null;
  content: Record<string, unknown>;
  priority: Priority;
  correlation_id: string | null;
  delivery_status: DeliveryStatus;
  created_at: string;
  delivered_at: string | null;
  read_at: string | null;
}
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface Task {
  id: string;
  project_id: string;
  created_by_agent_id: string | null;
  created_by_user_id: string | null;
  assigned_agent_id: string | null;
  parent_task_id: string | null;
  title: string;
  description: string;
  acceptance_criteria: unknown[];
  priority: Priority;
  status: TaskStatus;
  retry_count: number;
  max_retries: number;
  timeout_seconds: number;
  max_turns: number;
  max_budget_usd: string | null;
  dependencies: string[];
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  /** From the latest result; absent when the work was not delivered as a pull request. */
  pull_request?: PullRequest | null;
  ci_status?: CiStatus | null;
}
export interface TaskEvent {
  id: string;
  task_id: string;
  agent_id: string | null;
  event_type: string;
  event_data: Record<string, unknown>;
  created_at: string;
}
export interface TaskResult {
  id: string;
  task_id: string;
  agent_id: string | null;
  result_summary: string;
  artifacts: unknown[];
  git_branch: string | null;
  git_commit: string | null;
  test_results: Record<string, unknown>;
  execution_metadata: Record<string, unknown>;
  pull_request?: PullRequest | null;
  ci_checks?: CiCheck[];
  ci_checked_at?: string | null;
  ci_refresh_requested_at?: string | null;
  ci_status?: CiStatus | null;
  submitted_at: string;
}
export interface TaskDetail extends Task {
  events: TaskEvent[];
  results: TaskResult[];
}

export interface Approval {
  id: string;
  workspace_id: string;
  task_id: string | null;
  requested_by_agent_id: string | null;
  action_type: string;
  action_details: Record<string, unknown>;
  risk_level: RiskLevel;
  status: ApprovalStatus;
  reviewed_by_user_id: string | null;
  created_at: string;
  reviewed_at: string | null;
}

export interface Decision {
  id: string;
  project_id: string;
  title: string;
  description: string;
  rationale: string | null;
  status: DecisionStatus;
  proposed_by_agent_id: string | null;
  approved_by_user_id: string | null;
  supersedes_id: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface MemoryEntry {
  id: string;
  project_id: string;
  category: MemoryCategory;
  title: string;
  content: string;
  metadata: Record<string, unknown>;
  version: number;
  is_current: boolean;
  created_at: string;
  updated_at: string;
}

export interface WorkflowStep {
  id: string;
  key: string;
  position: number;
  title: string;
  depends_on: string[];
  assigned_agent_id: string | null;
  requires_approval: boolean;
  status: StepStatus;
  status_reason: string | null;
  task_id: string | null;
  task_status: TaskStatus | null;
  approval_id: string | null;
  approval_status: ApprovalStatus | null;
}
export interface Workflow {
  id: string;
  workspace_id: string;
  project_id: string;
  name: string;
  description: string | null;
  status: WorkflowStatus;
  status_reason: string | null;
  budget_usd: string | null;
  spent_usd: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}
export interface WorkflowDetail extends Workflow {
  steps: WorkflowStep[];
  progress: Record<string, number>;
}

export interface Overview {
  agents: { total: number; online: number; busy: number; idle: number; error: number; offline: number };
  active_projects: number;
  tasks_by_status: Record<string, number>;
  running_tasks: number;
  pending_approvals: number;
  running_workflows: number;
  messages_last_24h: number;
}
export interface ActivityItem {
  id: string;
  action: string;
  actor_type: "user" | "agent" | "system";
  actor_id: string | null;
  resource_type: string | null;
  resource_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface ProjectContext {
  project: { id: string; name: string; description: string | null; repository_url: string | null };
  sections: Record<string, { id: string; title: string; content: string; truncated: boolean; version: number; updated_at: string }[]>;
  approved_decisions: Decision[];
  task_counts: Record<string, number>;
}

export interface LiveEvent {
  workspace_id: string;
  kind: string;
  resource_type: string | null;
  resource_id: string | null;
  data: Record<string, unknown>;
  ts: string;
}
