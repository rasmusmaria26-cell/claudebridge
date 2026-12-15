import { afterEach, describe, expect, it, vi } from "vitest";
import { createReviewNotifier } from "../worker/notify";
import { Realtime } from "../worker/realtime";
import { Upstream } from "../worker/upstream";
import { deferred, json, makeFetch, makeOrca, UUID } from "./helpers";

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const T1 = uid(1);
const T2 = uid(2);

const ev = (id: string, extra: object = {}) => ({
  kind: "task.event",
  resource_type: "task",
  resource_id: id,
  data: { event_type: "status_changed" },
  ...extra,
});

function mk(opts: { status?: string; title?: unknown; settings?: Record<string, unknown> } = {}) {
  const orca = makeOrca({ settings: opts.settings });
  const f = makeFetch(() => json({}));
  const upstream = new Upstream({ orca, fetchImpl: f.fn });
  const get = vi.spyOn(upstream, "get").mockImplementation((async () => ({ status: opts.status ?? "submitted", title: opts.title ?? "Fix\u0007 the \n bug " + "x".repeat(200) })) as never);
  const st = { role: "member" as string | null, previewManager: false, workspaceId: UUID as string | null };
  let now = 1_000_000;
  const n = createReviewNotifier({ orca, upstream, state: () => st, now: () => now });
  return { orca, n, get, st, tick: (ms: number) => (now += ms) };
}

describe("review notifier (real event shape, status fetched)", () => {
  afterEach(() => vi.useRealTimers());

  it("a status_changed frame whose fetched status is submitted notifies once with a short title", async () => {
    const { orca, n, get } = mk();
    await n.handle(ev(T1));
    expect(get).toHaveBeenCalledWith(`/tasks/${T1}`);
    expect(orca.notifications).toHaveLength(1);
    const { title, body } = orca.notifications[0];
    expect(title).toBe("Needs review");
    expect(body!.startsWith("Fix the bug xxx")).toBe(true);
    expect(body!.length).toBeLessThanOrEqual(80);
    expect(JSON.stringify(orca.notifications)).not.toContain(T1);
  });

  it("reviewing also notifies; running, completed or odd status does not", async () => {
    expect((await run("reviewing")).length).toBe(1);
    for (const s of ["running", "completed", "failed", undefined, 5]) expect((await run(s as never)).length).toBe(0);
    async function run(status: string) {
      const m = mk({ status });
      if (status === undefined || typeof status === "number") m.get.mockResolvedValue({ status, title: "t" } as never);
      await m.n.handle(ev(T1));
      return m.orca.notifications;
    }
  });

  it("a failed fetch means no notification", async () => {
    const m = mk();
    m.get.mockRejectedValue(new Error("down"));
    await m.n.handle(ev(T1));
    expect(m.orca.notifications).toHaveLength(0);
  });

  it("known status with a missing title uses the generic body", async () => {
    const m = mk();
    m.get.mockResolvedValue({ status: "submitted" } as never);
    await m.n.handle(ev(T1));
    expect(m.orca.notifications[0].body).toBe("A task needs your review");
  });

  it("ignores everything but task status_changed with a uuid id", async () => {
    const m = mk();
    for (const e of [ev(T1, { kind: "x" }), ev(T1, { resource_type: "agent" }), ev(T1, { data: { event_type: "result_submitted" } }), ev("nope"), null, "x", 5, {}]) await m.n.handle(e);
    expect(m.get).not.toHaveBeenCalled();
  });

  it("requires role owner/admin/member, preview off and a workspace", async () => {
    for (const patch of [{ role: "viewer" }, { role: null }, { previewManager: true }, { workspaceId: null }]) {
      const m = mk();
      Object.assign(m.st, patch);
      await m.n.handle(ev(T1));
      expect(m.orca.notifications).toHaveLength(0);
      expect(m.get).not.toHaveBeenCalled();
    }
  });

  it("honours notifyOnReview (default on, settings failure notifies)", async () => {
    const off = mk({ settings: { notifyOnReview: false } });
    await off.n.handle(ev(T1));
    expect(off.orca.notifications).toHaveLength(0);
    const fail = mk();
    fail.orca.fail.add("settings.get");
    await fail.n.handle(ev(T1));
    expect(fail.orca.notifications).toHaveLength(1);
  });

  it("only acts when notifications.show is available", async () => {
    const m = mk();
    m.orca.available.delete("notifications.show");
    await m.n.handle(ev(T1));
    expect(m.get).not.toHaveBeenCalled();
    expect(m.orca.hostCalls).not.toContain("notifications.show");
  });

  it("throttles refetches per task for 5 s, dedupes shown notifications for 5 min, rate limits to 1 per 10 s", async () => {
    const m = mk({ status: "running" });
    await m.n.handle(ev(T1));
    await m.n.handle(ev(T1));
    expect(m.get).toHaveBeenCalledTimes(1);
    m.tick(6000);
    await m.n.handle(ev(T1));
    expect(m.get).toHaveBeenCalledTimes(2);

    const s = mk();
    await s.n.handle(ev(T1));
    s.tick(11_000);
    await s.n.handle(ev(T1));
    expect(s.orca.notifications).toHaveLength(1);
    await s.n.handle(ev(T2));
    expect(s.orca.notifications).toHaveLength(2);
    s.tick(11_000);
    s.tick(301_000);
    await s.n.handle(ev(T1));
    expect(s.orca.notifications).toHaveLength(3);
  });

  it("the global rate gate is checked before any fetch", async () => {
    const m = mk();
    await m.n.handle(ev(T1));
    m.get.mockClear();
    m.tick(1000);
    await m.n.handle(ev(T2));
    expect(m.get).not.toHaveBeenCalled();
  });

  it("20 rapid events for 20 tasks make a bounded number of fetches and one notification", async () => {
    const m = mk();
    const gate = deferred<void>();
    m.get.mockImplementation((async () => {
      await gate.promise;
      return { status: "submitted", title: "t" };
    }) as never);
    const all = Array.from({ length: 20 }, (_, i) => m.n.handle(ev(uid(100 + i))));
    gate.resolve();
    await Promise.all(all);
    expect(m.get.mock.calls.length).toBeLessThanOrEqual(2);
    expect(m.orca.notifications).toHaveLength(1);
  });

  it("20 sequential running-status events are still bounded per task and never notify", async () => {
    const m = mk({ status: "running" });
    for (let i = 0; i < 20; i++) await m.n.handle(ev(uid(200 + i)));
    expect(m.orca.notifications).toHaveLength(0);
  });

  it("a failing notifications.show never throws", async () => {
    const m = mk();
    m.orca.fail.add("notifications.show");
    await expect(m.n.handle(ev(T1))).resolves.toBeUndefined();
  });

  it("suppresses when the user signs out, switches workspace or turns preview on during the fetch", async () => {
    for (const patch of [{ workspaceId: null }, { workspaceId: "other" }, { previewManager: true }, { role: "viewer" }]) {
      const m = mk();
      m.get.mockImplementation((async () => {
        Object.assign(m.st, patch);
        return { status: "submitted", title: "t" };
      }) as never);
      await m.n.handle(ev(T1));
      expect(m.orca.notifications).toHaveLength(0);
    }
  });

  it("keeps its memory bounded over many events", async () => {
    const m = mk();
    for (let i = 0; i < 3000; i++) {
      m.tick(11_000);
      await m.n.handle(ev(uid(1000 + i)));
    }
    expect(m.n.sizes().seen).toBeLessThanOrEqual(40);
    expect(m.n.sizes().fetched).toBeLessThanOrEqual(3);
  });
});

