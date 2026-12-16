import { useCallback, useEffect, useRef, useState } from "react";

/** A missed "left" self-heals: an entry expires this long after its last "viewing" (heartbeats come every 20 s). */
export const VIEWING_TTL_MS = 45_000;
/** How often an open conversation re-announces that we are looking at it. */
export const VIEWING_HEARTBEAT_MS = 20_000;

/** A `channel.viewing` event as the panel receives it (ids and a display name only). */
export interface ViewingEvent {
  channelId: string;
  actor: { kind: "user" | "agent"; id: string; name: string };
  state: "viewing" | "left";
}

/** Participant ids currently in each conversation, by channel id. */
export type ViewersByChannel = ReadonlyMap<string, ReadonlySet<string>>;

export const NO_VIEWERS: ViewersByChannel = new Map();

/**
 * Who else has which conversation open right now. Ephemeral: built from live `channel.viewing` events only,
 * our own events are ignored, and every entry expires after VIEWING_TTL_MS without a heartbeat.
 */
export function useViewers(meId: string | null): { viewers: ViewersByChannel; onViewing: (e: ViewingEvent) => void } {
  // channel id -> actor id -> expiry (ms epoch)
  const table = useRef(new Map<string, Map<string, number>>());
  const [viewers, setViewers] = useState<ViewersByChannel>(NO_VIEWERS);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const publish = useCallback(() => {
    clearTimeout(timer.current);
    const now = Date.now();
    const out = new Map<string, Set<string>>();
    let next = Infinity;
    for (const [ch, actors] of table.current) {
      for (const [id, until] of actors) {
        if (until <= now) actors.delete(id);
        else {
          next = Math.min(next, until);
          if (!out.has(ch)) out.set(ch, new Set());
          out.get(ch)!.add(id);
        }
      }
      if (actors.size === 0) table.current.delete(ch);
    }
    setViewers(out.size === 0 ? NO_VIEWERS : out);
    if (next !== Infinity) timer.current = setTimeout(publish, Math.max(50, next - now));
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  // A different signed-in person: forget everything.
  useEffect(() => {
    table.current.clear();
    publish();
  }, [meId, publish]);

  const onViewing = useCallback(
    (e: ViewingEvent) => {
      if (e.actor.id === meId) return;
      const actors = table.current.get(e.channelId) ?? new Map<string, number>();
      if (e.state === "left") actors.delete(e.actor.id);
      else actors.set(e.actor.id, Date.now() + VIEWING_TTL_MS);
      if (actors.size > 0) table.current.set(e.channelId, actors);
      else table.current.delete(e.channelId);
      publish();
    },
    [meId, publish],
  );

  return { viewers, onViewing };
}
