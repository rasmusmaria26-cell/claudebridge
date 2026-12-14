import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { refreshSession, tokenStore } from "../services/api";
import { isMock } from "../services/endpoints";
import { RealtimeClient, type ConnectionState, type RealtimeOptions } from "../services/realtime";
import type { LiveEvent } from "../types/api";
import { useWorkspace } from "./WorkspaceContext";

type Listener = (event: LiveEvent | "resync") => void;

interface RealtimeValue {
  state: ConnectionState;
  subscribe: (listener: Listener) => () => void;
}

const RealtimeContext = createContext<RealtimeValue | null>(null);

/** `clientFactory` lets tests substitute the socket implementation. */
export function RealtimeProvider({
  children,
  socketOptions,
}: {
  children: ReactNode;
  socketOptions?: Partial<RealtimeOptions>;
}) {
  const { workspace } = useWorkspace();
  const [state, setState] = useState<ConnectionState>("idle");
  const listeners = useRef(new Set<Listener>());

  useEffect(() => {
    if (isMock) {
      setState("open");
      return;
    }
    const client = new RealtimeClient({
      workspaceId: workspace.id,
      getToken: async () => {
        // The access token is short-lived: make sure the socket authenticates with a fresh one.
        if (!tokenStore.access) await refreshSession();
        return tokenStore.access;
      },
      onEvent: (e) => listeners.current.forEach((l) => l(e)),
      onResync: () => listeners.current.forEach((l) => l("resync")),
      onState: setState,
      ...socketOptions,
    });
    client.start();
    return () => client.stop();
  }, [workspace.id, socketOptions]);

  const value = useMemo<RealtimeValue>(
    () => ({
      state,
      subscribe: (l) => {
        listeners.current.add(l);
        return () => listeners.current.delete(l);
      },
    }),
    [state],
  );
  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

export function useRealtime(): RealtimeValue {
  const ctx = useContext(RealtimeContext);
  if (!ctx) throw new Error("useRealtime must be used inside RealtimeProvider");
  return ctx;
}

/** Calls `fn` for events whose kind starts with one of `prefixes` (and on resync). */
export function useLiveEvents(prefixes: string[], fn: (e: LiveEvent | "resync") => void) {
  const { subscribe } = useRealtime();
  const saved = useRef(fn);
  saved.current = fn;
  const key = prefixes.join("|");
  useEffect(
    () =>
      subscribe((e) => {
        if (e === "resync" || prefixes.some((p) => e.kind.startsWith(p))) saved.current(e);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [subscribe, key],
  );
}
