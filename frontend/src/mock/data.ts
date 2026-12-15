import type { ActivityItem, Agent, Approval, CiCheck, CiStatus, PullRequest, Decision, Host, Me, MemoryEntry, Message, Project, Task, TaskDetail, Workflow, WorkflowDetail } from "../types/api";

/** Demo dataset. Timestamps are relative to load so the dashboard always looks live. */
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const WS = "ws-demo";

export const mockMe: Me = {
  user: { id: "u-1", email: "manager.demo@example.com", display_name: "Demo Lead" },
  workspaces: [{ id: WS, name: "Acme Platform Team", role: "owner" }],
};
export const mockMembers = [
  { user_id: "u-1", email: "manager.demo@example.com", display_name: "Demo Lead", role: "owner" as const },
  { user_id: "u-2", email: "priya@example.com", display_name: "Priya N.", role: "admin" as const },
  { user_id: "u-3", email: "marco@example.com", display_name: "Marco R.", role: "member" as const },
];

const agent = (id: string, name: string, role: string, status: Agent["status"], health: Record<string, unknown>, caps: string[], commander: string | null, task: Agent["current_task"], seen: number, description: string): Agent => ({
  id, workspace_id: WS, name, role, description, capabilities: Object.fromEntries(caps.map((c) => [c, true])),
  commander_id: commander, status, last_seen_at: ago(seen), runner_version: "0.9.2", runner_health: health, current_task: task,
});

export const mockAgents: Agent[] = [
  agent("a-orca", "ORCA", "architect", "busy", { mode: "interactive_hook", current_branch: "feat/billing-v2" }, ["planning", "delegation", "review"], null, { id: "t-3", title: "Design billing service API", status: "running" }, 0, "Lead architect. Breaks goals into tasks and delegates."),
  agent("a-alpha", "alpha", "developer", "busy", { executor: "claude", runner_state: "executing", claude_active: true, current_branch: "feat/billing-api" }, ["python", "fastapi", "tests"], "a-orca", { id: "t-4", title: "Implement invoice endpoints", status: "running" }, 0, "Backend developer."),
  agent("a-beta", "beta", "developer", "online", { executor: "codex", runner_state: "idle" }, ["typescript", "react"], "a-orca", null, 1, "Frontend developer."),
  agent("a-evi", "evidence-agent", "researcher", "idle", { executor: "claude", runner_state: "idle" }, ["research", "citations"], "a-orca", null, 3, "Gathers evidence and checks claims."),
  agent("a-data", "data-logic-agent", "developer", "online", { executor: "agy", runner_state: "idle" }, ["sql", "etl"], null, null, 2, "Data pipelines and schema work."),
  agent("a-qa", "tester", "qa", "busy", { executor: "claude", runner_state: "executing", claude_active: true, current_branch: "qa/regression" }, ["pytest", "playwright"], "a-data", { id: "t-6", title: "Regression suite for auth", status: "running" }, 0, "Runs and writes automated tests."),
  agent("a-sec", "sec-review", "reviewer", "error", { executor: "claude", runner_state: "error" }, ["security", "review"], "a-data", null, 47, "Security reviewer. Needs attention."),
  agent("a-doc", "docs-writer", "writer", "offline", { executor: "codex" }, ["docs"], "a-orca", null, 380, "Maintains documentation."),
];

export const mockHosts: Host[] = [
  { id: "h-1", workspace_id: WS, owner_id: "u-1", name: "dev-workstation", status: "online", installed_executors: ["claude", "codex", "agy"], configured_project_ids: ["p-1", "p-2"], runner_version: "0.10.0", last_seen_at: ago(0), created_at: ago(60 * 24 * 5) },
];

