import { useCallback, useEffect, useRef, useState } from "react";
import { useLiveEvents } from "../context/RealtimeContext";
import { ApiError } from "../services/api";

export interface Resource<T> {
  data: T | null;
  /** True only until the first response arrives. */
  loading: boolean;
  /** True while a background refetch is in flight (data stays visible). */
  refreshing: boolean;
  error: ApiError | null;
  refetch: () => Promise<void>;
}

/**
 * Fetches data, keeps it fresh from live events whose kind starts with one of `live`, and
 * refetches after a reconnect. Previous data stays on screen while revalidating.
 */
export function useResource<T>(
  fetcher: () => Promise<T>,
  deps: unknown[],
  live: string[] = [],
  debounceMs = 250,
): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const seq = useRef(0);
  const mounted = useRef(true);

  const run = useCallback(async (initial: boolean) => {
    const mine = ++seq.current;
    if (!initial) setRefreshing(true);
    try {
      const result = await fetcherRef.current();
      if (mounted.current && mine === seq.current) {
        setData(result);
        setError(null);
      }
    } catch (e) {
      if (mounted.current && mine === seq.current) {
        setError(e instanceof ApiError ? e : new ApiError(0, "unknown", String(e)));
      }
    } finally {
      if (mounted.current && mine === seq.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    setLoading(true);
    setData(null);
    setError(null);
    void run(true);
    return () => {
      mounted.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLiveEvents(live, () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void run(false), debounceMs);
  });
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const refetch = useCallback(() => run(false), [run]);
  return { data, loading, refreshing, error, refetch };
}
