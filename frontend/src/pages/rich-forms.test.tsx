import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderApp, status, type Handler } from "../test/harness";
import type { Agent, Decision, Task } from "../types/api";

const NOW = new Date().toISOString();

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: "a1", workspace_id: "ws-1", name: "alpha", role: "backend", description: null,
  capabilities: {}, status: "online", last_seen_at: NOW, runner_version: "0.1.0",
  runner_health: {}, current_task: null, ...over,
});
const beta = agent({ id: "a2", name: "beta", role: "frontend", status: "offline", last_seen_at: null });

const task = (over: Partial<Task> = {}): Task => ({
  id: "t1", project_id: "p1", created_by_agent_id: "a1", created_by_user_id: null, assigned_agent_id: "a2",
  parent_task_id: null, title: "Build login", description: "", acceptance_criteria: [],
  priority: "normal", status: "pending", retry_count: 0, max_retries: 0, timeout_seconds: 1800, max_turns: 20,
  max_budget_usd: null, dependencies: [], created_at: NOW, updated_at: NOW, started_at: null, completed_at: null, ...over,
});

const decision = (over: Partial<Decision> = {}): Decision => ({
  id: "d1", project_id: "p1", title: "Use Postgres", description: "ACID", rationale: null, status: "approved",
  proposed_by_agent_id: "a1", approved_by_user_id: "u1", supersedes_id: null, created_at: NOW, decided_at: NOW, ...over,
});

const PROJECT = { id: "p1", workspace_id: "ws-1", name: "HR system", description: null, repository_url: null, status: "active", created_at: NOW };

const base: Record<string, Handler> = {
  "GET /overview": () => ({ agents: { total: 2, online: 1, busy: 0, idle: 0, error: 0, offline: 1 }, active_projects: 1, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }),
  "GET /agents": () => [agent(), beta],
  "GET /projects": () => [PROJECT],
  "GET /messages": () => ({ items: [], next_cursor: null }),
  "GET /activity": () => ({ items: [], next_cursor: null }),
  "GET /tasks": () => ({ items: [], next_cursor: null }),
  "GET /approvals": () => [],
};
const withRoutes = (r: Record<string, Handler>) => ({ ...base, ...r });

const projectPage: Record<string, Handler> = {
  "GET /projects/p1/members": () => [],
  "GET /projects/p1/context": () => ({ project: { id: "p1", name: "HR system", description: null, repository_url: null }, sections: {}, approved_decisions: [], task_counts: {} }),
  "GET /projects/p1/decisions": () => [decision()],
  "GET /workflows": () => ({ items: [] }),
};

const bodies = (api: { calls: { method: string; path: string; body: any }[] }, method: string, path: string) =>
  api.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);

async function openNewProject() {
  await userEvent.click((await screen.findAllByRole("button", { name: "New project" }))[0]);
  return await screen.findByRole("form", { name: "New project" });
}