export const mockProjects: Project[] = [
  { id: "p-1", workspace_id: WS, name: "Billing v2", description: "Usage-based billing with invoices and webhooks.", repository_url: "https://github.com/acme/billing", orchestrator_agent_id: "a-orca", status: "active", created_at: ago(60 * 24 * 12) },
  { id: "p-2", workspace_id: WS, name: "Customer Portal", description: "Self-service portal for account and invoice management.", repository_url: "https://github.com/acme/portal", orchestrator_agent_id: null, status: "active", created_at: ago(60 * 24 * 30) },
  { id: "p-3", workspace_id: WS, name: "Data Warehouse Migration", description: "Move reporting from Postgres to a columnar warehouse.", repository_url: null, orchestrator_agent_id: null, status: "active", created_at: ago(60 * 24 * 6) },
];

const task = (id: string, project: string, title: string, status: Task["status"], agentId: string | null, priority: Task["priority"], deps: string[] = [], startedAgo: number | null = null, doneAgo: number | null = null): Task => ({
  id, project_id: project, created_by_agent_id: "a-orca", created_by_user_id: null, assigned_agent_id: agentId, parent_task_id: null,
  title, description: `${title}.\n\nAcceptance: code merged, tests green, documented.`, acceptance_criteria: ["Tests pass", "Reviewed"], priority, status,
  retry_count: status === "failed" ? 1 : 0, max_retries: 2, timeout_seconds: 3600, max_turns: 40, max_budget_usd: "5.00", dependencies: deps,
  created_at: ago(300), updated_at: ago(startedAgo ?? 30), started_at: startedAgo === null ? null : ago(startedAgo), completed_at: doneAgo === null ? null : ago(doneAgo),
});

/** Demo pull requests: one task per interesting CI state, so the review gate can be shown live. */
const ck = (name: string, bucket: CiCheck["bucket"], workflow = "CI"): CiCheck => ({ name, state: bucket.toUpperCase(), bucket, link: "https://github.com/acme/portal/actions/runs/1", workflow });
export const mockPrs: Record<string, { pr: PullRequest; status: CiStatus; checks: CiCheck[] }> = {
  "t-8": { pr: { number: 214, url: "https://github.com/acme/portal/pull/214", state: "open", repo: "acme/portal" }, status: "failing", checks: [ck("unit-tests", "pass"), ck("lint", "pass"), ck("e2e-login", "fail")] },
  "t-9": { pr: { number: 87, url: "https://github.com/acme/warehouse/pull/87", state: "open", repo: "acme/warehouse" }, status: "passing", checks: [ck("schema-diff", "pass"), ck("unit-tests", "pass"), ck("docs", "skipping")] },
  "t-2": { pr: { number: 51, url: "https://github.com/acme/billing/pull/51", state: "merged", repo: "acme/billing" }, status: "merged", checks: [ck("unit-tests", "pass")] },
};

export const mockTasks: Task[] = [
  task("t-1", "p-1", "Draft billing data model", "completed", "a-data", "high", [], 280, 220),
  task("t-2", "p-1", "Set up payment provider sandbox", "completed", "a-alpha", "normal", [], 270, 200),
  task("t-3", "p-1", "Design billing service API", "running", "a-orca", "high", ["t-1"], 90),
  task("t-4", "p-1", "Implement invoice endpoints", "running", "a-alpha", "high", ["t-3"], 25),
  task("t-5", "p-1", "Invoice list UI", "assigned", "a-beta", "normal", ["t-4"]),
  task("t-6", "p-2", "Regression suite for auth", "running", "a-qa", "normal", [], 15),
  task("t-7", "p-2", "Security review of login flow", "failed", "a-sec", "urgent", [], 60, 45),
  task("t-8", "p-2", "Account settings page", "submitted", "a-beta", "normal", [], 120, 20),
  task("t-9", "p-3", "Map legacy tables to warehouse schema", "reviewing", "a-data", "high", [], 200, 30),
  task("t-10", "p-3", "Backfill historical orders", "blocked", "a-data", "normal", ["t-9"]),
  task("t-11", "p-3", "Write migration runbook", "pending", null, "low"),
  task("t-12", "p-1", "Webhook retry policy", "pending", null, "normal", ["t-4"]),
  task("t-13", "p-2", "Update API docs", "cancelled", "a-doc", "low", [], 400, 380),
].map((t) => (mockPrs[t.id] ? { ...t, pull_request: mockPrs[t.id].pr, ci_status: mockPrs[t.id].status } : t));

