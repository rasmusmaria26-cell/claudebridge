import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { FakeSocket, renderApp, status, type Handler } from "../test/harness";
import type { Agent, Approval, Message, Task } from "../types/api";

const NOW = new Date().toISOString();

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: "a1", workspace_id: "ws-1", name: "alpha", role: "backend", description: null,
  capabilities: { python: true }, status: "online", last_seen_at: NOW, runner_version: "0.1.0",
  runner_health: {}, current_task: null, commander_id: null, ...over,
});
const beta = agent({ id: "a2", name: "beta", role: "frontend", status: "offline", last_seen_at: null, capabilities: {} });

const task = (over: Partial<Task> = {}): Task => ({
  id: "t1", project_id: "p1", created_by_agent_id: "a1", created_by_user_id: null, assigned_agent_id: "a2",
  parent_task_id: null, title: "Build login", description: "JWT login", acceptance_criteria: ["tests pass"],
  priority: "normal", status: "pending", retry_count: 0, max_retries: 1, timeout_seconds: 1800, max_turns: 20,
  max_budget_usd: null, dependencies: [], created_at: NOW, updated_at: NOW, started_at: null, completed_at: null, ...over,
});

const msg = (over: Partial<Message> = {}): Message => ({
  id: "m1", workspace_id: "ws-1", project_id: null, sender_agent_id: "a1", receiver_agent_id: "a2",
  in_reply_to_id: null, message_type: "question", subject: "Review PR", content: { text: "Please review PR #5" },
  priority: "normal", correlation_id: "c-1", delivery_status: "delivered", created_at: NOW,
  delivered_at: NOW, read_at: null, ...over,
});

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: "ap1", workspace_id: "ws-1", task_id: null, requested_by_agent_id: "a1", action_type: "git_push_force",
  action_details: { branch: "main" }, risk_level: "high", status: "pending", reviewed_by_user_id: null,
  created_at: NOW, reviewed_at: null, ...over,
});

const OVERVIEW = {
  agents: { total: 2, online: 1, busy: 0, idle: 0, error: 0, offline: 1 },
  active_projects: 3, tasks_by_status: { running: 2, pending: 1 }, running_tasks: 2,
  pending_approvals: 1, running_workflows: 1, messages_last_24h: 5,
};

const base: Record<string, Handler> = {
  "GET /overview": () => OVERVIEW,
  "GET /agents": () => [agent(), beta],
  "GET /projects": () => [{ id: "p1", workspace_id: "ws-1", name: "HR system", description: null, repository_url: null, status: "active", created_at: NOW }],
  "GET /messages": () => ({ items: [msg()], next_cursor: null }),
  "GET /activity": () => ({ items: [], next_cursor: null }),
  "GET /tasks": () => ({ items: [], next_cursor: null }),
  "GET /approvals": () => [],
};
const withRoutes = (r: Record<string, Handler>) => ({ ...base, ...r });

describe("Overview", () => {
  it("shows a loading state, then the workspace numbers", async () => {
    await renderApp("/", withRoutes({}));
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(await screen.findByText("Connected agents")).toBeInTheDocument();
    const tile = screen.getByRole("link", { name: /Active projects/ });
    expect(within(tile).getByText("3")).toBeInTheDocument();
    expect(within(screen.getByRole("link", { name: /Pending approvals/ })).getByText("1")).toBeInTheDocument();
    expect(within(screen.getByRole("link", { name: /Running tasks/ })).getByText("2")).toBeInTheDocument();
  });

  it("renders recent messages with agent names and recent activity", async () => {
    await renderApp("/", withRoutes({
      "GET /activity": () => ({ items: [{ id: "x1", action: "task.created", actor_type: "agent", actor_id: "a1", resource_type: "task", resource_id: "t1", metadata: {}, created_at: NOW }], next_cursor: null }),
    }));
    expect(await screen.findByText("Review PR")).toBeInTheDocument();
    expect(await screen.findByText(/task · created/)).toBeInTheDocument();
  });

  it("shows a friendly error with retry when the server is unreachable", async () => {
    let fail = true;
    await renderApp("/", withRoutes({
      "GET /overview": () => (fail ? status(500, { error: { code: "boom", message: "database unavailable" } }) : OVERVIEW),
    }));
    expect(await screen.findByRole("alert")).toHaveTextContent("database unavailable");
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Connected agents")).toBeInTheDocument();
  });

  it("shows empty states for a brand-new workspace", async () => {
    await renderApp("/", withRoutes({ "GET /messages": () => ({ items: [], next_cursor: null }) }));
    expect(await screen.findByText("No messages yet")).toBeInTheDocument();
    expect(await screen.findByText("Nothing has happened yet")).toBeInTheDocument();
  });
});

