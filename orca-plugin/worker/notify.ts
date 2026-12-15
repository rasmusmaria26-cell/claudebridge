import { cleanText } from "./text";
import type { WorkerHost } from "./types";
import type { Upstream } from "./upstream";
import { isUuid } from "./validate";

const DEDUPE_MS = 5 * 60_000;
const FETCH_THROTTLE_MS = 5_000;
const RATE_MS = 10_000;
const BODY_MAX = 80;
const MAX_IN_FLIGHT = 2;
const MAX_ENTRIES = 500;
const FALLBACK_BODY = "A task needs your review";
const NOTIFY_ROLES: readonly string[] = ["owner", "admin", "member"];

export interface NotifyState {
  role: string | null;
  previewManager: boolean;
  workspaceId: string | null;
}

interface Deps {
  orca: WorkerHost;
  upstream: Pick<Upstream, "get">;
  state: () => NotifyState;
  now?: () => number;
}

function prune(map: Map<string, number>, now: number, ttl: number): void {
  for (const [k, at] of map) {
    if (now - at >= ttl) map.delete(k);
    else break; // insertion order is time order, so the rest are newer
  }
  while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value as string);
}

/**
 * Shows a desktop notification when a live "a task changed status" event turns out, after a fresh lookup of the
 * task, to be waiting for review. The event itself carries no status. Never throws; never queues work.
 */
export function createReviewNotifier(deps: Deps) {
  const { orca, upstream } = deps;
  const now = deps.now ?? Date.now;
  const seen = new Map<string, number>(); // task id -> when a notification was shown
  const fetched = new Map<string, number>(); // task id -> when it was last looked up
  let lastShown = -Infinity;
  let inFlight = 0;

  function taskIdFrom(event: unknown): string | null {
    const e = event as any;
    if (!e || typeof e !== "object" || e.kind !== "task.event" || e.resource_type !== "task") return null;
    if (!e.data || typeof e.data !== "object" || e.data.event_type !== "status_changed") return null;
    return isUuid(e.resource_id) ? e.resource_id.toLowerCase() : null;
  }

  function allowed(st: NotifyState, workspaceId: string): boolean {
    return !!st.role && NOTIFY_ROLES.includes(st.role) && !st.previewManager && st.workspaceId === workspaceId;
  }

  async function enabled(): Promise<boolean> {
    try {
      const v = (await orca.host.call("settings.get", {}))?.settings?.notifyOnReview;
      return v !== false;
    } catch {
      return true;
    }
  }

  async function handle(event: unknown): Promise<void> {
    let counted = false;
    try {
      const id = taskIdFrom(event);
      if (!id) return;
      const st0 = deps.state();
      const ws = st0.workspaceId;
      if (!ws || !allowed(st0, ws)) return;
      if (typeof orca.host.has !== "function" || !orca.host.has("notifications.show")) return;
      const t = now();
      prune(seen, t, DEDUPE_MS);
      prune(fetched, t, FETCH_THROTTLE_MS);
      if (t - lastShown < RATE_MS || seen.has(id) || fetched.has(id) || inFlight >= MAX_IN_FLIGHT) return;
      fetched.set(id, t);
      inFlight++;
      counted = true;
      if (!(await enabled())) return;
      let task: { status?: unknown; title?: unknown } | null;
      try {
        task = await upstream.get<{ status?: unknown; title?: unknown }>(`/tasks/${id}`);
      } catch {
        return; // the status is unknown, so say nothing
      }
      if (task?.status !== "submitted" && task?.status !== "reviewing") return;
      const t2 = now();
      if (!allowed(deps.state(), ws) || t2 - lastShown < RATE_MS || seen.has(id)) return;
      seen.set(id, t2);
      lastShown = t2;
      await orca.host.call("notifications.show", { title: "Needs review", body: cleanText(task.title, BODY_MAX) || FALLBACK_BODY });
    } catch {
      orca.log("review notification skipped");
    } finally {
      if (counted) inFlight--;
    }
  }

  return { handle, sizes: () => ({ seen: seen.size, fetched: fetched.size }) };
}

