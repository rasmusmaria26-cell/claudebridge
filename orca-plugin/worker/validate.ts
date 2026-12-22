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

function optionalUuid(name: string, v: unknown): string | undefined {
  return v === undefined || v === null || v === "" ? undefined : requireUuid(name, v);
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

export interface Snippet {
  file_path: string;
  start_line?: number;
  end_line?: number;
  language?: string;
  code: string;
}

export interface SendChannelMessageInput {
  channelId: string;
  text: string;
  snippet?: Snippet;
  in_reply_to_id?: string;
  idempotency_key: string;
}

export const MAX_SNIPPET_CODE = 8000;
export const MAX_FILE_PATH = 500;
const LANGUAGE_RE = /^[A-Za-z0-9_+#.-]{1,32}$/;
const MAX_LINE = 10_000_000;

function lineNumber(name: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_LINE) throw invalid(`${name} must be a whole number of 1 or more`);
  return v;
}

/** A code snippet attached to a message; `null`/`undefined` means none. */
export function parseSnippet(v: unknown): Snippet | undefined {
  if (v === undefined || v === null) return undefined;
  const o = requireObject(v, ["file_path", "start_line", "end_line", "language", "code"]);
  const file_path = requireString("snippet.file_path", o.file_path, MAX_FILE_PATH, 1);
  if (/[\u0000-\u001f\u007f]/.test(file_path)) throw invalid("snippet.file_path contains control characters");
  const code = requireString("snippet.code", o.code, MAX_SNIPPET_CODE, 1);
  const out: Snippet = { file_path, code };
  if (o.start_line !== undefined && o.start_line !== null) out.start_line = lineNumber("snippet.start_line", o.start_line);
  if (o.end_line !== undefined && o.end_line !== null) {
    out.end_line = lineNumber("snippet.end_line", o.end_line);
    if (out.start_line === undefined) throw invalid("snippet.end_line needs snippet.start_line");
    if (out.end_line < out.start_line) throw invalid("snippet.end_line cannot be before snippet.start_line");
  }
  if (o.language !== undefined && o.language !== null && o.language !== "") {
    if (typeof o.language !== "string" || !LANGUAGE_RE.test(o.language)) throw invalid("snippet.language is not valid");
    out.language = o.language;
  }
  return out;
}

export function parseSendChannelMessageInput(input: unknown): SendChannelMessageInput {
  const o = requireObject(input, ["channelId", "text", "snippet", "inReplyToId", "idempotencyKey"]);
  const channelId = requireUuid("channelId", o.channelId);
  const snippet = parseSnippet(o.snippet);
  const text = snippet && o.text === "" ? "" : requireString("text", o.text, MAX_MESSAGE_TEXT, 1);
  if (!snippet && !text.trim()) throw invalid("text cannot be blank");
  const in_reply_to_id = o.inReplyToId === undefined || o.inReplyToId === null || o.inReplyToId === "" ? undefined : requireUuid("inReplyToId", o.inReplyToId);
  if (typeof o.idempotencyKey !== "string" || !IDEMPOTENCY_KEY_RE.test(o.idempotencyKey)) {
    throw invalid("idempotencyKey must be 8-128 characters of letters, digits, - or _");
  }
  return { channelId, text, ...(snippet ? { snippet } : {}), ...(in_reply_to_id ? { in_reply_to_id } : {}), idempotency_key: o.idempotencyKey };
}

export function parseMarkChannelReadInput(input: unknown): { channelId: string } {
  const o = requireObject(input, ["channelId"]);
  return { channelId: requireUuid("channelId", o.channelId) };
}

// ---- typing, reminders, scheduled messages, open file ----

export const TYPING_STATES = ["typing", "processing", "stopped"] as const;
export const REMINDER_TYPES = ["channel_message", "task", "approval"] as const;
export const REMINDER_STATUSES = ["pending", "fired", "dismissed", "active"] as const;
const MAX_NOTE = 200;
const MAX_AHEAD_MS = 366 * 24 * 3600 * 1000;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

/** An ISO-8601 timestamp with an explicit offset, in the future (with a small clock allowance) and within a year. */
export function requireFutureTime(name: string, v: unknown, now: number = Date.now()): string {
  if (typeof v !== "string" || v.length > 40 || !ISO_RE.test(v)) throw invalid(`${name} must be an ISO date-time with a time zone`);
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) throw invalid(`${name} is not a valid date`);
  if (ms <= now - 30_000) throw invalid(`${name} must be in the future`);
  if (ms > now + MAX_AHEAD_MS) throw invalid(`${name} must be within a year`);
  return new Date(ms).toISOString();
}

