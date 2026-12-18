import { useCallback, useEffect, useRef, useState } from "react";
import { useLiveEvents } from "../context/RealtimeContext";
import { ApiError } from "../services/api";
import { cacheGeneration, cacheGet, cacheSet, dedupe } from "./resourceCache";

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
 *
 * Optional `cacheKey` (must include the workspace id) turns on stale-while-revalidate: re-entering
 * a page shows the last response immediately and refreshes it in the background, and concurrent
 * initial loads of the same key share one request. Data younger than `STALE_MS` is not refetched
 * on remount; live events always revalidate.
 */
const STALE_MS = 15_000;

export function useResource<T>(
  fetcher: () => Promise<T>,
  deps: unknown[],
  live: string[] = [],
  debounceMs = 250,
  cacheKey?: string,
): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const seq = useRef(0);
  const mounted = useRef(true);

  const keyRef = useRef(cacheKey);
  keyRef.current = cacheKey;

  const run = useCallback(async (initial: boolean) => {
    const mine = ++seq.current;
    if (!initial) setRefreshing(true);
    const key = keyRef.current;
    const gen = cacheGeneration();
    try {
      // Live-event refetches always hit the network; only initial loads share a request.
      const result =
        key && initial ? await dedupe(key, () => fetcherRef.current()) : await fetcherRef.current();
      if (key) cacheSet(key, result, gen);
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
    setError(null);
    const hit = cacheKey ? cacheGet(cacheKey) : undefined;
    if (hit) {
      // Show the cached response straight away; revalidate unless it is still fresh.
      setData(hit.data as T);
      setLoading(false);
      if (Date.now() - hit.at < STALE_MS) {
        setRefreshing(false);
        return () => {
          mounted.current = false;
        };
      }
      setRefreshing(true);
    } else {
      setLoading(true);
      setData(null);
    }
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