// ---- direct messages and mentions ----

const CHANNEL_FETCH_GAP_MS = 2_000;
const CHANNEL_RATE_MS = 10_000;
const VIEWING_MS = 60_000;
const TITLE_NAME_MAX = 40;
const FALLBACK_MESSAGE_BODY = "Open ClaudeBridge to read it";

interface ChannelSummary {
  id: string;
  kind: string;
  name: string | null;
  unread_count: number;
  unread_mentions: number;
  lastId: string | null;
  peer: string | null;
  preview: string;
}

interface MessageNotifierDeps {
  orca: WorkerHost;
  upstream: Pick<Upstream, "get">;
  state: () => NotifyState;
  now?: () => number;
}

const toCount = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

function summarize(raw: unknown): ChannelSummary | null {
  const c = raw as any;
  if (!c || typeof c !== "object" || !isUuid(c.id)) return null;
  const last = c.last_message && typeof c.last_message === "object" ? c.last_message : null;
  return {
    id: c.id.toLowerCase(),
    kind: typeof c.kind === "string" ? c.kind : "channel",
    name: typeof c.name === "string" ? c.name : null,
    unread_count: toCount(c.unread_count),
    unread_mentions: toCount(c.unread_mentions),
    lastId: last && typeof last.id === "string" ? last.id : null,
    peer: c.dm_peer && typeof c.dm_peer === "object" && typeof c.dm_peer.name === "string" ? c.dm_peer.name : null,
    preview: last && typeof last.preview === "string" ? last.preview : "",
  };
}

/**
 * Shows a desktop notification when a channel-message event turns out, after refetching the caller's channel list, to
 * have raised the unread count of a direct message or the unread mentions of any channel. The event carries ids only,
 * so the decision is made from the caller's own (authorized) view. The first snapshot only seeds. Never throws.
 */
