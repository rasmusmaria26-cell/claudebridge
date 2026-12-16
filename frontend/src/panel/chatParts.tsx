import { ToolIcon } from "../components/ToolIcon";
import { Dot, toneFor } from "../components/ui";
import { toolKeyOf, type ToolKey } from "../lib/tools";
import type { Agent } from "../types/api";
import type { Directory } from "./chatTypes";

/** Tool and status per agent id, from the agent list (preferred) and the chat directory. */
export interface AgentInfo {
  tool: ToolKey | null;
  status: string | null;
}

export function agentInfoMap(agents: readonly Agent[], directory?: Directory | null): Map<string, AgentInfo> {
  const m = new Map<string, AgentInfo>();
  for (const a of directory?.agents ?? []) m.set(a.id, { tool: a.tool, status: a.status });
  for (const a of agents) {
    const prev = m.get(a.id);
    m.set(a.id, { tool: toolKeyOf(a) ?? prev?.tool ?? null, status: a.status ?? prev?.status ?? null });
  }
  return m;
}

/** Presence per participant id (people and agents), from the chat directory. Absent ids have no presence info. */
export interface Presence {
  online: boolean;
  lastSeen: string | null;
}

export function presenceMap(directory?: Directory | null): Map<string, Presence> {
  const m = new Map<string, Presence>();
  for (const u of directory?.users ?? []) if (typeof u.online === "boolean") m.set(u.id, { online: u.online, lastSeen: u.last_seen_at ?? null });
  for (const a of directory?.agents ?? []) if (typeof a.online === "boolean") m.set(a.id, { online: a.online, lastSeen: a.last_seen_at ?? null });
  return m;
}

/** A green dot when online, a hollow one when not; nothing when presence is unknown. */
export function PresenceDot({ presence, inChat = false }: { presence: Presence | undefined; inChat?: boolean }) {
  if (inChat) {
    return (
      <span title="In chat" role="img" aria-label="in chat" data-testid="inchat-dot" className="inline-flex shrink-0">
        <span className="cb-inchat-dot inline-flex h-2 w-2 rounded-full" />
      </span>
    );
  }
  if (!presence) return null;
  return (
    <span title={presence.online ? "Online" : "Offline"} role="img" aria-label={presence.online ? "online" : "offline"} className="inline-flex shrink-0">
      <Dot tone={presence.online ? "ok" : "neutral"} hollow={!presence.online} />
    </span>
  );
}

export function Avatar({ kind, name, tool, size = 22 }: { kind: "user" | "agent"; name: string; tool?: ToolKey | null; size?: number }) {
  const letter = name.trim().charAt(0).toUpperCase() || "?";
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className={`flex shrink-0 items-center justify-center rounded-md border text-[10px] font-semibold ${
        kind === "agent" ? "border-line bg-surface2 text-muted" : "border-accent/35 bg-accent/15 text-ink"
      }`}
    >
      {kind === "agent" && tool ? <ToolIcon tool={tool} size={Math.round(size * 0.65)} /> : letter}
    </span>
  );
}

export function BotBadge() {
  return (
    <span className="shrink-0 rounded border border-line2 bg-surface2 px-1 text-[9px] font-semibold uppercase leading-[14px] tracking-wide text-muted">
      bot
    </span>
  );
}

/** Online state of an agent; nothing for a person, because ClaudeBridge has no presence for people. */
export function StatusDot({ status }: { status: string | null | undefined }) {
  if (!status) return null;
  return (
    <span title={status} role="img" aria-label={`status ${status}`} className="inline-flex shrink-0">
      <Dot tone={toneFor(status)} hollow={status === "offline"} />
    </span>
  );
}

export function UnreadPill({ count, label }: { count: number; label?: string }) {
  if (count <= 0) return null;
  return (
    <span
      aria-label={label ?? `${count} unread`}
      className="shrink-0 rounded-full border border-accent/35 bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums leading-none text-ink"
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}
