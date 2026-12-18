/** Types and helpers for the panel's chat views. Mirrors docs/superpowers/specs/2026-12-15-orca-messaging-contract.md. */
import type { ToolKey } from "../lib/tools";

export interface Participant {
  kind: "user" | "agent";
  id: string;
  name: string;
  avatar?: string | null;
}

export interface ChannelLastMessage {
  id: string;
  created_at: string;
  sender: Participant;
  preview: string;
}

export interface Channel {
  id: string;
  workspace_id: string;
  project_id: string | null;
  /** Null for a direct message. */
  name: string | null;
  kind: "channel" | "group" | "dm";
  description: string | null;
  created_at: string;
  member_count: number;
  members: Participant[];
  dm_peer: Participant | null;
  unread_count: number;
  unread_mentions: number;
  last_message: ChannelLastMessage | null;
  last_activity_at: string;
}

export interface Mention {
  kind: "user" | "agent" | "all";
  id: string | null;
  name: string;
}

export interface ChannelMessage {
  id: string;
  channel_id: string;
  sender: Participant;
  text: string;
  mentions: Mention[];
  in_reply_to_id: string | null;
  reply_to: { id: string; sender_name: string; preview: string } | null;
  created_at: string;
  trust?: string;
  snippet?: Snippet | null;
  /** Emoji reactions, ordered by first use (docs/superpowers/specs/2026-12-16-orca-reactions.md). */
  reactions?: Reaction[];
  /** Set once the author edits the text (docs/superpowers/specs/2026-12-16-orca-edit-delete-pin.md). */
  edited_at?: string | null;
  /** A deleted message is a tombstone: no text, snippet, mentions or reactions. */
  deleted?: boolean;
  pinned?: { at: string; by: string } | null;
}

export interface Reaction {
  emoji: string;
  count: number;
  reacted_by_me: boolean;
  /** Up to 10 display names, for the tooltip. */
  by: string[];
}

/** Mirrors docs/superpowers/specs/2026-12-16-orca-collab-contract.md. */
export interface Snippet {
  file_path: string;
  start_line?: number | null;
  end_line?: number | null;
  language?: string | null;
  code: string;
}

export interface Reader {
  kind: "user" | "agent";
  id: string;
  name: string;
  last_read_at: string;
}

export type ReminderResource = "channel_message" | "task" | "approval";

export interface Reminder {
  id: string;
  resource_type: ReminderResource;
  resource_id: string;
  channel_id: string | null;
  note: string | null;
  remind_at: string;
  status: "pending" | "fired" | "dismissed";
  fired_at: string | null;
  created_at: string;
}

export interface Scheduled {
  id: string;
  channel_id: string;
  text: string;
  snippet: Snippet | null;
  in_reply_to_id: string | null;
  send_at: string;
  status: "pending" | "sent" | "cancelled" | "failed";
  error: string | null;
  created_at: string;
  sent_at: string | null;
}

export interface DirectoryUser {
  id: string;
  display_name: string;
  handle: string;
  role: string;
  avatar?: string | null;
  /** Presence (optional: an older server does not send it, and then nothing is claimed). */
  last_seen_at?: string | null;
  online?: boolean;
}

export interface DirectoryAgent {
  id: string;
  name: string;
  handle: string;
  tool: ToolKey | null;
  status: string;
  last_seen_at?: string | null;
  online?: boolean;
}

export interface Directory {
  users: DirectoryUser[];
  agents: DirectoryAgent[];
}

/** What cb.channelMessages answers. `items` are newest first. */
export interface MessagesPage {
  items: ChannelMessage[];
  next_cursor: string | null;
  directory?: Directory;
  readers?: Reader[];
}

export const MAX_MESSAGE = 4000;
export const COUNTER_FROM = 3500;
export const GROUP_WINDOW_MS = 3 * 60_000;

/** `2m`, `1h`, `3d`; `now` under a minute. */
export function relAge(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

/** What the header says about someone's presence: "Online", "Last seen 5m ago", or "Offline" when never seen. */
export function presenceLabel(online: boolean | undefined, lastSeen: string | null | undefined, now = Date.now()): string {
  if (online) return "Online";
  const age = relAge(lastSeen, now);
  if (!age) return "Offline";
  return age === "now" ? "Last seen just now" : `Last seen ${age} ago`;
}

/** The same slug the server uses for a user's mention handle. */
export function handleOfName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function totalUnread(channels: readonly Channel[] | null | undefined): number {
  return (channels ?? []).reduce((n, c) => n + (c.unread_count > 0 ? c.unread_count : 0), 0);
}

/** One key per compose attempt; a retry reuses it so a timeout cannot double-post. */
export function newIdempotencyKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function channelTitle(c: Channel): string {
  if (c.kind === "dm") return c.dm_peer?.name ?? "Direct message";
  return c.name ?? "channel";
}

export function sameSender(a: Participant, b: Participant): boolean {
  return a.kind === b.kind && a.id === b.id;
}

// ---- code snippets ----
export const MAX_SNIPPET_CODE = 8000;
export const MAX_SNIPPET_PATH = 500;

const LANGS: Record<string, string> = {
  ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript", py: "python", rs: "rust", go: "go",
  java: "java", rb: "ruby", sh: "bash", json: "json", md: "markdown", css: "css", html: "html", sql: "sql", yml: "yaml", yaml: "yaml", toml: "toml",
};

export function languageOf(path: string): string | undefined {
  const m = /\.([A-Za-z0-9]+)$/.exec(path.trim());
  return m ? LANGS[m[1].toLowerCase()] : undefined;
}

/** `src/auth.ts:10-28`, `src/auth.ts:L10-L28` or `src/auth.ts:10` -> path and lines; null when it is not a file reference. */
export function parseFileRef(raw: string): { path: string; start?: number; end?: number } | null {
  const m = /^\s*([^\s:][^\s]*?\.[A-Za-z0-9]{1,8}):L?(\d{1,7})(?:\s*[-\u2013]\s*L?(\d{1,7}))?\s*$/.exec(raw);
  if (!m) return null;
  const start = Number(m[2]);
  const end = m[3] ? Number(m[3]) : undefined;
  return { path: m[1], start, ...(end !== undefined && end >= start ? { end } : {}) };
}

/** `src/auth.ts:L10-28`, `src/auth.ts:L10` or just the path. */
export function snippetRef(s: Pick<Snippet, "file_path" | "start_line" | "end_line">): string {
  if (!s.start_line) return s.file_path;
  return s.end_line && s.end_line !== s.start_line ? `${s.file_path}:L${s.start_line}-${s.end_line}` : `${s.file_path}:L${s.start_line}`;
}

/** Paste that is really code: several lines, or one very long line. */
export function looksLikeCode(text: string): boolean {
  const lines = text.replace(/\s+$/, "").split(/\r?\n/);
  return lines.length >= 3 || (lines.length >= 2 && /[{};()=<>]|^\s{2,}\S/m.test(text));
}

// ---- reminder / schedule times ----
export function inMinutes(min: number, now = Date.now()): string {
  return new Date(now + min * 60_000).toISOString();
}

/** Tomorrow at 09:00 local time, as a UTC ISO string. */
export function tomorrowNine(now = Date.now()): string {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.toISOString();
}

/** A `datetime-local` value ("2026-12-17T09:30", local time) -> UTC ISO; null when empty or invalid. */
export function localInputToIso(value: string): string | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function whenLabel(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const sameDay = new Date(now).toDateString() === d.toDateString();
  return sameDay ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

export const TYPING_TTL_MS = 6000;
export const TYPING_THROTTLE_MS = 3000;