export function mockTaskDetail(id: string): TaskDetail | null {
  const t = mockTasks.find((x) => x.id === id);
  if (!t) return null;
  const done = t.status === "completed" || t.status === "submitted" || t.status === "reviewing";
  return {
    ...t,
    events: [
      { id: `${id}-e1`, task_id: id, agent_id: "a-orca", event_type: "created", event_data: {}, created_at: t.created_at },
      ...(t.assigned_agent_id ? [{ id: `${id}-e2`, task_id: id, agent_id: "a-orca", event_type: "status_changed", event_data: { from: "pending", to: "assigned" }, created_at: ago(250) }] : []),
      ...(t.started_at ? [{ id: `${id}-e3`, task_id: id, agent_id: t.assigned_agent_id, event_type: "status_changed", event_data: { from: "assigned", to: "running" }, created_at: t.started_at }] : []),
      ...(done ? [{ id: `${id}-e4`, task_id: id, agent_id: t.assigned_agent_id, event_type: "status_changed", event_data: { from: "running", to: t.status }, created_at: t.completed_at ?? ago(20) }] : []),
      ...(t.status === "failed" ? [{ id: `${id}-e5`, task_id: id, agent_id: t.assigned_agent_id, event_type: "status_changed", event_data: { from: "running", to: "failed", reason: "Runner crashed during dependency scan" }, created_at: ago(45) }] : []),
    ],
    results: done ? [{
      id: `${id}-r1`, task_id: id, agent_id: t.assigned_agent_id, result_summary: "Implemented as specified. All acceptance criteria met; unit tests added and passing.",
      artifacts: [], git_branch: "feat/" + id, git_commit: "9f3c2ab", test_results: { passed: 42, failed: 0, skipped: 1 }, execution_metadata: { turns: 14, cost_usd: 1.37 }, submitted_at: t.completed_at ?? ago(20),
      ...(mockPrs[id] ? { pull_request: mockPrs[id].pr, ci_checks: mockPrs[id].checks, ci_checked_at: ago(3), ci_refresh_requested_at: null, ci_status: mockPrs[id].status } : {}),
    }] : [],
  };
}

const msg = (id: string, from: string, to: string | null, type: string, subject: string, text: string, min: number, priority: Message["priority"] = "normal"): Message => ({
  id, workspace_id: WS, project_id: "p-1", sender_agent_id: from, receiver_agent_id: to, in_reply_to_id: null, message_type: type, subject,
  content: { text }, priority, correlation_id: null, delivery_status: min > 5 ? "read" : "delivered", created_at: ago(min), delivered_at: ago(min), read_at: min > 5 ? ago(min - 1) : null,
});
export const mockMessages: Message[] = [
  msg("m-1", "a-orca", "a-alpha", "task_delegation", "Implement invoice endpoints", "Design is approved. Please build the invoice CRUD endpoints on branch feat/billing-api.", 26, "high"),
  msg("m-2", "a-alpha", "a-orca", "status_update", "Endpoints 60% done", "List and create are done. Working on PDF rendering next.", 11),
  msg("m-3", "a-qa", "a-sec", "request", "Please review auth flow", "Regression suite is green. Requesting a security pass on login.", 62),
  msg("m-4", "a-sec", "a-qa", "response", "Blocked: scanner failed", "Dependency scanner crashed. Retrying after runner restart.", 46, "high"),
  msg("m-5", "a-evi", "a-orca", "response", "Top 3 features", "My top 3 are usage alerts, proration previews and tax-ID validation.", 135),
  msg("m-6", "a-data", null, "broadcast", "Warehouse schema frozen", "Schema v3 is frozen for the migration. Please hold DDL changes.", 190),
  msg("m-7", "a-beta", "a-orca", "question", "Which design tokens?", "Should the invoice list use the new table component?", 8),
];

