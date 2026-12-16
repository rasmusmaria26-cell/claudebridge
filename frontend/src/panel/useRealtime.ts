import { useEffect, useRef, useState } from "react";
import { panelClient } from "./client";

export const PING_MS = 20_000;
const EVENT_DEBOUNCE_MS = 1500;
/** Chat should feel instant, so channel events refresh on a much shorter debounce. */
export const CHANNEL_DEBOUNCE_MS = 300;

interface Options {
  /** The worker asked for a refetch (cb.resync). */
  onResync: () => void;
  /** Live events arrived; lists may be stale (debounced). */
  onEvents: () => void;
  /** A chat channel changed (new message, new channel): refresh chat only. */
  onChannelEvents?: () => void;
  /** A `channel.typing` event (ephemeral; never refetches anything). */
  onTyping?: (event: { channelId: string; actor: { kind: "user" | "agent"; id: string; name: string }; state: "typing" | "processing" | "stopped" }) => void;
  /** A `channel.viewing` event (ephemeral; never refetches anything). */
  onViewing?: (event: { channelId: string; actor: { kind: "user" | "agent"; id: string; name: string }; state: "viewing" | "left" }) => void;
  /** A `reminder.due` event: refresh reminders only. */
  onReminderDue?: () => void;
  /** The worker answered again after not answering. */
  onRecovered: () => void;
  /** cb.ping says the signed-in state differs from what the panel shows. */
  onSessionDrift: () => void;
  signedIn: boolean | null;
}

/**
 * The worker owns the WebSocket. The panel learns about it through cb.event / cb.resync, and checks the worker is alive
 * with cb.ping about every 20 s while the panel is visible. `connected` is false while the worker does not answer.
 */
export function useRealtime(opts: Options): { connected: boolean } {
  const [connected, setConnected] = useState(true);
  const ref = useRef(opts);
  ref.current = opts;
  const down = useRef(false);

  useEffect(() => {
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let chatDebounce: ReturnType<typeof setTimeout> | undefined;
    const offResync = panelClient.onResync(() => ref.current.onResync());
    const offEvent = panelClient.onEvent((event) => {
      const ev = (event ?? {}) as { kind?: unknown; resource_type?: unknown; resource_id?: unknown; data?: { actor?: any; state?: unknown } };
      if (ev.kind === "channel.typing") {
        const a = ev.data?.actor;
        const st = ev.data?.state;
        if (
          typeof ev.resource_id === "string" &&
          a && typeof a.id === "string" && typeof a.name === "string" && (a.kind === "user" || a.kind === "agent") &&
          (st === "typing" || st === "processing" || st === "stopped")
        ) {
          ref.current.onTyping?.({ channelId: ev.resource_id, actor: { kind: a.kind, id: a.id, name: a.name }, state: st });
        }
        return; // ephemeral: no refetch
      }
      if (ev.kind === "channel.viewing") {
        const a = ev.data?.actor;
        const st = ev.data?.state;
        if (
          typeof ev.resource_id === "string" &&
          a && typeof a.id === "string" && typeof a.name === "string" && (a.kind === "user" || a.kind === "agent") &&
          (st === "viewing" || st === "left")
        ) {
          ref.current.onViewing?.({ channelId: ev.resource_id, actor: { kind: a.kind, id: a.id, name: a.name }, state: st });
        }
        return; // ephemeral: no refetch
      }
      if (ev.kind === "reminder.due") {
        ref.current.onReminderDue?.();
        return;
      }
      const rt = ev.resource_type;
      if (rt === "channel" && ref.current.onChannelEvents) {
        clearTimeout(chatDebounce);
        chatDebounce = setTimeout(() => ref.current.onChannelEvents?.(), CHANNEL_DEBOUNCE_MS);
        return;
      }
      clearTimeout(debounce);
      debounce = setTimeout(() => ref.current.onEvents(), EVENT_DEBOUNCE_MS);
    });

    let busy = false;
    const ping = async () => {
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      try {
        const r = await panelClient.request<{ ok: boolean; signedIn: boolean }>("cb.ping");
        const wasDown = down.current;
        down.current = false;
        setConnected(true);
        if (wasDown) ref.current.onRecovered();
        else if (ref.current.signedIn !== null && r?.signedIn !== ref.current.signedIn) ref.current.onSessionDrift();
      } catch {
        down.current = true;
        setConnected(false);
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void ping(), PING_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void ping();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      clearTimeout(debounce);
      clearTimeout(chatDebounce);
      document.removeEventListener("visibilitychange", onVisible);
      offResync();
      offEvent();
    };
  }, []);

  return { connected };
}
