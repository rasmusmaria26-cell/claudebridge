import { useCallback, useEffect, useRef, useState } from "react";
import { panelClient, toPanelError, type PanelError } from "./client";

export interface Resource<T> {
  data: T | null;
  error: PanelError | null;
  loading: boolean;
  reload: () => void;
}

/** One worker handler, refetched when `key` or `tick` changes. Keeps the old data on screen while it reloads. */
export function useResource<T>(name: string, enabled: boolean, key: string, tick: number): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<PanelError | null>(null);
  const [loading, setLoading] = useState(false);
  const [manual, setManual] = useState(0);
  const seq = useRef(0);
  const lastKey = useRef(key);

  useEffect(() => {
    if (lastKey.current !== key) {
      lastKey.current = key;
      setError(null);
      setData(null); // another workspace or account: never show the previous one's data
    }
    if (!enabled) {
      seq.current++;
      setLoading(false);
      return;
    }
    const mine = ++seq.current;
    setLoading(true);
    panelClient.request<T>(name).then(
      (d) => {
        if (mine !== seq.current) return;
        setData(d);
        setError(null);
        setLoading(false);
      },
      (e) => {
        if (mine !== seq.current) return;
        setError(toPanelError(e));
        setLoading(false);
      },
    );
  }, [name, enabled, key, tick, manual]);

  const reload = useCallback(() => setManual((n) => n + 1), []);
  return { data, error, loading, reload };
}
