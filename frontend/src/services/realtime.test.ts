import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSocket } from "../test/harness";
import { RealtimeClient, type ConnectionState } from "./realtime";

function setup(overrides: Partial<ConstructorParameters<typeof RealtimeClient>[0]> = {}) {
  const states: ConnectionState[] = [];
  const events: unknown[] = [];
  const onResync = vi.fn();
  const client = new RealtimeClient({
    workspaceId: "ws-1",
    getToken: () => "tok",
    onEvent: (e) => events.push(e),
    onState: (s) => states.push(s),
    onResync,
    url: "ws://test",
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    baseDelayMs: 1000,
    maxDelayMs: 8000,
    random: () => 1, // full delay, no jitter
    ...overrides,
  });
  return { client, states, events, onResync };
}

beforeEach(() => {
  FakeSocket.reset();
  vi.useFakeTimers();
});

describe("RealtimeClient", () => {
  it("authenticates with a first message (token never goes in the URL) and delivers events", async () => {
    const { client, states, events } = setup();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const sock = FakeSocket.last;
    expect(sock.url).toBe("ws://test");
    sock.open();
    expect(JSON.parse(sock.sent[0])).toEqual({ type: "auth", token: "tok", workspace_id: "ws-1" });
    expect(states).toEqual(["connecting"]);
    sock.message({ type: "ready" });
    expect(states.at(-1)).toBe("open");
    sock.event({ kind: "task.created" });
    expect(events).toHaveLength(1);
    expect((events[0] as { kind: string }).kind).toBe("task.created");
  });

  it("reconnects with exponential backoff and asks for a resync once it is back", async () => {
    const { client, states, onResync } = setup();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.last.ready();
    expect(onResync).not.toHaveBeenCalled(); // first connect needs no resync

    FakeSocket.last.serverClose(1006);
    expect(states.at(-1)).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); // base delay 1000ms
    expect(FakeSocket.instances).toHaveLength(2);

    FakeSocket.last.serverClose(1006); // fails again before ready: delay doubles
    await vi.advanceTimersByTimeAsync(1999);
    expect(FakeSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.instances).toHaveLength(3);

    FakeSocket.last.ready();
    expect(states.at(-1)).toBe("open");
    expect(onResync).toHaveBeenCalledTimes(1); // events may have been missed while offline

    // A successful connection resets the backoff.
    FakeSocket.last.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.instances).toHaveLength(4);
  });

  it("caps the backoff delay", async () => {
    const { client } = setup({ baseDelayMs: 1000, maxDelayMs: 4000 });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 6; i++) {
      FakeSocket.last.serverClose(1006);
      await vi.advanceTimersByTimeAsync(4000);
    }
    expect(FakeSocket.instances.length).toBe(7); // every wait was <= 4s
  });

  it("stops retrying when the server says the workspace is forbidden", async () => {
    const { client, states } = setup();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.last.open();
    FakeSocket.last.serverClose(4403);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(states.at(-1)).toBe("closed");
  });

  it("answers server pings and honours explicit resync requests", async () => {
    const { client, onResync } = setup();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.last.ready();
    FakeSocket.last.message({ type: "ping" });
    expect(FakeSocket.last.sent.at(-1)).toBe("ping");
    FakeSocket.last.message({ type: "resync" });
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it("ignores malformed frames", async () => {
    const { client, events } = setup();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.last.ready();
    FakeSocket.last.onmessage?.({ data: "not json" } as MessageEvent);
    expect(events).toHaveLength(0);
  });

  it("stop() closes the socket and cancels any pending retry", async () => {
    const { client, states } = setup();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.last.ready();
    FakeSocket.last.serverClose(1006);
    client.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(states.at(-1)).toBe("closed");
  });

  it("keeps retrying while no access token is available, then connects", async () => {
    let token: string | null = null;
    const { client } = setup({ getToken: () => token });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(0);
    token = "fresh";
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.instances).toHaveLength(1);
    FakeSocket.last.open();
    expect(JSON.parse(FakeSocket.last.sent[0]).token).toBe("fresh");
  });
});