const act = (id: string, action: string, actor: ActivityItem["actor_type"], actorId: string | null, rt: string, min: number, metadata: Record<string, unknown> = {}): ActivityItem => ({ id, action, actor_type: actor, actor_id: actorId, resource_type: rt, resource_id: null, metadata, created_at: ago(min) });
export const mockActivity: ActivityItem[] = [
  act("ac-1", "task.status_changed", "agent", "a-alpha", "task", 2, { reason: "started invoice endpoints" }),
  act("ac-2", "message.sent", "agent", "a-beta", "message", 8),
  act("ac-3", "approval.requested", "agent", "a-orca", "approval", 14, { reason: "deploy to staging" }),
  act("ac-4", "task.submitted", "agent", "a-beta", "task", 20),
  act("ac-5", "agent.heartbeat_lost", "system", null, "agent", 47, { reason: "sec-review missed 3 heartbeats" }),
  act("ac-6", "task.failed", "agent", "a-sec", "task", 45, { reason: "runner crashed" }),
  act("ac-7", "decision.proposed", "agent", "a-orca", "decision", 75),
  act("ac-8", "workflow.started", "user", "u-1", "workflow", 100),
  act("ac-9", "project.created", "user", "u-1", "project", 60 * 24 * 6),
  act("ac-10", "agent.registered", "user", "u-2", "agent", 60 * 24 * 7),
];

export const mockApprovals: Approval[] = [
  { id: "ap-1", workspace_id: WS, task_id: "t-4", requested_by_agent_id: "a-orca", action_type: "deploy_to_staging", action_details: { service: "billing-api", commit: "9f3c2ab", environment: "staging" }, risk_level: "medium", status: "pending", reviewed_by_user_id: null, created_at: ago(14), reviewed_at: null },
  { id: "ap-2", workspace_id: WS, task_id: "t-10", requested_by_agent_id: "a-data", action_type: "run_destructive_migration", action_details: { statement: "DROP TABLE legacy_orders_2019", rows_affected: 1204331 }, risk_level: "high", status: "pending", reviewed_by_user_id: null, created_at: ago(33), reviewed_at: null },
  { id: "ap-3", workspace_id: WS, task_id: null, requested_by_agent_id: "a-orca", action_type: "workflow_step", action_details: { workflow_name: "Billing release", title: "Publish v2.0 notes" }, risk_level: "low", status: "pending", reviewed_by_user_id: null, created_at: ago(55), reviewed_at: null },
  { id: "ap-4", workspace_id: WS, task_id: "t-2", requested_by_agent_id: "a-alpha", action_type: "install_dependency", action_details: { package: "stripe" }, risk_level: "low", status: "approved", reviewed_by_user_id: "u-1", created_at: ago(250), reviewed_at: ago(245) },
  { id: "ap-5", workspace_id: WS, task_id: "t-7", requested_by_agent_id: "a-sec", action_type: "access_production_logs", action_details: { scope: "auth-service" }, risk_level: "high", status: "rejected", reviewed_by_user_id: "u-2", created_at: ago(500), reviewed_at: ago(495) },
];