describe("realtime to notifier gating", () => {
  class FakeWS {
    static last: FakeWS;
    onopen: any;
    onmessage: any;
    onclose: any;
    onerror: any;
    constructor() {
      FakeWS.last = this;
    }
    send() {}
    close() {}
  }
  const frame = (m: unknown) => FakeWS.last.onmessage({ data: JSON.stringify(m) });

  afterEach(() => vi.useRealTimers());

  it("only events after ready reach the notifier; failures never break the stream", async () => {
    vi.useFakeTimers();
    const seen: unknown[] = [];
    const orca = makeOrca();
    const rt = new Realtime({
      orca,
      upstream: { accessToken: async () => "t", serverUrl: () => new URL("http://127.0.0.1:8010") } as never,
      webSocketImpl: FakeWS as never,
      onEvent: (e) => {
        seen.push(e);
        throw new Error("boom");
      },
    });
    rt.start(UUID);
    await vi.advanceTimersByTimeAsync(0);
    frame({ type: "event", event: ev(T1) });
    expect(seen).toHaveLength(0);
    frame({ type: "ready" });
    frame({ type: "resync" });
    expect(seen).toHaveLength(0);
    frame({ type: "event", event: ev(T2) });
    expect(seen).toHaveLength(1);
    expect(orca.posts.filter((p) => p.name === "cb.event")).toHaveLength(2);
    rt.stop();
  });

  it("after a reconnect, events before the new ready are ignored again", async () => {
    vi.useFakeTimers();
    const seen: unknown[] = [];
    const rt = new Realtime({
      orca: makeOrca(),
      upstream: { accessToken: async () => "t", serverUrl: () => new URL("http://127.0.0.1:8010") } as never,
      webSocketImpl: FakeWS as never,
      random: () => 0.5,
      onEvent: (e) => void seen.push(e),
    });
    rt.start(UUID);
    await vi.advanceTimersByTimeAsync(0);
    frame({ type: "ready" });
    FakeWS.last.onclose({ code: 1006 });
    await vi.advanceTimersByTimeAsync(40_000);
    frame({ type: "event", event: ev(T1) });
    expect(seen).toHaveLength(0);
    rt.stop();
  });
});
