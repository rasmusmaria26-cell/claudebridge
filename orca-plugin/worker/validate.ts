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

// ---- channels, groups and direct messages ----

export const MAX_MESSAGE_TEXT = 4000;
const MAX_CURSOR = 512;
const MAX_MEMBERS = 50;
const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

function optionalString(name: string, v: unknown, max: number, min = 0): string | undefined {
  return v === undefined || v === null || v === "" ? undefined : requireString(name, v, max, Math.max(min, 1));
}

function uuidList(name: string, v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_MEMBERS) throw invalid(`${name} must be a list of at most ${MAX_MEMBERS} ids`);
  return [...new Set(v.map((item, i) => requireUuid(`${name}[${i}]`, item)))];
}

export interface ChannelMessagesInput {
  channelId: string;
  cursor: string | undefined;
}

export function parseChannelMessagesInput(input: unknown): ChannelMessagesInput {
  const o = requireObject(input, ["channelId", "cursor"]);
  return { channelId: requireUuid("channelId", o.channelId), cursor: optionalString("cursor", o.cursor, MAX_CURSOR) };
}

export interface CreateChannelInput {
  name: string;
  kind: "channel" | "group";
  description?: string;
  project_id?: string;
  member_user_ids: string[];
  member_agent_ids: string[];
}

export function parseCreateChannelInput(input: unknown): CreateChannelInput {
  const o = requireObject(input, ["name", "kind", "description", "projectId", "memberUserIds", "memberAgentIds"]);
  const name = requireString("name", o.name, 40);
  if (!CHANNEL_NAME_RE.test(name)) throw invalid("name must be lower-case letters, digits, - or _ (1-40 characters, starting with a letter or digit)");
  if (o.kind !== "channel" && o.kind !== "group") throw invalid("kind must be channel or group");
  const description = optionalString("description", o.description, 500)?.trim();
  const project_id = o.projectId === undefined || o.projectId === null || o.projectId === "" ? undefined : requireUuid("projectId", o.projectId);
  return {
    name,
    kind: o.kind,
    ...(description ? { description } : {}),
    ...(project_id ? { project_id } : {}),
    member_user_ids: uuidList("memberUserIds", o.memberUserIds),
    member_agent_ids: uuidList("memberAgentIds", o.memberAgentIds),
  };
}

export type OpenDmInput = { user_id: string } | { agent_id: string };

export function parseOpenDmInput(input: unknown): OpenDmInput {
  const o = requireObject(input, ["userId", "agentId"]);
  const hasUser = o.userId !== undefined && o.userId !== null && o.userId !== "";
  const hasAgent = o.agentId !== undefined && o.agentId !== null && o.agentId !== "";
  if (hasUser === hasAgent) throw invalid("give exactly one of userId or agentId");
  return hasUser ? { user_id: requireUuid("userId", o.userId) } : { agent_id: requireUuid("agentId", o.agentId) };
}

export interface SendChannelMessageInput {
  channelId: string;
  text: string;
  in_reply_to_id?: string;
  idempotency_key: string;
}

export function parseSendChannelMessageInput(input: unknown): SendChannelMessageInput {
  const o = requireObject(input, ["channelId", "text", "inReplyToId", "idempotencyKey"]);
  const channelId = requireUuid("channelId", o.channelId);
  const text = requireString("text", o.text, MAX_MESSAGE_TEXT, 1);
  if (!text.trim()) throw invalid("text cannot be blank");
  const in_reply_to_id = o.inReplyToId === undefined || o.inReplyToId === null || o.inReplyToId === "" ? undefined : requireUuid("inReplyToId", o.inReplyToId);
  if (typeof o.idempotencyKey !== "string" || !IDEMPOTENCY_KEY_RE.test(o.idempotencyKey)) {
    throw invalid("idempotencyKey must be 8-128 characters of letters, digits, - or _");
  }
  return { channelId, text, ...(in_reply_to_id ? { in_reply_to_id } : {}), idempotency_key: o.idempotencyKey };
}

export function parseMarkChannelReadInput(input: unknown): { channelId: string } {
  const o = requireObject(input, ["channelId"]);
  return { channelId: requireUuid("channelId", o.channelId) };
}
