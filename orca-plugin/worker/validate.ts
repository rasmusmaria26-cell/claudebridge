/** Strict input validation for panel requests. Every failure carries code "invalid_params". */

export class HandlerError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "HandlerError";
  }
}

export const invalid = (message: string): HandlerError => new HandlerError("invalid_params", message);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_TEXT = 2000;

export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

export function requireUuid(name: string, v: unknown): string {
  if (typeof v !== "string" || !UUID_RE.test(v)) throw invalid(`${name} must be a UUID`);
  return v.toLowerCase();
}

/** Input must be a plain object with only the listed keys. */
export function requireObject(v: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (v === undefined || v === null) v = {};
  if (typeof v !== "object" || Array.isArray(v)) throw invalid("input must be an object");
  for (const k of Object.keys(v as object)) if (!allowed.includes(k)) throw invalid(`unknown field ${k}`);
  return v as Record<string, unknown>;
}

export function requireString(name: string, v: unknown, max: number, min = 1): string {
  if (typeof v !== "string" || v.length < min || v.length > max) throw invalid(`${name} must be a string of ${min}-${max} characters`);
  return v;
}

export function requireBool(name: string, v: unknown): boolean {
  if (typeof v !== "boolean") throw invalid(`${name} must be a boolean`);
  return v;
}

export interface ReviewInput {
  taskId: string;
  action: "approve" | "reject";
  reason: string | undefined;
  override: boolean;
}

export function parseReviewInput(input: unknown): ReviewInput {
  const o = requireObject(input, ["taskId", "action", "reason", "override"]);
  const taskId = requireUuid("taskId", o.taskId);
  if (o.action !== "approve" && o.action !== "reject") throw invalid("action must be approve or reject");
  const reason = o.reason === undefined || o.reason === null ? undefined : requireString("reason", o.reason, MAX_TEXT, 0);
  const override = o.override === undefined ? false : requireBool("override", o.override);
  return { taskId, action: o.action, reason, override };
}

const PRIORITIES = new Set(["low", "normal", "high", "urgent"]);

export interface CreateTaskInput {
  project_id: string;
  title: string;
  description: string;
  priority: "low" | "normal" | "high" | "urgent";
  assigned_agent_id?: string;
  acceptance_criteria: string[];
}

export function parseCreateTaskInput(input: unknown): CreateTaskInput {
  const o = requireObject(input, ["projectId", "title", "description", "priority", "assignedAgentId", "acceptanceCriteria"]);
  const project_id = requireUuid("projectId", o.projectId);
  const title = requireString("title", o.title, 300, 1).trim();
  if (!title) throw invalid("title cannot be blank");
  const description = o.description === undefined || o.description === null ? "" : requireString("description", o.description, 10_000, 0);
  const priority = o.priority === undefined || o.priority === null || o.priority === "" ? "normal" : requireString("priority", o.priority, 16, 1);
  if (!PRIORITIES.has(priority)) throw invalid("priority must be low, normal, high, or urgent");
  const assigned_agent_id =
    o.assignedAgentId === undefined || o.assignedAgentId === null || o.assignedAgentId === ""
      ? undefined
      : requireUuid("assignedAgentId", o.assignedAgentId);
  let acceptance_criteria: string[] = [];
  if (o.acceptanceCriteria !== undefined && o.acceptanceCriteria !== null) {
    if (!Array.isArray(o.acceptanceCriteria) || o.acceptanceCriteria.length > 20) {
      throw invalid("acceptanceCriteria must be a list of at most 20 items");
    }
    acceptance_criteria = o.acceptanceCriteria.map((item, idx) => requireString(`acceptanceCriteria[${idx}]`, item, 500, 1).trim()).filter(Boolean);
  }
  return {
    project_id,
    title,
    description,
    priority: priority as CreateTaskInput["priority"],
    ...(assigned_agent_id ? { assigned_agent_id } : {}),
    acceptance_criteria,
  };
}

const EXECUTORS = new Set(["claude", "codex", "agy"]);

export interface CreateProjectInput {
  name: string;
  description?: string;
  repository_url?: string;
  orchestrator_agent_id?: string;
}

export function parseCreateProjectInput(input: unknown): CreateProjectInput {
  const o = requireObject(input, ["name", "description", "repositoryUrl", "orchestratorAgentId"]);
  const name = requireString("name", o.name, 160, 1).trim();
  if (!name) throw invalid("name cannot be blank");
  const description =
    o.description === undefined || o.description === null || o.description === ""
      ? undefined
      : requireString("description", o.description, 5000, 0).trim() || undefined;
  const repository_url =
    o.repositoryUrl === undefined || o.repositoryUrl === null || o.repositoryUrl === ""
      ? undefined
      : requireString("repositoryUrl", o.repositoryUrl, 500, 1).trim();
  const orchestrator_agent_id =
    o.orchestratorAgentId === undefined || o.orchestratorAgentId === null || o.orchestratorAgentId === ""
      ? undefined
      : requireUuid("orchestratorAgentId", o.orchestratorAgentId);
  return {
    name,
    ...(description ? { description } : {}),
    ...(repository_url ? { repository_url } : {}),
    ...(orchestrator_agent_id ? { orchestrator_agent_id } : {}),
  };
}

export interface SubagentSpecInput {
  executor: "claude" | "codex" | "agy";
  count: number;
  role: string;
  name_prefix?: string;
}

export interface ProvisionAgentsInput {
  projectId: string;
  orchestrator_agent_id: string;
  specs: SubagentSpecInput[];
}

export function parseProvisionAgentsInput(input: unknown): ProvisionAgentsInput {
  const o = requireObject(input, ["projectId", "orchestratorAgentId", "specs"]);
  const projectId = requireUuid("projectId", o.projectId);
  const orchestrator_agent_id = requireUuid("orchestratorAgentId", o.orchestratorAgentId);
  if (!Array.isArray(o.specs) || o.specs.length > 10) {
    throw invalid("specs must be a list of at most 10 items");
  }
  const specs: SubagentSpecInput[] = o.specs.map((item, idx) => {
    const s = requireObject(item, ["executor", "count", "role", "name_prefix"]);
    const executor = requireString(`specs[${idx}].executor`, s.executor, 16, 1);
    if (!EXECUTORS.has(executor)) throw invalid(`specs[${idx}].executor must be claude, codex, or agy`);
    const count = s.count === undefined ? 1 : Number(s.count);
    if (!Number.isInteger(count) || count < 1 || count > 10) {
      throw invalid(`specs[${idx}].count must be an integer between 1 and 10`);
    }
    const role = s.role === undefined || s.role === null || s.role === "" ? "developer" : requireString(`specs[${idx}].role`, s.role, 120, 1).trim();
    if (!role) throw invalid(`specs[${idx}].role cannot be blank`);
    const prefix =
      s.name_prefix === undefined || s.name_prefix === null || s.name_prefix === ""
        ? undefined
        : requireString(`specs[${idx}].name_prefix`, s.name_prefix, 80, 1).trim();
    return {
      executor: executor as SubagentSpecInput["executor"],
      count,
      role,
      ...(prefix ? { name_prefix: prefix } : {}),
    };
  });
  return { projectId, orchestrator_agent_id, specs };
}