export function createMessageNotifier(deps: MessageNotifierDeps) {
  const { orca, upstream } = deps;
  const now = deps.now ?? Date.now;
  let snapshot: Map<string, ChannelSummary> | null = null;
  let snapshotWs: string | null = null;
  let priming: Promise<void> | null = null;
  const notified = new Map<string, string>(); // channel id -> last message id already announced
  let viewing: { id: string; until: number } | null = null;
  let lastShown = -Infinity;
  let lastFetch = -Infinity;
  let inFlight = false;
  let trailing: ReturnType<typeof setTimeout> | null = null;
  let generation = 0; // bumped on reset so stale fetches are dropped

  function eventIsMessage(event: unknown): boolean {
    const e = event as any;
    return !!e && typeof e === "object" && e.kind === "channel.message_posted" && e.resource_type === "channel";
  }

  async function fetchList(): Promise<Map<string, ChannelSummary> | null> {
    const ws = deps.state().workspaceId;
    if (!ws) return null;
    try {
      const rows = await upstream.get<unknown>(`/channels?workspace_id=${ws}`);
      if (!Array.isArray(rows)) return null;
      const map = new Map<string, ChannelSummary>();
      for (const r of rows) {
        const s = summarize(r);
        if (s) map.set(s.id, s);
      }
      return map;
    } catch {
      return null;
    }
  }

  async function enabled(): Promise<boolean> {
    try {
      const v = (await orca.host.call("settings.get", {}))?.settings?.notifyOnMessages;
      return v !== false;
    } catch {
      return true;
    }
  }

  /** Forget everything (workspace switch or sign out) and, when a workspace is chosen, take a silent first snapshot. */
  function reset(workspaceId: string | null = null): void {
    generation++;
    snapshot = null;
    snapshotWs = null;
    priming = null;
    notified.clear();
    viewing = null;
    inFlight = false;
    if (trailing) clearTimeout(trailing);
    trailing = null;
    if (!workspaceId) return;
    const gen = generation;
    priming = (async () => {
      const map = await fetchList();
      if (gen !== generation || !map) return;
      snapshot = map;
      snapshotWs = workspaceId;
      lastFetch = now();
    })()
      .catch(() => {})
      .finally(() => {
        if (gen === generation) priming = null;
      });
  }

  /** The panel is showing this channel: its messages are read, so do not alert for it and treat it as caught up. */
  function markViewing(channelId: string): void {
    if (!isUuid(channelId)) return;
    const id = channelId.toLowerCase();
    viewing = { id, until: now() + VIEWING_MS };
    const s = snapshot?.get(id);
    if (s) {
      s.unread_count = 0;
      s.unread_mentions = 0;
    }
  }

  async function refetchAndDiff(): Promise<void> {
    const gen = generation;
    const ws = deps.state().workspaceId;
    if (!ws) return;
    inFlight = true;
    lastFetch = now();
    let next: Map<string, ChannelSummary> | null;
    try {
      next = await fetchList();
    } finally {
      inFlight = false;
    }
    if (gen !== generation || !next || deps.state().workspaceId !== ws) return;
    if (snapshot === null || snapshotWs !== ws) {
      snapshot = next; // first snapshot for this workspace: seed only
      snapshotWs = ws;
      return;
    }
    const t = now();
    const candidates: { s: ChannelSummary }[] = [];
    const merged = new Map<string, ChannelSummary>();
    for (const [id, cur] of next) {
      const prev = snapshot.get(id);
      const dmUp = cur.kind === "dm" && cur.unread_count > (prev?.unread_count ?? 0);
      const mentionUp = cur.unread_mentions > (prev?.unread_mentions ?? 0);
      const isViewing = viewing !== null && viewing.id === id && t < viewing.until;
      const fresh = cur.lastId !== null && notified.get(id) !== cur.lastId;
      merged.set(id, cur);
      if ((dmUp || mentionUp) && !isViewing && fresh) {
        candidates.push({ s: cur });
        // Keep the old numbers until it is actually shown, so a rate-limited alert can still fire later.
        if (prev) merged.set(id, { ...cur, unread_count: prev.unread_count, unread_mentions: prev.unread_mentions });
        else merged.set(id, { ...cur, unread_count: 0, unread_mentions: 0 });
      }
    }
    snapshot = merged;
    if (candidates.length === 0) return;
    if (typeof orca.host.has !== "function" || !orca.host.has("notifications.show")) return;
    if (!(await enabled())) {
      for (const { s } of candidates) snapshot.set(s.id, s); // switched off: stay caught up
      return;
    }
    if (gen !== generation) return;
    const t2 = now();
    if (t2 - lastShown < CHANNEL_RATE_MS) return;
    const pick = candidates[0];
    const cur = pick.s;
    const who = cleanText(cur.peer, TITLE_NAME_MAX) || "a teammate";
    const where = cleanText(cur.name, TITLE_NAME_MAX) || "a channel";
    const title = cur.kind === "dm" ? `New message from ${who}` : `Mentioned in #${where}`;
    lastShown = t2;
    if (cur.lastId) notified.set(cur.id, cur.lastId);
    snapshot.set(cur.id, cur);
    for (const { s } of candidates.slice(1)) snapshot.set(s.id, s); // one alert per window; the rest are not repeated
    await orca.host.call("notifications.show", { title, body: cleanText(cur.preview, BODY_MAX) || FALLBACK_MESSAGE_BODY });
  }

  function schedule(): void {
    if (trailing) return;
    const wait = Math.max(0, CHANNEL_FETCH_GAP_MS - (now() - lastFetch));
    trailing = setTimeout(() => {
      trailing = null;
      void run();
    }, wait);
  }

  async function run(): Promise<void> {
    try {
      if (inFlight) return schedule();
      if (now() - lastFetch < CHANNEL_FETCH_GAP_MS) return schedule();
      await refetchAndDiff();
    } catch {
      orca.log("message notification skipped");
    }
  }

  async function handle(event: unknown): Promise<void> {
    try {
      if (!eventIsMessage(event)) return;
      if (!deps.state().workspaceId) return;
      if (priming) await priming;
      await run();
    } catch {
      orca.log("message notification skipped");
    }
  }

  return { handle, reset, markViewing, sizes: () => ({ channels: snapshot?.size ?? 0, notified: notified.size }) };
}