export function parseSetTypingInput(input: unknown): { channelId: string; state: (typeof TYPING_STATES)[number] } {
  const o = requireObject(input, ["channelId", "state"]);
  if (typeof o.state !== "string" || !(TYPING_STATES as readonly string[]).includes(o.state)) throw invalid("state must be typing, processing or stopped");
  return { channelId: requireUuid("channelId", o.channelId), state: o.state as (typeof TYPING_STATES)[number] };
}

export const VIEWING_STATES = ["viewing", "left"] as const;

export function parseSetViewingInput(input: unknown): { channelId: string; state: (typeof VIEWING_STATES)[number] } {
  const o = requireObject(input, ["channelId", "state"]);
  if (typeof o.state !== "string" || !(VIEWING_STATES as readonly string[]).includes(o.state)) throw invalid("state must be viewing or left");
  return { channelId: requireUuid("channelId", o.channelId), state: o.state as (typeof VIEWING_STATES)[number] };
}

export interface CreateReminderInput {
  resource_type: (typeof REMINDER_TYPES)[number];
  resource_id: string;
  channel_id?: string;
  note?: string;
  remind_at: string;
}

export function parseCreateReminderInput(input: unknown, now?: number): CreateReminderInput {
  const o = requireObject(input, ["resourceType", "resourceId", "channelId", "note", "remindAt"]);
  if (typeof o.resourceType !== "string" || !(REMINDER_TYPES as readonly string[]).includes(o.resourceType)) {
    throw invalid("resourceType must be channel_message, task or approval");
  }
  const resource_type = o.resourceType as CreateReminderInput["resource_type"];
  const hasChannel = o.channelId !== undefined && o.channelId !== null && o.channelId !== "";
  if (resource_type === "channel_message" && !hasChannel) throw invalid("channelId is required for a message reminder");
  const note = optionalString("note", o.note, MAX_NOTE)?.trim();
  return {
    resource_type,
    resource_id: requireUuid("resourceId", o.resourceId),
    ...(hasChannel ? { channel_id: requireUuid("channelId", o.channelId) } : {}),
    ...(note ? { note } : {}),
    remind_at: requireFutureTime("remindAt", o.remindAt, now),
  };
}

export function parseRemindersInput(input: unknown): { status: (typeof REMINDER_STATUSES)[number] } {
  const o = requireObject(input, ["status"]);
  if (o.status === undefined || o.status === null || o.status === "") return { status: "active" };
  if (typeof o.status !== "string" || !(REMINDER_STATUSES as readonly string[]).includes(o.status)) throw invalid("status is not valid");
  return { status: o.status as (typeof REMINDER_STATUSES)[number] };
}

export const MAX_EMOJI_CHARS = 16;
// No ASCII letters/digits, whitespace or control characters: a reaction is an emoji, never text.
const NOT_EMOJI_RE = /[A-Za-z0-9\s\u0000-\u001f\u007f-\u009f]/;

export interface ReactInput {
  channelId: string;
  messageId: string;
  emoji: string;
  on: boolean;
}

export function parseReactInput(input: unknown): ReactInput {
  const o = requireObject(input, ["channelId", "messageId", "emoji", "on"]);
  const channelId = requireUuid("channelId", o.channelId);
  const messageId = requireUuid("messageId", o.messageId);
  if (typeof o.emoji !== "string" || o.emoji.length === 0 || o.emoji.length > 64) throw invalid("emoji must be a single emoji");
  const points = Array.from(o.emoji);
  if (points.length > MAX_EMOJI_CHARS) throw invalid(`emoji can be at most ${MAX_EMOJI_CHARS} characters`);
  if (NOT_EMOJI_RE.test(o.emoji)) throw invalid("emoji cannot contain letters, digits, spaces or control characters");
  if (!points.some((c) => (c.codePointAt(0) ?? 0) > 0x7f)) throw invalid("emoji must be an emoji");
  return { channelId, messageId, emoji: o.emoji, on: requireBool("on", o.on) };
}

export function parseEditMessageInput(input: unknown): { channelId: string; messageId: string; text: string } {
  const o = requireObject(input, ["channelId", "messageId", "text"]);
  const text = requireString("text", o.text, MAX_MESSAGE_TEXT, 0);
  return { channelId: requireUuid("channelId", o.channelId), messageId: requireUuid("messageId", o.messageId), text };
}

export function parseMessageRefInput(input: unknown): { channelId: string; messageId: string } {
  const o = requireObject(input, ["channelId", "messageId"]);
  return { channelId: requireUuid("channelId", o.channelId), messageId: requireUuid("messageId", o.messageId) };
}