describe("Agents", () => {
  it("lists agents with status, role, current task and capabilities", async () => {
    await renderApp("/agents", withRoutes({
      "GET /agents": () => [
        agent({ status: "busy", current_task: { id: "t1", title: "Build login", status: "running" }, runner_health: { runner_state: "executing", claude_active: true } }),
        beta,
      ],
    }));
    const row = await screen.findByTestId("agent-alpha");
    expect(within(row).getByText("busy")).toBeInTheDocument();
    expect(within(row).getByText("Build login")).toBeInTheDocument();
    expect(within(row).getByText(/Claude active/)).toBeInTheDocument();
    expect(within(row).getByText("python")).toBeInTheDocument();
    const b = screen.getByTestId("agent-beta");
    expect(within(b).getByText("offline")).toBeInTheDocument();
    expect(within(b).getByText("disconnected")).toBeInTheDocument();
    expect(within(b).getByText("No active task")).toBeInTheDocument();
    expect(screen.getByText("1 of 2 connected")).toBeInTheDocument();
  });

  it("shows which tool each agent runs and the branch it is working on", async () => {
    await renderApp("/agents", withRoutes({
      "GET /agents": () => [
        agent({ name: "alpha", status: "busy", current_task: { id: "t1", title: "Build login", status: "running" },
          runner_health: { runner_state: "executing", claude_active: true, executor: "codex", current_branch: "agent/alpha/t1" } }),
        agent({ id: "a9", name: "gamma", status: "idle", runner_health: { runner_state: "idle", executor: "agy", current_branch: null } }),
      ],
    }));
    const row = await screen.findByTestId("agent-alpha");
    expect(within(row).getByText(/executing · Codex active/)).toBeInTheDocument();
    expect(within(row).getAllByText(/Codex/)).toHaveLength(2); // role line and status line
    expect(screen.getByTestId("branch-alpha")).toHaveTextContent("agent/alpha/t1");
    const g = screen.getByTestId("agent-gamma");
    expect(within(g).getByText(/Antigravity/)).toBeInTheDocument();
    expect(screen.queryByTestId("branch-gamma")).not.toBeInTheDocument();
  });

  it("updates live when an agent heartbeat event arrives", async () => {
    let current = [agent({ status: "idle" }), beta];
    await renderApp("/agents", withRoutes({ "GET /agents": () => current }));
    const row = await screen.findByTestId("agent-alpha");
    expect(within(row).getAllByText("idle").length).toBeGreaterThan(0);
    current = [agent({ status: "busy" }), agent({ ...beta, status: "online", last_seen_at: NOW })];
    FakeSocket.last.event({ kind: "agent.heartbeat", resource_type: "agent", resource_id: "a1" });
    await waitFor(() => expect(within(screen.getByTestId("agent-alpha")).getByText("busy")).toBeInTheDocument());
    expect(within(screen.getByTestId("agent-beta")).getByText("online")).toBeInTheDocument();
  });

  it("explains the empty state", async () => {
    await renderApp("/agents", withRoutes({ "GET /agents": () => [] }));
    expect(await screen.findByText("No agents yet")).toBeInTheDocument();
  });
});

