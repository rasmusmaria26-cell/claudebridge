import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Realtime } from "../worker/realtime";
import { deferred, makeOrca, UUID } from "./helpers";

class FakeWS {
  static instances: FakeWS[] = [];
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor(public url: string) {
    FakeWS.instances.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.closed = true;
    this.onclose?.({ code: 1000 });
  }
  open() {
    this.onopen?.();
  }
  recv(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  drop(code = 1006) {
    this.onclose?.({ code });
  }
}

function setup() {
  const orca = makeOrca();
  let n = 0;
  const upstream = {
    accessToken: vi.fn(async () => `tok-${++n}`),
    serverUrl: () => new URL("http://127.0.0.1:8010"),
  };
  const rt = new Realtime({ orca, upstream: upstream as never, webSocketImpl: FakeWS as never, random: () => 0.5 });
  return { orca, upstream, rt };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe("Realtime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWS.instances = [];
  });
  afterEach(() => vi.useRealTimers());

  it("connects to /api/v1/ws and sends first-message auth with a token and workspace id", async () => {
    const { rt } = setup();
    rt.start(UUID);
    await flush();
    const ws = FakeWS.instances[0];
    expect(ws.url).toBe("ws://127.0.0.1:8010/api/v1/ws");
    expect(ws.url).not.toContain("tok-");
    ws.open();
    expect(JSON.parse(ws.sent[0])).toEqual({ type: "auth", token: "tok-1", workspace_id: UUID });
  });

  it("uses wss for an https server", async () => {
    const { rt, upstream } = setup();
    upstream.serverUrl = () => new URL("https://x.onrender.com");
    rt.start(UUID);
    await flush();
    expect(FakeWS.instances[0].url).toBe("wss://x.onrender.com/api/v1/ws");
  });

  it("posts cb.event for event frames and cb.resync for resync frames", async () => {
    const { rt, orca } = setup();
    rt.start(UUID);
    await flush();
    const ws = FakeWS.instances[0];
    ws.open();
    ws.recv({ type: "ready", workspace_id: UUID });
    ws.recv({ type: "event", event: { type: "task.updated", id: 1 } });
    ws.recv({ type: "ping" });
    ws.recv({ type: "resync" });
    expect(orca.posts).toEqual([
      { name: "cb.event", payload: { type: "task.updated", id: 1 } },
      { name: "cb.resync", payload: {} },
    ]);
  });

  it("ignores malformed frames", async () => {
    const { rt, orca } = setup();
    rt.start(UUID);
    await flush();
    const ws = FakeWS.instances[0];
    ws.open();
    ws.onmessage?.({ data: "not json" });
    expect(orca.posts).toEqual([]);
  });

