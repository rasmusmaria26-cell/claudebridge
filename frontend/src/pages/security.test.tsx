import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderApp, type Handler } from "../test/harness";

const NOW = new Date().toISOString();
const XSS = `<img src=x onerror="window.__pwned = true">`;

const base: Record<string, Handler> = {
  "GET /overview": () => ({ agents: { total: 0, online: 0, busy: 0, idle: 0, error: 0, offline: 0 }, active_projects: 1, tasks_by_status: {}, running_tasks: 0, pending_approvals: 0, running_workflows: 0, messages_last_24h: 0 }),
  "GET /agents": () => [{ id: "a1", workspace_id: "ws-1", name: XSS, role: "dev", description: null, capabilities: {}, status: "online", last_seen_at: NOW, runner_version: null, runner_health: {}, current_task: null, commander_id: null }],
  "GET /projects": () => [{ id: "p1", workspace_id: "ws-1", name: XSS, description: XSS, repository_url: "javascript:alert(1)", status: "active", created_at: NOW }],
  "GET /messages": () => ({ items: [], next_cursor: null }),
  "GET /activity": () => ({ items: [], next_cursor: null }),
  "GET /approvals": () => [],
  "GET /projects/p1/members": () => [],
  "GET /projects/p1/context": () => ({ project: { id: "p1", name: "x", description: null, repository_url: null }, sections: { discovery: [{ id: "m1", title: XSS, content: XSS, truncated: false, version: 1, updated_at: NOW }] }, approved_decisions: [], task_counts: {} }),
  "GET /projects/p1/decisions": () => [{ id: "d1", project_id: "p1", title: XSS, description: XSS, rationale: null, status: "approved", proposed_by_agent_id: null, approved_by_user_id: null, supersedes_id: null, created_at: NOW, decided_at: NOW }],
  "GET /workflows": () => ({ items: [] }),
  "GET /tasks": () => ({
    items: [{ id: "t1", project_id: "p1", created_by_agent_id: null, created_by_user_id: null, assigned_agent_id: null, parent_task_id: null, title: XSS, description: XSS, acceptance_criteria: [XSS], priority: "normal", status: "pending", retry_count: 0, max_retries: 0, timeout_seconds: 60, max_turns: 1, max_budget_usd: null, dependencies: [], created_at: NOW, updated_at: NOW, started_at: null, completed_at: null }],
    next_cursor: null,
  }),
};

describe("hostile content from other participants", () => {
  it("is rendered as inert text on agents, tasks and project pages", async () => {
    (window as unknown as { __pwned?: boolean }).__pwned = undefined;

    const { unmount } = await renderApp("/agents", base);
    expect(await screen.findAllByText(XSS)).not.toHaveLength(0); // shown literally, as text
    expect(document.querySelector("img[onerror]")).toBeNull(); // never parsed into an element
    unmount();

    const tasks = await renderApp("/tasks", base);
    expect((await screen.findAllByText(XSS)).length).toBeGreaterThan(0);
    expect(document.querySelector("img[onerror]")).toBeNull();
    tasks.unmount();

    await renderApp("/projects/p1", base);
    await waitFor(() => expect(screen.getAllByText(XSS).length).toBeGreaterThan(2)); // title, description, memory, decision
    expect(document.querySelector("img[onerror]")).toBeNull();
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it("never turns a javascript: repository URL into a link", async () => {
    await renderApp("/projects/p1", base);
    const url = await screen.findByText("javascript:alert(1)");
    expect(url.tagName).toBe("SPAN"); // plain text, not <a href>
    expect(within(document.body).queryByRole("link", { name: /javascript:/ })).toBeNull();
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
  });
});