describe("Tasks", () => {
  const tasks = [
    task({ id: "t1", title: "Build login", status: "running" }),
    task({ id: "t2", title: "Write docs", status: "pending", assigned_agent_id: null, dependencies: ["t1"] }),
    task({ id: "t3", title: "Add tests", status: "submitted" }),
    task({ id: "t4", title: "Old work", status: "completed" }),
    task({ id: "t5", title: "Broken thing", status: "failed" }),
  ];

  it("groups tasks into board columns by status", async () => {
    await renderApp("/tasks", withRoutes({ "GET /tasks": () => ({ items: tasks, next_cursor: null }) }));
    await screen.findByTestId("task-board");
    const col = (name: string) => within(screen.getByRole("region", { name: `${name} tasks` }));
    expect(col("Running").getByText("Build login")).toBeInTheDocument();
    expect(col("Pending").getByText("Write docs")).toBeInTheDocument();
    expect(col("Pending").getByText("1 dep")).toBeInTheDocument();
    expect(col("Review").getByText("Add tests")).toBeInTheDocument();
    expect(col("Completed").getByText("Old work")).toBeInTheDocument();
    expect(col("Failed").getByText("Broken thing")).toBeInTheDocument();
    expect(col("Assigned").getByText("Nothing here")).toBeInTheDocument();
    expect(col("Pending").getByText("Unassigned")).toBeInTheDocument();
  });

  it("moves a card to the right column when a live task event arrives", async () => {
    let current = tasks;
    await renderApp("/tasks", withRoutes({ "GET /tasks": () => ({ items: current, next_cursor: null }) }));
    await screen.findByTestId("task-board");
    expect(within(screen.getByRole("region", { name: "Running tasks" })).getByText("Build login")).toBeInTheDocument();
    current = tasks.map((t) => (t.id === "t1" ? { ...t, status: "submitted" as const } : t));
    FakeSocket.last.event({ kind: "task.event", resource_type: "task", resource_id: "t1" });
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Review tasks" })).getByText("Build login")).toBeInTheDocument());
    expect(within(screen.getByRole("region", { name: "Running tasks" })).queryByText("Build login")).not.toBeInTheDocument();
  });

  it("opens task details with history and results, and approves from the drawer", async () => {
    const submitted = task({ id: "t3", title: "Add tests", status: "submitted" });
    let status_: Task["status"] = "submitted";
    await renderApp("/tasks", withRoutes({
      "GET /tasks": () => ({ items: [{ ...submitted, status: status_ }], next_cursor: null }),
      "GET /tasks/t3": () => ({
        ...submitted, status: status_,
        events: [{ id: "e1", task_id: "t3", agent_id: "a2", event_type: "status_changed", event_data: { from: "running", to: "submitted" }, created_at: NOW }],
        results: [{ id: "r1", task_id: "t3", agent_id: "a2", result_summary: "Added 12 tests", artifacts: [], git_branch: "agent/beta/tests", git_commit: "abc1234def5", test_results: { passed: 12 }, execution_metadata: {}, submitted_at: NOW }],
      }),
      "POST /tasks/t3/review": ({ body }) => { status_ = body.action === "approve" ? "completed" : status_; return { ...submitted, status: status_ }; },
    }));
    await userEvent.click(await screen.findByTestId("task-Add tests"));
    const drawer = await screen.findByRole("dialog", { name: "Task" });
    expect(await within(drawer).findByText("Added 12 tests")).toBeInTheDocument();
    expect(within(drawer).getByText("agent/beta/tests")).toBeInTheDocument();
    expect(within(drawer).getByText("abc1234def")).toBeInTheDocument();
    expect(within(drawer).getByText("running → submitted")).toBeInTheDocument();
    // Rejecting needs a reason.
    expect(within(drawer).getByRole("button", { name: "Reject" })).toBeDisabled();
    await userEvent.click(within(drawer).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Completed tasks" })).getByText("Add tests")).toBeInTheDocument());
  });

  it("rejects with a reason and shows server errors", async () => {
    const t = task({ id: "t3", title: "Add tests", status: "submitted" });
    await renderApp("/tasks", withRoutes({
      "GET /tasks": () => ({ items: [t], next_cursor: null }),
      "GET /tasks/t3": () => ({ ...t, events: [], results: [] }),
      "POST /tasks/t3/review": () => status(403, { error: { code: "forbidden", message: "You are not allowed to reject this task" } }),
    }));
    await userEvent.click(await screen.findByTestId("task-Add tests"));
    const drawer = await screen.findByRole("dialog", { name: "Task" });
    await userEvent.type(await within(drawer).findByLabelText(/Reason/), "needs tests");
    await userEvent.click(within(drawer).getByRole("button", { name: "Reject" }));
    expect(await within(drawer).findByRole("alert")).toHaveTextContent("not allowed");
  });

  it("creates a task and sends the right payload", async () => {
    let created: any = null;
    await renderApp("/tasks", withRoutes({
      "GET /tasks": () => ({ items: [], next_cursor: null }),
      "POST /tasks": ({ body }) => { created = body; return task({ id: "t9", title: body.title }); },
    }));
    await userEvent.click((await screen.findAllByRole("button", { name: "New task" }))[0]);
    const form = await screen.findByRole("form", { name: "New task" });
    await userEvent.type(within(form).getByLabelText("Title"), "Ship it");
    await userEvent.selectOptions(within(form).getByLabelText(/Assign to/), "a2");
    await userEvent.click(within(form).getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(created).toMatchObject({ project_id: "p1", title: "Ship it", assigned_agent_id: "a2", priority: "normal" }));
  });

  it("explains an empty board", async () => {
    await renderApp("/tasks", withRoutes({}));
    expect(await screen.findByText("No tasks yet")).toBeInTheDocument();
  });
});

describe("Messages", () => {
  it("groups messages into conversations and shows delivery status and details", async () => {
    await renderApp("/messages", withRoutes({
      "GET /messages": () => ({
        items: [
          msg({ id: "m2", sender_agent_id: "a2", receiver_agent_id: "a1", subject: "LGTM", message_type: "answer", delivery_status: "queued", created_at: new Date(Date.now() + 1000).toISOString() }),
          msg(),
        ],
        next_cursor: null,
      }),
    }));
    const convs = await screen.findByRole("list", { name: "Conversations" });
    expect(within(convs).getAllByRole("listitem")).toHaveLength(1); // both directions are one conversation
    expect(within(convs).getByText("2 messages")).toBeInTheDocument();
    const history = screen.getByRole("list", { name: "Message history" });
    const rows = within(history).getAllByRole("listitem");
    expect(within(rows[0]).getByText("Review PR")).toBeInTheDocument(); // oldest first
    expect(within(rows[0]).getByText("delivered")).toBeInTheDocument();
    expect(within(rows[1]).getByText("queued")).toBeInTheDocument();
    expect(within(rows[1]).getByText("answer")).toBeInTheDocument();
    await userEvent.click(within(rows[0]).getByRole("button"));
    expect(await screen.findByText("Message details")).toBeInTheDocument();
    expect(screen.getByText(/"text": "Please review PR #5"/)).toBeInTheDocument();
    expect(screen.getByText("c-1")).toBeInTheDocument();
  });

  it("loads older messages with the cursor and shows new live messages", async () => {
    let live = [msg({ id: "m1" })];
    const pages: Record<string, any> = {
      first: () => ({ items: live, next_cursor: "cur-1" }),
      older: () => ({ items: [msg({ id: "m0", subject: "Ancient", created_at: "2020-01-01T00:00:00Z", sender_agent_id: "a1", receiver_agent_id: "a2" })], next_cursor: null }),
    };
    await renderApp("/messages", withRoutes({
      "GET /messages": ({ url }) => (url.searchParams.get("cursor") ? pages.older() : pages.first()),
    }));
    await screen.findByText("1 message");
    await userEvent.click(screen.getByRole("button", { name: "Load older messages" }));
    expect(await screen.findByText("2 messages")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load older messages" })).not.toBeInTheDocument();
    live = [msg({ id: "m3", subject: "Brand new", created_at: new Date(Date.now() + 5000).toISOString() }), msg({ id: "m1" })];
    FakeSocket.last.event({ kind: "message.sent", resource_type: "message" });
    expect((await screen.findAllByText("Brand new")).length).toBeGreaterThan(0);
    expect(within(screen.getByRole("list", { name: "Message history" })).getByText("Brand new")).toBeInTheDocument();
  });

  it("shows an error state and an empty state", async () => {
    await renderApp("/messages", withRoutes({ "GET /messages": () => status(500, { error: { code: "x", message: "kaput" } }) }));
    expect(await screen.findByRole("alert")).toHaveTextContent("kaput");
  });

  it("explains when nobody has talked yet", async () => {
    await renderApp("/messages", withRoutes({ "GET /messages": () => ({ items: [], next_cursor: null }) }));
    expect(await screen.findByText("No messages yet")).toBeInTheDocument();
  });
});

describe("Approvals", () => {
  it("shows pending requests with requester, action, risk and controls", async () => {
    await renderApp("/approvals", withRoutes({ "GET /approvals": ({ url }) => (url.searchParams.getAll("status").includes("pending") ? [approval()] : []) }));
    const card = await screen.findByTestId("approval-ap1");
    expect(within(card).getByText("git push force")).toBeInTheDocument();
    expect(within(card).getByText(/Requested by alpha/)).toBeInTheDocument();
    expect(within(card).getByText("high risk")).toBeInTheDocument();
    expect(within(card).getByText(/"branch": "main"/)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(within(card).getByRole("button", { name: "Reject" })).toBeEnabled();
  });

  it("approving calls the API and removes the card; the badge follows", async () => {
    let pending = [approval()];
    const { api } = await renderApp("/approvals", withRoutes({
      "GET /overview": () => ({ ...OVERVIEW, pending_approvals: pending.length }),
      "GET /approvals": ({ url }) => (url.searchParams.getAll("status").includes("pending") ? pending : []),
      "POST /approvals/ap1/approve": () => { pending = []; return approval({ status: "approved" }); },
    }));
    expect(await screen.findByTestId("approvals-badge")).toHaveTextContent("1");
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.queryByTestId("approval-ap1")).not.toBeInTheDocument());
    expect(api.count("POST", "/approvals/ap1/approve")).toBe(1);
    expect(await screen.findByText("Nothing needs your approval")).toBeInTheDocument();
  });

  it("rejecting calls the reject endpoint, and failures are reported", async () => {
    const { api } = await renderApp("/approvals", withRoutes({
      "GET /approvals": ({ url }) => (url.searchParams.getAll("status").includes("pending") ? [approval()] : []),
      "POST /approvals/ap1/reject": () => status(409, { error: { code: "invalid_transition", message: "Approval is already approved" } }),
    }));
    await userEvent.click(await screen.findByRole("button", { name: "Reject" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already approved");
    expect(api.count("POST", "/approvals/ap1/reject")).toBe(1);
    expect(screen.getByTestId("approval-ap1")).toBeInTheDocument();
  });

  it("new approval requests appear live", async () => {
    let pending: Approval[] = [];
    await renderApp("/approvals", withRoutes({ "GET /approvals": ({ url }) => (url.searchParams.getAll("status").includes("pending") ? pending : []) }));
    expect(await screen.findByText("Nothing needs your approval")).toBeInTheDocument();
    pending = [approval({ id: "ap2", action_type: "delete_branch" })];
    FakeSocket.last.event({ kind: "approval.requested", resource_type: "approval" });
    expect(await screen.findByTestId("approval-ap2")).toBeInTheDocument();
  });
});

describe("Activity", () => {
  it("filters and paginates the timeline", async () => {
    const calls: URLSearchParams[] = [];
    await renderApp("/activity", withRoutes({
      "GET /activity": ({ url }) => {
        calls.push(url.searchParams);
        if (url.searchParams.get("cursor")) return { items: [{ id: "x3", action: "agent.registered", actor_type: "user", actor_id: null, resource_type: "agent", resource_id: null, metadata: {}, created_at: NOW }], next_cursor: null };
        return { items: [{ id: "x1", action: "task.failed", actor_type: "agent", actor_id: "a1", resource_type: "task", resource_id: "t1", metadata: { reason: "tests red" }, created_at: NOW }], next_cursor: "c2" };
      },
    }));
    expect(await screen.findByText(/task · failed — tests red/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText(/agent · registered/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Messages" }));
    await waitFor(() => expect(calls.some((p) => p.get("resource_type") === "message")).toBe(true));
    await userEvent.click(screen.getByRole("tab", { name: "Errors" }));
    await waitFor(() => expect(calls.some((p) => p.get("action_prefix") === "task.failed")).toBe(true));
  });
});

describe("Connection state", () => {
  it("warns when the live connection drops and recovers with a refetch after reconnecting", async () => {
    let agents = [agent({ status: "idle" }), beta];
    await renderApp("/agents", withRoutes({ "GET /agents": () => agents }));
    expect(await screen.findByTestId("connection-badge")).toHaveAttribute("data-state", "open");
    expect(screen.queryByTestId("disconnected-banner")).not.toBeInTheDocument();

    FakeSocket.last.serverClose(1006);
    expect(await screen.findByTestId("disconnected-banner")).toHaveTextContent(/Live connection lost/);
    expect(screen.getByTestId("connection-badge")).toHaveAttribute("data-state", "reconnecting");

    // While disconnected the world changed; no event was received.
    agents = [agent({ status: "busy" }), beta];
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(1)); // client retries by itself
    FakeSocket.last.ready();
    await waitFor(() => expect(screen.queryByTestId("disconnected-banner")).not.toBeInTheDocument());
    await waitFor(() => expect(within(screen.getByTestId("agent-alpha")).getByText("busy")).toBeInTheDocument());
    expect(screen.getByTestId("connection-badge")).toHaveAttribute("data-state", "open");
  });

  it("tells the user when live updates are unavailable for the workspace", async () => {
    await renderApp("/agents", withRoutes({}), { connect: false });
    await waitFor(() => expect(FakeSocket.instances.length).toBe(1));
    FakeSocket.last.open();
    FakeSocket.last.serverClose(4403);
    expect(await screen.findByTestId("disconnected-banner")).toHaveTextContent(/Live updates are off/);
  });
});

describe("Projects and settings", () => {
  const projectRoutes: Record<string, Handler> = {
    "GET /projects/p1/members": () => [{ agent: agent(), permissions: { can_review: true } }],
    "GET /projects/p1/context": () => ({ project: { id: "p1", name: "HR system", description: null, repository_url: null }, sections: { architecture: [{ id: "m1", title: "Layers", content: "routes -> services", truncated: false, version: 2, updated_at: NOW }] }, approved_decisions: [], task_counts: {} }),
    "GET /projects/p1/decisions": () => [{ id: "d1", project_id: "p1", title: "Use Postgres", description: "ACID", rationale: null, status: "proposed", proposed_by_agent_id: "a1", approved_by_user_id: null, supersedes_id: null, created_at: NOW, decided_at: null }],
    "GET /workflows": () => ({ items: [] }),
  };

  it("shows participants, shared context and lets a human approve a decision", async () => {
    let approved = false;
    await renderApp("/projects/p1", withRoutes({
      ...projectRoutes,
      "POST /decisions/d1/approve": () => { approved = true; return {}; },
    }));
    expect(await screen.findByText("Participating agents")).toBeInTheDocument();
    expect(await screen.findByText("can review")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Context" }));
    expect(await screen.findByText("Layers")).toBeInTheDocument();
    expect(screen.getByText("routes -> services")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Decisions/ }));
    expect(await screen.findByText("Use Postgres")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(approved).toBe(true));
  });

  it("registers an agent and shows its one-time credential", async () => {
    let registered: any = null;
    await renderApp("/settings", withRoutes({
      ...projectRoutes,
      "POST /agents/register": ({ body }) => { registered = body; return { agent: agent({ id: "a9", name: body.name }), token: "cbat_secret_value_123" }; },
    }));
    const form = await screen.findByRole("form", { name: "Register agent" });
    await userEvent.type(within(form).getByLabelText("Agent name"), "gamma");
    await userEvent.type(within(form).getByLabelText(/Capabilities/), "python, react");
    await userEvent.click(within(form).getByRole("button", { name: "Register agent" }));
    const dialog = await screen.findByRole("dialog", { name: "Credential for gamma" });
    expect(within(dialog).getByLabelText("Agent token")).toHaveTextContent("cbat_secret_value_123");
    expect(registered).toMatchObject({ workspace_id: "ws-1", name: "gamma", capabilities: { python: true, react: true } });
    await userEvent.click(within(dialog).getByRole("button", { name: "I've saved it" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("asks for confirmation before revoking a credential", async () => {
    const { api } = await renderApp("/settings", withRoutes({
      ...projectRoutes,
      "POST /agents/a1/credentials/revoke": () => ({ revoked: 1 }),
    }));
    const row = (await screen.findAllByText("alpha")).map((n) => n.closest("li")).find(Boolean)!;
    await userEvent.click(within(row as HTMLElement).getByRole("button", { name: "Revoke" }));
    expect(api.count("POST", "/agents/a1/credentials/revoke")).toBe(0); // not yet
    const dialog = await screen.findByRole("dialog", { name: "Revoke credential?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(api.count("POST", "/agents/a1/credentials/revoke")).toBe(1));
    expect(await screen.findByRole("status")).toHaveTextContent(/credentials were revoked/);
  });

  it("asks for confirmation before deleting an agent", async () => {
    let list = [agent(), beta];
    const { api } = await renderApp("/settings", withRoutes({
      ...projectRoutes,
      "GET /agents": () => list,
      "DELETE /agents/a1": () => { list = [beta]; return status(204); },
    }));
    const row = (await screen.findAllByText("alpha")).map((n) => n.closest("li")).find(Boolean)!;
    await userEvent.click(within(row as HTMLElement).getByRole("button", { name: "Delete" }));
    expect(api.count("DELETE", "/agents/a1")).toBe(0);
    const dialog = await screen.findByRole("dialog", { name: "Delete agent?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(api.count("DELETE", "/agents/a1")).toBe(1));
    expect(await screen.findByRole("status")).toHaveTextContent(/alpha was deleted/);
  });
});
