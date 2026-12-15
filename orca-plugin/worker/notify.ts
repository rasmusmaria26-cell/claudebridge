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