export function parsePinMessageInput(input: unknown): { channelId: string; messageId: string; on: boolean } {
  const o = requireObject(input, ["channelId", "messageId", "on"]);
  return { channelId: requireUuid("channelId", o.channelId), messageId: requireUuid("messageId", o.messageId), on: requireBool("on", o.on) };
}

export function parseIdInput(input: unknown): { id: string } {
  const o = requireObject(input, ["id"]);
  return { id: requireUuid("id", o.id) };
}

export interface ScheduleMessageInput {
  channelId: string;
  body: { text: string; snippet?: Snippet; in_reply_to_id?: string; send_at: string };
}

export function parseScheduleMessageInput(input: unknown, now?: number): ScheduleMessageInput {
  const o = requireObject(input, ["channelId", "text", "snippet", "inReplyToId", "sendAt"]);
  const channelId = requireUuid("channelId", o.channelId);
  const snippet = parseSnippet(o.snippet);
  const text = snippet && o.text === "" ? "" : requireString("text", o.text, MAX_MESSAGE_TEXT, 1);
  if (!snippet && !text.trim()) throw invalid("text cannot be blank");
  const in_reply_to_id = o.inReplyToId === undefined || o.inReplyToId === null || o.inReplyToId === "" ? undefined : requireUuid("inReplyToId", o.inReplyToId);
  return {
    channelId,
    body: { text, ...(snippet ? { snippet } : {}), ...(in_reply_to_id ? { in_reply_to_id } : {}), send_at: requireFutureTime("sendAt", o.sendAt, now) },
  };
}

export function parseChannelIdInput(input: unknown): { channelId: string } {
  const o = requireObject(input, ["channelId"]);
  return { channelId: requireUuid("channelId", o.channelId) };
}

/** A path relative to a workspace root: no absolute, drive, UNC or `..` forms. Returns it with `/` separators. */
export function parseRelativePath(v: unknown): string {
  const raw = requireString("path", v, MAX_FILE_PATH, 1);
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw invalid("path contains control characters");
  const p = raw.replace(/\\/g, "/");
  if (p.startsWith("/") || p.startsWith("~") || /^[A-Za-z]:/.test(p)) throw invalid("path must be relative to the workspace");
  const segs = p.split("/");
  if (segs.some((seg) => seg === "..")) throw invalid("path cannot contain ..");
  const clean = segs.filter((seg) => seg !== "" && seg !== ".");
  if (clean.length === 0) throw invalid("path is empty");
  return clean.join("/");
}

