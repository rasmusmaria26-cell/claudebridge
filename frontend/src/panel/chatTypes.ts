/** Types and helpers for the panel's chat views. Mirrors docs/superpowers/specs/2026-12-15-orca-messaging-contract.md. */
import type { ToolKey } from "../lib/tools";

export interface Participant {
  kind: "user" | "agent";
  id: string;
  name: string;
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
}

export interface DirectoryUser {
  id: string;
  display_name: string;
  handle: string;
  role: string;
}

export interface DirectoryAgent {
  id: string;
  name: string;
  handle: string;
  tool: ToolKey | null;
  status: string;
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