  it("reconnects with exponential backoff between 1s and 30s, fresh token each time, resync after each reconnect", async () => {
    const { rt, orca } = setup();
    rt.start(UUID);
    await flush();
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      const ws = FakeWS.instances.at(-1)!;
      ws.drop();
      const before = FakeWS.instances.length;
      let waited = 0;
      while (FakeWS.instances.length === before) {
        await vi.advanceTimersByTimeAsync(100);
        waited += 100;
        expect(waited).toBeLessThanOrEqual(31_000);
      }
      delays.push(waited);
    }
    expect(delays[0]).toBeGreaterThanOrEqual(1000);
    expect(delays[0]).toBeLessThanOrEqual(1200);
    for (let i = 1; i < delays.length; i++) expect(delays[i]).toBeGreaterThanOrEqual(delays[i - 1]);
    expect(Math.max(...delays)).toBeLessThanOrEqual(30_000 + 100);
    expect(delays.at(-1)).toBeGreaterThan(20_000);
    // fresh token on every connection
    const tokens = new Set<string>();
    for (const ws of FakeWS.instances) {
      ws.open();
      tokens.add(JSON.parse(ws.sent[0]).token);
    }
    expect(tokens.size).toBe(FakeWS.instances.length);
    // resync after a reconnect becomes ready
    FakeWS.instances.at(-1)!.recv({ type: "ready", workspace_id: UUID });
    expect(orca.posts.filter((p) => p.name === "cb.resync")).toHaveLength(1);
  });

  it("resets the backoff only after the connection stayed up for 30s", async () => {
    const { rt } = setup();
    rt.start(UUID);
    await flush();
    for (let i = 0; i < 3; i++) {
      FakeWS.instances.at(-1)!.drop();
      await vi.advanceTimersByTimeAsync(31_000);
    }
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    ws.recv({ type: "ready" });
    await vi.advanceTimersByTimeAsync(30_000);
    ws.drop();
    const n = FakeWS.instances.length;
    await vi.advanceTimersByTimeAsync(1300);
    expect(FakeWS.instances.length).toBe(n + 1);
  });

  it("does not post resync for the very first ready", async () => {
    const { rt, orca } = setup();
    rt.start(UUID);
    await flush();
    FakeWS.instances[0].open();
    FakeWS.instances[0].recv({ type: "ready" });
    expect(orca.posts).toEqual([]);
  });

  it("stop() closes the socket and cancels reconnects", async () => {
    const { rt } = setup();
    rt.start(UUID);
    await flush();
    const ws = FakeWS.instances[0];
    rt.stop();
    expect(ws.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWS.instances).toHaveLength(1);
  });

  it("stops retrying when the user is signed out", async () => {
    const { rt, upstream } = setup();
    upstream.accessToken.mockRejectedValue(Object.assign(new Error("signed out"), { code: "signed_out" }));
    rt.start(UUID);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeWS.instances).toHaveLength(0);
    expect(upstream.accessToken).toHaveBeenCalledTimes(1);
  });

  it("start() with a new workspace replaces the old connection", async () => {
    const { rt } = setup();
    rt.start(UUID);
    await flush();
    const first = FakeWS.instances[0];
    rt.start("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    await flush();
    expect(first.closed).toBe(true);
    expect(FakeWS.instances).toHaveLength(2);
    FakeWS.instances[1].open();
    expect(JSON.parse(FakeWS.instances[1].sent[0]).workspace_id).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  });

  it("an accept-ready-close loop keeps backing off and does not post a resync per second", async () => {
    const { rt, orca } = setup();
    rt.start(UUID);
    await flush();
    const started = Date.now();
    const delays: number[] = [];
    for (let i = 0; i < 9; i++) {
      const ws = FakeWS.instances.at(-1)!;
      ws.open();
      ws.recv({ type: "ready" });
      ws.drop();
      const before = FakeWS.instances.length;
      let waited = 0;
      while (FakeWS.instances.length === before) {
        await vi.advanceTimersByTimeAsync(100);
        waited += 100;
        expect(waited).toBeLessThanOrEqual(31_000);
      }
      delays.push(waited);
    }
    expect(delays[0]).toBeLessThanOrEqual(1200);
    expect(delays[4]).toBeGreaterThanOrEqual(15_000);
    for (let i = 1; i < delays.length; i++) expect(delays[i]).toBeGreaterThanOrEqual(delays[i - 1]);
    await vi.advanceTimersByTimeAsync(5000);
    const elapsed = Date.now() - started;
    const resyncs = orca.posts.filter((p) => p.name === "cb.resync").length;
    expect(resyncs).toBeLessThanOrEqual(Math.floor(elapsed / 5000) + 1);
    expect(resyncs).toBeLessThan(9);
  });

  it("coalesces resync posts closer than 5s apart into one trailing post", async () => {
    const { rt, orca } = setup();
    rt.start(UUID);
    await flush();
    const ws = FakeWS.instances[0];
    ws.open();
    ws.recv({ type: "resync" });
    ws.recv({ type: "resync" });
    ws.recv({ type: "resync" });
    expect(orca.posts.filter((p) => p.name === "cb.resync")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(orca.posts.filter((p) => p.name === "cb.resync")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(orca.posts.filter((p) => p.name === "cb.resync")).toHaveLength(2);
  });

  it.each([4401, 4403])("close code %i stops retrying and tells the panel", async (closeCode) => {
    const { rt, orca } = setup();
    rt.start(UUID);
    await flush();
    const ws = FakeWS.instances[0];
    ws.open();
    ws.drop(closeCode);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeWS.instances).toHaveLength(1);
    expect(orca.posts.some((p) => p.name === "cb.resync")).toBe(true);
    expect(rt.isActive()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("after an auth close, restarting the same workspace is held off for a cooldown", async () => {
    const { rt } = setup();
    rt.start(UUID);
    await flush();
    FakeWS.instances[0].open();
    FakeWS.instances[0].drop(4403);
    rt.start(UUID);
    await flush();
    expect(FakeWS.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(31_000);
    rt.start(UUID);
    await flush();
    expect(FakeWS.instances).toHaveLength(2);
  });

  it("the 15s ready watchdog closes a socket that never becomes ready and reconnects", async () => {
    const { rt } = setup();
    rt.start(UUID);
    await flush();
    const ws = FakeWS.instances[0];
    ws.open();
    await vi.advanceTimersByTimeAsync(14_900);
    expect(ws.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(ws.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1300);
    expect(FakeWS.instances).toHaveLength(2);
  });

  it("stop() while the access token is being fetched never opens a socket", async () => {
    const { rt, upstream } = setup();
    const d = deferred<string>();
    upstream.accessToken.mockReturnValueOnce(d.promise);
    rt.start(UUID);
    await flush();
    rt.stop();
    d.resolve("late-token");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWS.instances).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timers behind after stop()", async () => {
    const { rt } = setup();
    rt.start(UUID);
    await flush();
    const ws = FakeWS.instances[0];
    ws.open();
    ws.recv({ type: "ready" });
    ws.recv({ type: "resync" });
    ws.recv({ type: "resync" });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    rt.stop();
    expect(vi.getTimerCount()).toBe(0);
    // and after a drop that scheduled a reconnect
    rt.start(UUID);
    await flush();
    FakeWS.instances.at(-1)!.drop();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    rt.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends a 'ping' text frame every 30s once ready (presence heartbeat), never before", async () => {
    const { rt } = setup();
    rt.start(UUID);
    await flush();
    const ws = FakeWS.instances[0];
    ws.open();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.sent.filter((x) => x === "ping")).toHaveLength(0); // not ready yet
    ws.recv({ type: "ready" });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(ws.sent.filter((x) => x === "ping")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ws.sent.filter((x) => x === "ping")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ws.sent.filter((x) => x === "ping")).toHaveLength(3);
    rt.stop();
  });

  it("stops pinging when the socket closes or stop() is called, and restarts on the next ready (no leaked timers)", async () => {
    const { rt } = setup();
    rt.start(UUID);
    await flush();
    const first = FakeWS.instances[0];
    first.open();
    first.recv({ type: "ready" });
    first.drop();
    await vi.advanceTimersByTimeAsync(2_000); // the reconnect (1s backoff) fires
    const second = FakeWS.instances.at(-1)!;
    expect(second).not.toBe(first);
    second.open();
    second.recv({ type: "ready" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.sent.filter((x) => x === "ping")).toHaveLength(1);
    expect(first.sent.filter((x) => x === "ping")).toHaveLength(0);
    // a second ready on the same socket must not stack a second timer
    second.recv({ type: "ready" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.sent.filter((x) => x === "ping")).toHaveLength(2);
    rt.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(second.sent.filter((x) => x === "ping")).toHaveLength(2);
  });
});
