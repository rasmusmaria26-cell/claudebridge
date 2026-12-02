import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const API = "http://127.0.0.1:8011/api/v1";
const PASSWORD = "correct-horse-battery";
const SHOTS = process.env.SCREENSHOTS === "1";
const shot = (page: Page, name: string) => (SHOTS ? page.screenshot({ path: `test-results/shots/${name}.png`, fullPage: true }) : Promise.resolve(null));

async function signUp(page: Page, name: string) {
  const email = `e2e-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  return email;
}

async function registerAgent(page: Page, name: string): Promise<string> {
  await page.getByRole("link", { name: "Settings" }).click();
  const form = page.getByRole("form", { name: "Register agent" });
  await form.getByLabel("Agent name").fill(name);
  await form.getByLabel("Capabilities").fill("python, testing");
  await form.getByRole("button", { name: "Register agent" }).click();
  const dialog = page.getByRole("dialog", { name: `Credential for ${name}` });
  const token = (await dialog.getByLabel("Agent token").textContent())!.trim();
  expect(token).toMatch(/^cbat_/);
  await dialog.getByRole("button", { name: "I've saved it" }).click();
  await expect(dialog).toBeHidden();
  return token;
}

/** What an agent's runner/MCP client does: authenticate with its own credential. */
function asAgent(request: APIRequestContext, token: string) {
  const headers = { Authorization: `Bearer ${token}` };
  const call = async <T = any>(method: "get" | "post" | "patch", path: string, data?: unknown): Promise<T> => {
    const res = await request[method](`${API}${path}`, { headers, data });
    expect(res.ok(), `${method.toUpperCase()} ${path} -> ${res.status()} ${await res.text()}`).toBeTruthy();
    return (res.status() === 204 ? null : await res.json()) as T;
  };
  return {
    get: <T = any>(p: string) => call<T>("get", p),
    post: <T = any>(p: string, d?: unknown) => call<T>("post", p, d ?? {}),
    patch: <T = any>(p: string, d?: unknown) => call<T>("patch", p, d ?? {}),
  };
}

test("two agents collaborate while the dashboard follows along live", async ({ page, request }) => {
  await signUp(page, "E2E User");
  await expect(page.getByTestId("connection-badge")).toHaveAttribute("data-state", "open");

  // --- humans set things up in the UI -----------------------------------------------------
  const alphaToken = await registerAgent(page, "alpha");
  const betaToken = await registerAgent(page, "beta");

  await page.getByRole("link", { name: "Projects" }).click();
  await page.getByRole("button", { name: "New project" }).first().click();
  await page.getByRole("form", { name: "New project" }).getByLabel("Name").fill("Employee system");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: "Employee system" })).toBeVisible();
  for (const name of ["alpha", "beta"]) {
    await page.getByLabel("Agent to add").selectOption({ label: name });
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  }

  const alpha = asAgent(request, alphaToken);
  const beta = asAgent(request, betaToken);
  const agents = await alpha.get<{ id: string; name: string }[]>("/agents");
  const betaId = agents.find((a) => a.name === "beta")!.id;
  const [project] = await alpha.get<{ id: string }[]>("/projects");

  // --- agents come online: the Agents page updates without a reload -----------------------
  await page.getByRole("link", { name: "Agents" }).click();
  await expect(page.getByTestId("agent-alpha")).toContainText("offline");
  await alpha.post("/agents/heartbeat", { status: "idle", runner_version: "0.1.0", health: { runner_state: "idle" } });
  await expect(page.getByTestId("agent-alpha")).toContainText("idle");
  await expect(page.getByTestId("agent-alpha")).toContainText("python");
  await beta.post("/agents/heartbeat", { status: "online" });
  await expect(page.getByTestId("agent-beta")).not.toContainText("offline");
  await shot(page, "agents");

  // --- Alpha delegates, Beta works: the task board follows every step ----------------------
  await page.getByRole("link", { name: "Tasks" }).click();
  await expect(page.getByText("No tasks yet")).toBeVisible();
  const task = await alpha.post<{ id: string }>("/tasks", {
    project_id: project.id,
    title: "Build the login endpoint",
    description: "JWT based login",
    acceptance_criteria: ["returns a token", "rejects bad passwords"],
    assigned_agent_id: betaId,
  });
  const col = (name: string) => page.getByRole("region", { name: `${name} tasks` });
  await expect(col("Assigned").getByText("Build the login endpoint")).toBeVisible();

  await beta.post(`/tasks/${task.id}/accept`);
  await beta.patch(`/tasks/${task.id}/status`, { status: "running" });
  await expect(col("Running").getByText("Build the login endpoint")).toBeVisible();
  await beta.post(`/tasks/${task.id}/submit`, {
    summary: "Implemented login with 8 passing tests",
    branch: "agent/beta/login",
    commit_hash: "abc1234def56",
    tests: { passed: 8, failed: 0 },
  });
  await expect(col("Review").getByText("Build the login endpoint")).toBeVisible();
  await shot(page, "tasks-board");

  // The human reviews the evidence and approves in the UI.
  await col("Review").getByTestId("task-Build the login endpoint").click();
  const drawer = page.getByRole("dialog", { name: "Task" });
  await expect(drawer.getByText("Implemented login with 8 passing tests")).toBeVisible();
  await expect(drawer.getByText("agent/beta/login")).toBeVisible();
  await expect(drawer.getByText("returns a token")).toBeVisible();
  await shot(page, "task-drawer");
  await drawer.getByRole("button", { name: "Approve" }).click();
  await expect(col("Completed").getByText("Build the login endpoint")).toBeVisible();
  await page.keyboard.press("Escape");
  expect((await alpha.get<{ status: string }>(`/tasks/${task.id}`)).status).toBe("completed");

  // --- messages -----------------------------------------------------------------------------
  await alpha.post("/messages", { recipient_agent_id: betaId, subject: "Nice work", content: { text: "Merging now" }, message_type: "status_update" });
  await page.getByRole("link", { name: "Messages" }).click();
  await expect(page.getByRole("list", { name: "Conversations" }).getByText("alpha ↔ beta")).toBeVisible();
  const history = page.getByRole("list", { name: "Message history" });
  await expect(history.getByText("Nice work")).toBeVisible();
  const sent = history.getByRole("listitem").filter({ hasText: "Nice work" });
  await expect(sent.getByText("queued")).toBeVisible();
  const inbox = await beta.get<{ items: { id: string }[] }>("/messages/inbox");
  expect(inbox.items.length).toBeGreaterThan(0); // Beta receives it (and the task notifications)
  // Beta fetching its inbox flips the message to delivered, and the dashboard shows it live.
  await expect(sent.getByText("delivered")).toBeVisible();
  await shot(page, "messages");

  // --- approvals: an agent asks before doing something risky -------------------------------
  const ask = await alpha.post<{ id: string }>("/approvals", {
    action_type: "git_push_force",
    risk_level: "high",
    action_details: { branch: "main" },
  });
  await expect(page.getByTestId("approvals-badge")).toHaveText("1");
  await page.getByRole("link", { name: "Approvals" }).click();
  const card = page.getByTestId(`approval-${ask.id}`);
  await expect(card).toContainText("high risk");
  await expect(card).toContainText("Requested by alpha");
  await shot(page, "approvals");
  await card.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Nothing needs your approval")).toBeVisible();
  await expect(page.getByTestId("approvals-badge")).toBeHidden();
  expect((await alpha.get<{ status: string }>(`/approvals/${ask.id}`)).status).toBe("approved");

  // --- activity & overview reflect everything ----------------------------------------------
  await page.getByRole("link", { name: "Activity" }).click();
  await expect(page.getByRole("list", { name: "Activity timeline" }).getByText(/task · approved/)).toBeVisible();
  await page.getByRole("tab", { name: "Messages" }).click();
  await expect(page.getByRole("list", { name: "Activity timeline" }).getByText(/message · sent/).first()).toBeVisible();
  await page.getByRole("link", { name: "Overview" }).click();
  await expect(page.getByRole("link", { name: /Connected agents/ })).toContainText("2");
  await expect(page.getByRole("link", { name: /Active projects/ })).toContainText("1");
  await shot(page, "overview");

  // --- the session survives a reload, and signing out really signs out ---------------------
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).first().click();
  await expect(page.getByRole("form", { name: "Sign in" })).toBeVisible();
  await page.goto("/tasks");
  await expect(page).toHaveURL(/\/login$/);
});

test("a revoked agent credential stops working immediately", async ({ page, request }) => {
  await signUp(page, "Revoker");
  const token = await registerAgent(page, "temp-agent");
  const agent = asAgent(request, token);
  await agent.post("/agents/heartbeat", { status: "online" });
  const row = page.locator("li", { hasText: "temp-agent" }).filter({ has: page.getByRole("button", { name: "Revoke" }) });
  await row.getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("dialog", { name: "Revoke credential?" }).getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByRole("status")).toContainText("credentials were revoked");
  const res = await request.post(`${API}/agents/heartbeat`, { headers: { Authorization: `Bearer ${token}` }, data: {} });
  expect(res.status()).toBe(401);
});

test("the layout works on a phone: navigation reachable, no horizontal scroll", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await signUp(page, "Mobile");
  for (const name of ["Agents", "Tasks", "Messages", "Projects", "Approvals", "Activity", "Settings"]) {
    await page.getByRole("link", { name }).click();
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `horizontal overflow on ${name}`).toBeLessThanOrEqual(1);
  }
});