describe("New project modal", () => {
  it("still creates a plain project with just the original fields", async () => {
    const { api } = await renderApp("/projects", withRoutes({
      ...projectPage,
      "POST /projects": ({ body }) => ({ ...PROJECT, id: "p2", name: body.name }),
    }));
    const form = await openNewProject();
    await userEvent.type(within(form).getByLabelText("Name"), "Payroll");
    await userEvent.type(within(form).getByLabelText("Description"), "Monthly runs");
    await userEvent.type(within(form).getByLabelText("Repository URL"), "https://github.com/acme/payroll");
    await userEvent.click(within(form).getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(api.count("POST", "/projects")).toBe(1));
    expect(bodies(api, "POST", "/projects")[0]).toEqual({ workspace_id: "ws-1", name: "Payroll", description: "Monthly runs", repository_url: "https://github.com/acme/payroll" });
    expect(api.count("POST", "/memory")).toBe(0);
    expect(api.calls.filter((c) => c.path.endsWith("/agents") && c.method === "POST")).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole("form", { name: "New project" })).not.toBeInTheDocument());
  });

  it("adds the chosen agents with review roles and seeds the project brief into shared memory", async () => {
    const { api } = await renderApp("/projects", withRoutes({
      ...projectPage,
      "POST /projects": ({ body }) => ({ ...PROJECT, id: "p2", name: body.name }),
      "POST /projects/p2/agents": () => status(204),
      "POST /memory": ({ body }) => ({ id: "m1", ...body, version: 1 }),
      "GET /projects/p2/members": () => [],
      "GET /projects/p2/context": () => ({ project: { id: "p2", name: "Payroll", description: null, repository_url: null }, sections: {}, approved_decisions: [], task_counts: {} }),
      "GET /projects/p2/decisions": () => [],
    }));
    const form = await openNewProject();
    await userEvent.type(within(form).getByLabelText("Name"), "Payroll");

    // Can review is only available once the agent is selected.
    const reviewAlpha = await within(form).findByLabelText("alpha can review");
    expect(reviewAlpha).toBeDisabled();
    await userEvent.click(within(form).getByLabelText("Add alpha"));
    expect(reviewAlpha).toBeEnabled();
    await userEvent.click(reviewAlpha);
    await userEvent.click(within(form).getByLabelText("Add beta"));

    await userEvent.type(within(form).getByLabelText("Project context / requirements"), "Monthly payroll for 200 staff");
    await userEvent.type(within(form).getByLabelText("Architecture / constraints"), "Must run on Postgres 16");
    await userEvent.click(within(form).getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(api.count("POST", "/memory")).toBe(2));
    expect(bodies(api, "POST", "/projects/p2/agents")).toEqual([
      { agent_id: "a1", permissions: { can_review: true } },
      { agent_id: "a2", permissions: {} },
    ]);
    expect(bodies(api, "POST", "/memory")).toEqual([
      { project_id: "p2", category: "project_context", title: "Project context and requirements", content: "Monthly payroll for 200 staff" },
      { project_id: "p2", category: "architecture", title: "Architecture and constraints", content: "Must run on Postgres 16" },
    ]);
    await waitFor(() => expect(screen.queryByRole("form", { name: "New project" })).not.toBeInTheDocument());
  });

  it("keeps the created project and reports follow-up failures instead of losing it", async () => {
    const { api } = await renderApp("/projects", withRoutes({
      ...projectPage,
      "POST /projects": ({ body }) => ({ ...PROJECT, id: "p2", name: body.name }),
      "POST /projects/p2/agents": () => status(403, { error: { code: "forbidden", message: "not allowed" } }),
      "POST /memory": ({ body }) => (body.category === "architecture" ? status(422, { error: { code: "secret_detected", message: "looks like a credential" } }) : { id: "m1" }),
      "GET /projects/p2/members": () => [],
      "GET /projects/p2/context": () => ({ project: { id: "p2", name: "Payroll", description: null, repository_url: null }, sections: {}, approved_decisions: [], task_counts: {} }),
      "GET /projects/p2/decisions": () => [],
    }));
    const form = await openNewProject();
    await userEvent.type(within(form).getByLabelText("Name"), "Payroll");
    await userEvent.click(await within(form).findByLabelText("Add alpha"));
    await userEvent.type(within(form).getByLabelText("Project context / requirements"), "context ok");
    await userEvent.type(within(form).getByLabelText("Architecture / constraints"), "password=hunter2");
    await userEvent.click(within(form).getByRole("button", { name: "Create project" }));

    const alert = await within(form).findByRole("alert");
    expect(alert).toHaveTextContent('Project "Payroll" was created');
    expect(alert).toHaveTextContent("add agent alpha (not allowed)");
    expect(alert).toHaveTextContent('save "Architecture and constraints" (looks like a credential)');
    expect(alert).not.toHaveTextContent("Project context and requirements"); // that one succeeded

    // The project exists once; the form cannot be submitted again, only closed.
    expect(api.count("POST", "/projects")).toBe(1);
    expect(within(form).queryByRole("button", { name: "Create project" })).not.toBeInTheDocument();
    await userEvent.click(within(form).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("form", { name: "New project" })).not.toBeInTheDocument());
    expect(api.count("POST", "/projects")).toBe(1);
  });

  it("shows a creation error without any follow-up calls", async () => {
    const { api } = await renderApp("/projects", withRoutes({
      ...projectPage,
      "POST /projects": () => status(422, { error: { code: "validation_error", message: "repository_url must be an http(s), ssh or git@host:path URL" } }),
    }));
    const form = await openNewProject();
    await userEvent.type(within(form).getByLabelText("Name"), "Payroll");
    await userEvent.type(within(form).getByLabelText("Project context / requirements"), "context");
    await userEvent.click(within(form).getByRole("button", { name: "Create project" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("repository_url must be");
    expect(api.count("POST", "/memory")).toBe(0);
    expect(within(form).getByRole("button", { name: "Create project" })).toBeEnabled(); // can fix and retry
  });
});

describe("Project shared context and decisions", () => {
  it("adds a context entry with a category, content and JSON metadata", async () => {
    let contextCalls = 0;
    const { api } = await renderApp("/projects/p1", withRoutes({
      ...projectPage,
      "GET /projects/p1/context": () => { contextCalls += 1; return projectPage["GET /projects/p1/context"]({} as never); },
      "POST /memory": ({ body }) => ({ id: "m9", ...body, version: 1 }),
    }));
    await userEvent.click(await screen.findByRole("button", { name: "Add context" }));
    const form = await screen.findByRole("form", { name: "Add context" });

    const category = within(form).getByLabelText("Category") as HTMLSelectElement;
    const values = Array.from(category.options).map((o) => o.value);
    expect(values).toEqual(["project_context", "architecture", "discovery", "task_finding", "lesson_learned"]);
    expect(values).not.toContain("technical_decision"); // decisions have their own endpoint

    await userEvent.selectOptions(category, "lesson_learned");
    await userEvent.type(within(form).getByLabelText("Title"), "Retry flaky imports");
    await userEvent.type(within(form).getByLabelText("Content"), "Wrap the importer in a retry.");
    await userEvent.click(within(form).getByLabelText(/Metadata/));
    await userEvent.paste('{"source": "retro"}');
    const before = contextCalls;
    await userEvent.click(within(form).getByRole("button", { name: "Save context" }));
    await waitFor(() => expect(api.count("POST", "/memory")).toBe(1));
    expect(bodies(api, "POST", "/memory")[0]).toEqual({
      project_id: "p1", category: "lesson_learned", title: "Retry flaky imports", content: "Wrap the importer in a retry.", metadata: { source: "retro" },
    });
    await waitFor(() => expect(screen.queryByRole("form", { name: "Add context" })).not.toBeInTheDocument());
    await waitFor(() => expect(contextCalls).toBeGreaterThan(before)); // context refreshed
  });

  it("rejects invalid metadata locally and omits metadata when blank", async () => {
    const { api } = await renderApp("/projects/p1", withRoutes({
      ...projectPage,
      "POST /memory": ({ body }) => ({ id: "m9", ...body }),
    }));
    await userEvent.click(await screen.findByRole("button", { name: "Add context" }));
    const form = await screen.findByRole("form", { name: "Add context" });
    await userEvent.type(within(form).getByLabelText("Title"), "T");
    await userEvent.type(within(form).getByLabelText("Content"), "C");
    await userEvent.click(within(form).getByLabelText(/Metadata/));
    await userEvent.paste("not json");
    await userEvent.click(within(form).getByRole("button", { name: "Save context" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("valid JSON");
    expect(api.count("POST", "/memory")).toBe(0);

    await userEvent.clear(within(form).getByLabelText(/Metadata/));
    await userEvent.click(within(form).getByLabelText(/Metadata/));
    await userEvent.paste("[1, 2]");
    await userEvent.click(within(form).getByRole("button", { name: "Save context" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("JSON object");
    expect(api.count("POST", "/memory")).toBe(0);

    await userEvent.clear(within(form).getByLabelText(/Metadata/));
    await userEvent.click(within(form).getByRole("button", { name: "Save context" }));
    await waitFor(() => expect(api.count("POST", "/memory")).toBe(1));
    expect(bodies(api, "POST", "/memory")[0]).toEqual({ project_id: "p1", category: "project_context", title: "T", content: "C" });
  });

  it("shows a server rejection (for example a detected secret) and keeps the form open", async () => {
    await renderApp("/projects/p1", withRoutes({
      ...projectPage,
      "POST /memory": () => status(400, { error: { code: "secret_detected", message: "Content looks like it contains a credential" } }),
    }));
    await userEvent.click(await screen.findByRole("button", { name: "Add context" }));
    const form = await screen.findByRole("form", { name: "Add context" });
    await userEvent.type(within(form).getByLabelText("Title"), "T");
    await userEvent.type(within(form).getByLabelText("Content"), "password=abc");
    await userEvent.click(within(form).getByRole("button", { name: "Save context" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("looks like it contains a credential");
    expect(screen.getByRole("form", { name: "Add context" })).toBeInTheDocument();
  });

  it("proposes a decision with a rationale and the decision it replaces", async () => {
    let listCalls = 0;
    const { api } = await renderApp("/projects/p1", withRoutes({
      ...projectPage,
      "GET /projects/p1/decisions": () => { listCalls += 1; return [decision(), decision({ id: "d2", title: "Draft idea", status: "proposed" })]; },
      "POST /projects/p1/decisions": ({ body }) => decision({ id: "d3", ...body, status: "proposed" }),
    }));
    await userEvent.click(await screen.findByRole("button", { name: "Propose decision" }));
    const form = await screen.findByRole("form", { name: "Propose decision" });

    const replaces = within(form).getByLabelText(/Replaces/) as HTMLSelectElement;
    const labels = Array.from(replaces.options).map((o) => o.text);
    expect(labels).toEqual(["Nothing", "Use Postgres"]); // only approved decisions can be replaced

    await userEvent.type(within(form).getByLabelText("Title"), "Use Postgres 16");
    await userEvent.type(within(form).getByLabelText("Description"), "Upgrade the database major version");
    await userEvent.type(within(form).getByLabelText(/Rationale/), "Better partitioning");
    await userEvent.selectOptions(replaces, "d1");
    const before = listCalls;
    await userEvent.click(within(form).getByRole("button", { name: "Propose decision" }));
    await waitFor(() => expect(api.count("POST", "/projects/p1/decisions")).toBe(1));
    expect(bodies(api, "POST", "/projects/p1/decisions")[0]).toEqual({
      title: "Use Postgres 16", description: "Upgrade the database major version", rationale: "Better partitioning", supersedes_id: "d1",
    });
    await waitFor(() => expect(screen.queryByRole("form", { name: "Propose decision" })).not.toBeInTheDocument());
    await waitFor(() => expect(listCalls).toBeGreaterThan(before));
  });

  it("proposes a minimal decision without optional fields", async () => {
    const { api } = await renderApp("/projects/p1", withRoutes({
      ...projectPage,
      "GET /projects/p1/decisions": () => [],
      "POST /projects/p1/decisions": ({ body }) => decision({ id: "d3", ...body, status: "proposed" }),
    }));
    await userEvent.click(await screen.findByRole("button", { name: "Propose decision" }));
    const form = await screen.findByRole("form", { name: "Propose decision" });
    expect(within(form).queryByLabelText(/Replaces/)).not.toBeInTheDocument(); // nothing approved yet
    await userEvent.type(within(form).getByLabelText("Title"), "Use Redis");
    await userEvent.type(within(form).getByLabelText("Description"), "For sessions");
    await userEvent.click(within(form).getByRole("button", { name: "Propose decision" }));
    await waitFor(() => expect(api.count("POST", "/projects/p1/decisions")).toBe(1));
    expect(bodies(api, "POST", "/projects/p1/decisions")[0]).toEqual({ title: "Use Redis", description: "For sessions" });
  });
});

describe("New task modal", () => {
  async function openNewTask() {
    await userEvent.click((await screen.findAllByRole("button", { name: "New task" }))[0]);
    return await screen.findByRole("form", { name: "New task" });
  }

  it("keeps a simple task payload free of guardrail fields", async () => {
    const { api } = await renderApp("/tasks", withRoutes({ "POST /tasks": ({ body }) => task({ id: "t9", title: body.title }) }));
    const form = await openNewTask();
    await userEvent.type(within(form).getByLabelText("Title"), "Ship it");
    await userEvent.click(within(form).getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(api.count("POST", "/tasks")).toBe(1));
    expect(bodies(api, "POST", "/tasks")[0]).toEqual({ project_id: "p1", title: "Ship it", description: "", priority: "normal" });
  });

  it("sends acceptance criteria, dependencies, a parent task and execution limits", async () => {
    const { api } = await renderApp("/tasks", withRoutes({
      "GET /tasks": () => ({ items: [task(), task({ id: "t2", title: "Write schema" })], next_cursor: null }),
      "POST /tasks": ({ body }) => task({ id: "t9", title: body.title }),
    }));
    const form = await openNewTask();
    await userEvent.type(within(form).getByLabelText("Title"), "Ship it");
    await userEvent.type(within(form).getByLabelText("Acceptance criteria"), "pytest passes{enter}  README updated  {enter}{enter}no secrets");
    await userEvent.selectOptions(within(form).getByLabelText(/Assign to/), "a2");
    await userEvent.selectOptions(within(form).getByLabelText("Priority"), "high");

    await userEvent.click(await within(form).findByLabelText("Depends on Build login"));
    await userEvent.click(within(form).getByLabelText("Depends on Write schema"));
    await userEvent.selectOptions(within(form).getByLabelText(/Parent task/), "t1");

    await userEvent.click(within(form).getByText(/Limits & guardrails/));
    expect(within(form).getByLabelText(/Timeout/)).toHaveValue(30);
    expect(within(form).getByLabelText("Max turns")).toHaveValue(20);
    expect(within(form).getByLabelText("Max retries")).toHaveValue(0);
    await userEvent.clear(within(form).getByLabelText(/Timeout/));
    await userEvent.type(within(form).getByLabelText(/Timeout/), "45");
    await userEvent.clear(within(form).getByLabelText("Max turns"));
    await userEvent.type(within(form).getByLabelText("Max turns"), "80");
    await userEvent.type(within(form).getByLabelText(/Max budget/), "12.5");
    await userEvent.clear(within(form).getByLabelText("Max retries"));
    await userEvent.type(within(form).getByLabelText("Max retries"), "2");
    await userEvent.click(within(form).getByRole("button", { name: "Create task" }));

    await waitFor(() => expect(api.count("POST", "/tasks")).toBe(1));
    expect(bodies(api, "POST", "/tasks")[0]).toEqual({
      project_id: "p1",
      title: "Ship it",
      description: "",
      priority: "high",
      assigned_agent_id: "a2",
      acceptance_criteria: ["pytest passes", "README updated", "no secrets"],
      dependencies: ["t1", "t2"],
      parent_task_id: "t1",
      timeout_seconds: 2700,
      max_turns: 80,
      max_budget_usd: 12.5,
      max_retries: 2,
    });
    await waitFor(() => expect(screen.queryByRole("form", { name: "New task" })).not.toBeInTheDocument());
  });

  it.each([
    ["Max turns", "500", /Max turns must be a whole number from 1 to 200/],
    ["Max retries", "11", /Max retries must be a whole number from 0 to 10/],
    ["Timeout (minutes)", "2000", /Timeout \(minutes\) must be a whole number from 1 to 1440/],
    ["Max budget (USD)", "1.234", /Max budget must be an amount from 0 to 10000 with at most 2 decimals/],
  ])("blocks out-of-range %s locally (%s)", async (label, value, message) => {
    const { api } = await renderApp("/tasks", withRoutes({ "POST /tasks": () => task() }));
    const form = await openNewTask();
    await userEvent.type(within(form).getByLabelText("Title"), "Ship it");
    await userEvent.click(within(form).getByText(/Limits & guardrails/));
    const input = within(form).getByLabelText(new RegExp(label.replace(/[()]/g, "\\$&")));
    await userEvent.clear(input);
    await userEvent.type(input, value);
    // Skip the browser's own range check so the app-level message is what the user sees.
    (form as HTMLFormElement).noValidate = true;
    await userEvent.click(within(form).getByRole("button", { name: "Create task" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent(message);
    expect(api.count("POST", "/tasks")).toBe(0);
  });

  it("clears dependency choices when the project changes", async () => {
    const projects = [PROJECT, { ...PROJECT, id: "p2", name: "Payroll" }];
    await renderApp("/tasks", withRoutes({
      "GET /projects": () => projects,
      "GET /tasks": ({ url }) => ({ items: url.searchParams.get("project_id") === "p2" ? [task({ id: "t7", project_id: "p2", title: "Other" })] : [task()], next_cursor: null }),
    }));
    const form = await openNewTask();
    await userEvent.click(await within(form).findByLabelText("Depends on Build login"));
    await userEvent.selectOptions(within(form).getByLabelText("Project"), "p2");
    expect(await within(form).findByLabelText("Depends on Other")).not.toBeChecked();
    expect(within(form).queryByLabelText("Depends on Build login")).not.toBeInTheDocument();
  });
});

describe("Register agent form", () => {
  it("sends the optional description with the agent", async () => {
    const { api } = await renderApp("/settings", withRoutes({
      "POST /agents/register": ({ body }) => ({ agent: agent({ id: "a9", name: body.name }), token: "cbat_secret_value_123" }),
    }));
    const form = await screen.findByRole("form", { name: "Register agent" });
    await userEvent.type(within(form).getByLabelText("Agent name"), "gamma");
    await userEvent.type(within(form).getByLabelText("Description"), "  Owns billing; only touches api/  ");
    await userEvent.click(within(form).getByRole("button", { name: "Register agent" }));
    await screen.findByRole("dialog", { name: "Credential for gamma" });
    expect(bodies(api, "POST", "/agents/register")[0]).toEqual({
      workspace_id: "ws-1", name: "gamma", role: "developer", capabilities: {}, description: "Owns billing; only touches api/",
    });
  });

  it("omits a blank description", async () => {
    const { api } = await renderApp("/settings", withRoutes({
      "POST /agents/register": ({ body }) => ({ agent: agent({ id: "a9", name: body.name }), token: "cbat_secret_value_123" }),
    }));
    const form = await screen.findByRole("form", { name: "Register agent" });
    await userEvent.type(within(form).getByLabelText("Agent name"), "gamma");
    await userEvent.type(within(form).getByLabelText("Description"), "   ");
    await userEvent.click(within(form).getByRole("button", { name: "Register agent" }));
    await screen.findByRole("dialog", { name: "Credential for gamma" });
    expect(bodies(api, "POST", "/agents/register")[0]).not.toHaveProperty("description");
  });
});
