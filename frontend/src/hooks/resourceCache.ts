/**
 * Small in-memory stale-while-revalidate cache shared by `useResource`.
 *
 * Keys MUST include the workspace id (e.g. `agents:${workspace.id}`). It holds only data the API
 * already returned to this browser session, never tokens, and is emptied on login, logout and
 * lost authentication so one account's data can never render for another.
 */
const MAX_ENTRIES = 100;

interface Entry {
  data: unknown;
  at: number;
}

let generation = 0;
const entries = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();

export function cacheGet(key: string): Entry | undefined {
  const hit = entries.get(key);
  if (hit) {
    // Re-insert so the Map's insertion order doubles as LRU order.
    entries.delete(key);
    entries.set(key, hit);
  }
  return hit;
}

/** Bumped by every clear; a response that started before a clear must not be cached. */
export function cacheGeneration(): number {
  return generation;
}

export function cacheSet(key: string, data: unknown, startedIn: number = generation): void {
  if (startedIn !== generation) return;
  entries.delete(key);
  entries.set(key, { data, at: Date.now() });
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/** One request per key at a time: concurrent initial loads share the same promise. */
export function dedupe<T>(key: string, start: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const p = start().finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

export function clearResourceCache(): void {
  generation += 1;
  entries.clear();
  inflight.clear();
}