export const mockDecisions: Decision[] = [
  { id: "d-1", project_id: "p-1", title: "Use Stripe for payment processing", description: "Stripe covers cards, invoicing and tax. Build a thin provider interface so we can swap later.", rationale: "Fastest path; avoids PCI scope.", status: "approved", proposed_by_agent_id: "a-orca", approved_by_user_id: "u-1", supersedes_id: null, created_at: ago(60 * 24 * 10), decided_at: ago(60 * 24 * 10 - 30) },
  { id: "d-2", project_id: "p-1", title: "Store money as integer minor units", description: "All amounts are stored as integer cents with an ISO currency code.", rationale: "Avoids floating point errors.", status: "approved", proposed_by_agent_id: "a-data", approved_by_user_id: "u-2", supersedes_id: null, created_at: ago(60 * 24 * 9), decided_at: ago(60 * 24 * 9 - 20) },
  { id: "d-3", project_id: "p-1", title: "Add usage-based tiers in phase 2", description: "Defer metered pricing until flat plans are stable.", rationale: "Reduces launch risk.", status: "proposed", proposed_by_agent_id: "a-orca", approved_by_user_id: null, supersedes_id: null, created_at: ago(75), decided_at: null },
  { id: "d-4", project_id: "p-3", title: "Adopt columnar warehouse", description: "Move reporting workloads off Postgres.", rationale: "Query times drop from minutes to seconds in the benchmark.", status: "approved", proposed_by_agent_id: "a-data", approved_by_user_id: "u-1", supersedes_id: null, created_at: ago(60 * 24 * 5), decided_at: ago(60 * 24 * 5 - 15) },
];

const mem = (id: string, project: string, category: MemoryEntry["category"], title: string, content: string, version = 1): MemoryEntry => ({ id, project_id: project, category, title, content, metadata: {}, version, is_current: true, created_at: ago(60 * 24 * 3), updated_at: ago(60 * 5) });
export const mockMemory: MemoryEntry[] = [
  mem("me-1", "p-1", "architecture", "Service layout", "billing-api (FastAPI) talks to Postgres and a payment provider adapter. Webhooks are queued and retried with backoff.", 3),
  mem("me-2", "p-1", "lesson_learned", "Idempotency keys", "Every write to the payment provider must carry an idempotency key, or retries create duplicate charges.", 1),
  mem("me-3", "p-1", "project_context", "Goal", "Ship usage-based billing with invoices by end of quarter.", 2),
  mem("me-4", "p-2", "discovery", "Auth edge case", "Session tokens expire mid-request on slow networks; refresh must be single-flight.", 1),
  mem("me-5", "p-3", "task_finding", "Legacy table sizes", "orders is 380M rows; backfill must be chunked by month.", 1),
];

export const mockWorkflows: Workflow[] = [
  { id: "w-1", workspace_id: WS, project_id: "p-1", name: "Billing release", description: "Build, review and ship Billing v2.", status: "running", status_reason: null, budget_usd: "50.00", spent_usd: "18.40", created_at: ago(120), started_at: ago(100), completed_at: null },
  { id: "w-2", workspace_id: WS, project_id: "p-3", name: "Warehouse cutover", description: "Dry run, validate, cut over.", status: "paused", status_reason: "Waiting for approval", budget_usd: "30.00", spent_usd: "9.10", created_at: ago(60 * 24), started_at: ago(60 * 20), completed_at: null },
  { id: "w-3", workspace_id: WS, project_id: "p-2", name: "Auth hardening", description: null, status: "completed", status_reason: null, budget_usd: "20.00", spent_usd: "14.75", created_at: ago(60 * 48), started_at: ago(60 * 47), completed_at: ago(60 * 30) },
];
export function mockWorkflowDetail(id: string): WorkflowDetail | null {
  const w = mockWorkflows.find((x) => x.id === id);
  if (!w) return null;
  const step = (n: number, key: string, title: string, status: WorkflowDetail["steps"][number]["status"], agentId: string, approval = false) => ({
    id: `${id}-s${n}`, key, position: n, title, depends_on: n > 1 ? [`${id}-s${n - 1}`] : [], assigned_agent_id: agentId, requires_approval: approval, status,
    status_reason: null, task_id: null, task_status: null, approval_id: null, approval_status: null,
  });
  return { ...w, steps: [step(1, "design", "Design API", "completed", "a-orca"), step(2, "build", "Build endpoints", "running", "a-alpha"), step(3, "test", "Regression tests", "waiting", "a-qa"), step(4, "ship", "Deploy to staging", "awaiting_approval", "a-orca", true)], progress: { completed: 1, running: 1, waiting: 1, awaiting_approval: 1 } };
}
