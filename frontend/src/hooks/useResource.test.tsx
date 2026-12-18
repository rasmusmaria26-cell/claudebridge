import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { clearResourceCache } from "./resourceCache";
import { useResource } from "./useResource";

vi.mock("../context/RealtimeContext", () => ({ useLiveEvents: () => undefined }));

const wrapper = ({ children }: { children: React.ReactNode }) => <>{children}</>;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("useResource cache", () => {
  it("shows cached data immediately on re-entry and revalidates when stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetcher = vi.fn().mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    const first = renderHook(() => useResource(fetcher, [], [], 250, "k:ws1"), { wrapper });
    await waitFor(() => expect(first.result.current.data).toBe("first"));
    first.unmount();

    vi.setSystemTime(Date.now() + 60_000); // older than the fresh window
    const again = renderHook(() => useResource(fetcher, [], [], 250, "k:ws1"), { wrapper });
    expect(again.result.current.data).toBe("first"); // no blank flash
    expect(again.result.current.loading).toBe(false);
    await waitFor(() => expect(again.result.current.data).toBe("second"));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not refetch on remount while the cached data is fresh", async () => {
    const fetcher = vi.fn().mockResolvedValue("v");
    const a = renderHook(() => useResource(fetcher, [], [], 250, "k:fresh"), { wrapper });
    await waitFor(() => expect(a.result.current.data).toBe("v"));
    a.unmount();
    const b = renderHook(() => useResource(fetcher, [], [], 250, "k:fresh"), { wrapper });
    expect(b.result.current.data).toBe("v");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("shares one request between concurrent initial loads of the same key", async () => {
    const d = deferred<string>();
    const fetcher = vi.fn().mockReturnValue(d.promise);
    const a = renderHook(() => useResource(fetcher, [], [], 250, "k:dedupe"), { wrapper });
    const b = renderHook(() => useResource(fetcher, [], [], 250, "k:dedupe"), { wrapper });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => d.resolve("shared"));
    await waitFor(() => expect(a.result.current.data).toBe("shared"));
    await waitFor(() => expect(b.result.current.data).toBe("shared"));
  });

  it("never shows one workspace's data under another key", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce("A").mockResolvedValueOnce("B");
    const { result, rerender } = renderHook(
      ({ ws }) => useResource(fetcher, [ws], [], 250, `agents:${ws}`),
      { wrapper, initialProps: { ws: "A" } },
    );
    await waitFor(() => expect(result.current.data).toBe("A"));
    rerender({ ws: "B" });
    expect(result.current.data).toBeNull(); // not A's data
    await waitFor(() => expect(result.current.data).toBe("B"));
  });

  it("drops the cache and ignores in-flight responses after clearResourceCache", async () => {
    const d = deferred<string>();
    const slow = vi.fn().mockReturnValue(d.promise);
    const a = renderHook(() => useResource(slow, [], [], 250, "k:clear"), { wrapper });
    clearResourceCache(); // e.g. logout while a request is in flight
    await act(async () => d.resolve("old-account"));
    await waitFor(() => expect(a.result.current.data).toBe("old-account")); // mounted view only
    a.unmount();
    const fresh = vi.fn().mockResolvedValue("new-account");
    const b = renderHook(() => useResource(fresh, [], [], 250, "k:clear"), { wrapper });
    expect(b.result.current.data).toBeNull(); // the late response was not cached
    await waitFor(() => expect(b.result.current.data).toBe("new-account"));
  });

  it("without a cacheKey behaves as before", async () => {
    const fetcher = vi.fn().mockResolvedValue("x");
    const a = renderHook(() => useResource(fetcher, []), { wrapper });
    await waitFor(() => expect(a.result.current.data).toBe("x"));
    a.unmount();
    const b = renderHook(() => useResource(fetcher, []), { wrapper });
    expect(b.result.current.data).toBeNull();
  });
});