export function parseOpenFileInput(input: unknown): { path: string; line?: number } {
  const o = requireObject(input, ["path", "line"]);
  const path = parseRelativePath(o.path);
  return o.line === undefined || o.line === null ? { path } : { path, line: lineNumber("line", o.line) };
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

// ---- workspace invite links ----

const INVITE_ROLES = new Set(["admin", "member", "viewer"]);
const INVITE_TOKEN_RE = /^[A-Za-z0-9._-]{8,256}$/;

/** Accepts a raw invite token (`cbwi_...`) or a full URL ending in `/invite/<token>`. */
export function extractInviteToken(v: unknown): string {
  const raw = requireString("token", v, 1024, 1).trim();
  let candidate = raw;
  const match = /\/invite\/([A-Za-z0-9._-]+)(?:[?#].*)?$/i.exec(raw);
  if (match) candidate = match[1];
  if (!INVITE_TOKEN_RE.test(candidate)) throw invalid("Enter a valid invite link or token");
  return candidate;
}

export interface CreateInviteInput {
  role: "admin" | "member" | "viewer";
  expires_in_hours: number;
  max_uses: number | null;
  label?: string;
  allowed_domain?: string;
}

export function parseCreateInviteInput(input: unknown): CreateInviteInput {
  const o = requireObject(input, ["role", "expiresInHours", "maxUses", "label", "allowedDomain"]);
  const role = o.role === undefined || o.role === null || o.role === "" ? "member" : requireString("role", o.role, 16, 1);
  if (!INVITE_ROLES.has(role)) throw invalid("role must be admin, member, or viewer");
  const expires_in_hours = o.expiresInHours === undefined || o.expiresInHours === null ? 168 : Number(o.expiresInHours);
  if (!Number.isInteger(expires_in_hours) || expires_in_hours < 1 || expires_in_hours > 2160) {
    throw invalid("expiresInHours must be an integer between 1 and 2160");
  }
  let max_uses: number | null = null;
  if (o.maxUses !== undefined && o.maxUses !== null && o.maxUses !== "") {
    const n = Number(o.maxUses);
    if (!Number.isInteger(n) || n < 1 || n > 1000) throw invalid("maxUses must be an integer between 1 and 1000");
    max_uses = n;
  }
  const label = optionalString("label", o.label, 80);
  const allowed_domain = optionalString("allowedDomain", o.allowedDomain, 253);
  return {
    role: role as CreateInviteInput["role"],
    expires_in_hours,
    max_uses,
    ...(label ? { label: label.trim() } : {}),
    ...(allowed_domain ? { allowed_domain: allowed_domain.trim() } : {}),
  };
}

export interface PreviewInviteInput {
  token: string;
  serverUrl?: string;
}

export function parsePreviewInviteInput(input: unknown): PreviewInviteInput {
  const o = requireObject(input, ["token", "serverUrl"]);
  const token = extractInviteToken(o.token);
  const serverUrl = optionalString("serverUrl", o.serverUrl, 2048);
  return { token, ...(serverUrl ? { serverUrl } : {}) };
}

export interface JoinInviteInput {
  token: string;
  mode: "signup" | "login" | "accept";
  serverUrl?: string;
  email?: string;
  password?: string;
  displayName?: string;
}

export function parseJoinInviteInput(input: unknown): JoinInviteInput {
  const o = requireObject(input, ["token", "mode", "serverUrl", "email", "password", "displayName"]);
  const token = extractInviteToken(o.token);
  const mode = o.mode === undefined ? "accept" : o.mode;
  if (mode !== "signup" && mode !== "login" && mode !== "accept") {
    throw invalid("mode must be signup, login, or accept");
  }
  const serverUrl = optionalString("serverUrl", o.serverUrl, 2048);
  const email = optionalString("email", o.email, 320);
  const password = optionalString("password", o.password, 1024);
  const displayName = optionalString("displayName", o.displayName, 120);
  if (mode !== "accept" && (!email || !password)) throw invalid("email and password are required");
  if (mode === "signup" && (!displayName || !displayName.trim())) throw invalid("displayName is required");
  return {
    token,
    mode,
    ...(serverUrl ? { serverUrl } : {}),
    ...(email ? { email: email.trim() } : {}),
    ...(password ? { password } : {}),
    ...(displayName ? { displayName: displayName.trim() } : {}),
  };
}

// ---- account creation (pre-login) ----

export interface SignupInput {
  email: string;
  password: string;
  displayName: string;
  inviteCode?: string;
  serverUrl?: string;
}

export function parseSignupInput(input: unknown): SignupInput {
  const o = requireObject(input, ["email", "password", "displayName", "inviteCode", "serverUrl"]);
  const email = requireString("email", o.email, 320).trim();
  const password = requireString("password", o.password, 128);
  if (password.length < 12) throw invalid("password must be at least 12 characters");
  const displayName = requireString("displayName", o.displayName, 120).trim();
  if (!displayName) throw invalid("displayName is required");
  const inviteCode = optionalString("inviteCode", o.inviteCode, 200)?.trim();
  const serverUrl = optionalString("serverUrl", o.serverUrl, 2048);
  return {
    email,
    password,
    displayName,
    ...(inviteCode ? { inviteCode } : {}),
    ...(serverUrl ? { serverUrl } : {}),
  };
}

export function parseAuthConfigInput(input: unknown): { serverUrl?: string } {
  const o = requireObject(input ?? {}, ["serverUrl"]);
  const serverUrl = optionalString("serverUrl", o.serverUrl, 2048);
  return serverUrl ? { serverUrl } : {};
}

// ---- shared memory, decisions and activity ----

const MEMORY_CATEGORIES = new Set(["project_context", "architecture", "discovery", "task_finding", "lesson_learned"]);

export interface MemorySearchInput {
  q?: string;
  projectId?: string;
  category?: string;
  limit: number;
}

export function parseMemorySearchInput(input: unknown): MemorySearchInput {
  const o = requireObject(input, ["q", "projectId", "category", "limit"]);
  const q = optionalString("q", o.q, 200);
  const projectId = optionalUuid("projectId", o.projectId);
  const category = optionalString("category", o.category, 32);
  if (category && !MEMORY_CATEGORIES.has(category)) throw invalid("invalid memory category");
  const limit = o.limit === undefined || o.limit === null ? 20 : Number(o.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw invalid("limit must be 1-50");
  return { ...(q ? { q } : {}), ...(projectId ? { projectId } : {}), ...(category ? { category } : {}), limit };
}

export interface CreateMemoryInput {
  project_id: string;
  category: string;
  title: string;
  content: string;
}

export function parseCreateMemoryInput(input: unknown): CreateMemoryInput {
  const o = requireObject(input, ["projectId", "category", "title", "content"]);
  const project_id = requireUuid("projectId", o.projectId);
  const category = requireString("category", o.category, 32, 1);
  if (!MEMORY_CATEGORIES.has(category)) throw invalid("invalid memory category");
  const title = requireString("title", o.title, 300, 1).trim();
  const content = requireString("content", o.content, 50_000, 1).trim();
  if (!title || !content) throw invalid("title and content cannot be blank");
  return { project_id, category, title, content };
}

export function parseProjectIdInput(input: unknown): { projectId: string } {
  const o = requireObject(input, ["projectId"]);
  return { projectId: requireUuid("projectId", o.projectId) };
}

export function parseDecideDecisionInput(input: unknown): { decisionId: string; decision: "approve" | "reject" } {
  const o = requireObject(input, ["decisionId", "decision"]);
  const decisionId = requireUuid("decisionId", o.decisionId);
  if (o.decision !== "approve" && o.decision !== "reject") throw invalid("decision must be approve or reject");
  return { decisionId, decision: o.decision };
}

export interface ActivityInput {
  resourceType?: string;
  actionPrefix?: string;
  cursor?: string;
  limit: number;
}

export function parseActivityInput(input: unknown): ActivityInput {
  const o = requireObject(input, ["resourceType", "actionPrefix", "cursor", "limit"]);
  const resourceType = optionalString("resourceType", o.resourceType, 40);
  const actionPrefix = optionalString("actionPrefix", o.actionPrefix, 50);
  const cursor = optionalString("cursor", o.cursor, MAX_CURSOR);
  const limit = o.limit === undefined || o.limit === null ? 30 : Number(o.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid("limit must be 1-100");
  return {
    ...(resourceType ? { resourceType } : {}),
    ...(actionPrefix ? { actionPrefix } : {}),
    ...(cursor ? { cursor } : {}),
    limit,
  };
}

export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 128;

export function parseChangePasswordInput(input: unknown): { currentPassword: string; newPassword: string } {
  const o = requireObject(input, ["currentPassword", "newPassword"]);
  const currentPassword = requireString("currentPassword", o.currentPassword, MAX_PASSWORD);
  const newPassword = requireString("newPassword", o.newPassword, MAX_PASSWORD, MIN_PASSWORD);
  if (newPassword === currentPassword) throw invalid("newPassword must differ from the current password");
  return { currentPassword, newPassword };
}

export interface RegisterAgentInput {
  name: string;
  role: string;
  description?: string;
  commander_id?: string;
}

export function parseRegisterAgentInput(input: unknown): RegisterAgentInput {
  const o = requireObject(input, ["name", "role", "description", "commanderId"]);
  const name = requireString("name", o.name, 120, 1).trim();
  const role = o.role === undefined || o.role === null || o.role === "" ? "developer" : requireString("role", o.role, 120, 1).trim();
  if (!name) throw invalid("name cannot be blank");
  if (!role) throw invalid("role cannot be blank");
  const description = optionalString("description", o.description, 2000)?.trim();
  const commander_id = optionalUuid("commanderId", o.commanderId);
  return {
    name,
    role,
    ...(description ? { description } : {}),
    ...(commander_id ? { commander_id } : {}),
  };
}

const HERO_AVATAR_RE = /^hero:[a-z0-9-]{2,40}$/;

export interface UpdateProfileInput {
  avatar?: string | null;
  display_name?: string;
}

export function parseUpdateProfileInput(input: unknown): UpdateProfileInput {
  const o = requireObject(input, ["avatar", "displayName"]);
  const out: UpdateProfileInput = {};
  if ("avatar" in o) {
    if (o.avatar === null || o.avatar === "") {
      out.avatar = null;
    } else {
      const av = requireString("avatar", o.avatar, 64, 1).trim();
      if (!HERO_AVATAR_RE.test(av)) throw invalid("avatar must be a built-in hero preset or null");
      out.avatar = av;
    }
  }
  if ("displayName" in o && o.displayName !== undefined && o.displayName !== null) {
    const dn = requireString("displayName", o.displayName, 120, 1).trim();
    if (!dn) throw invalid("displayName cannot be blank");
    out.display_name = dn;
  }
  if (Object.keys(out).length === 0) throw invalid("Provide avatar or displayName");
  return out;
}
