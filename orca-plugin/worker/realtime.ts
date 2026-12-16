import type { Upstream } from "./upstream";
import type { WorkerHost } from "./types";

const MIN_DELAY = 1000;
const MAX_DELAY = 30_000;
const READY_TIMEOUT = 15_000;
const STABLE_AFTER = 30_000;
const MIN_RESYNC_GAP = 5000;
const AUTH_COOLDOWN = 30_000;
/** The server records "last seen" from these text frames, so presence needs one while the socket is up. */
const PING_MS = 30_000;

interface WS {
  onopen: ((e?: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code?: number }) => void) | null;
  onerror: ((e?: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}
type WSCtor = new (url: string) => WS;

interface Deps {
  orca: WorkerHost;
  upstream: Pick<Upstream, "accessToken" | "serverUrl">;
  webSocketImpl?: WSCtor;
  random?: () => number;
  onEvent?: (event: unknown) => unknown;
}

/**
 * One WebSocket to /api/v1/ws with first-message auth. Relays events to the panel and asks it to refetch
 * (cb.resync) on a server resync frame and after every reconnect.
 */
export class Realtime {
  private workspaceId: string | null = null;
  private socket: WS | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private generation = 0;
  private connections = 0;
  private live = false;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private pinger: ReturnType<typeof setInterval> | null = null;
  private lastResync = -Infinity;
  private blocked: { workspaceId: string; until: number } | null = null;

  constructor(private deps: Deps) {}

  isActive(): boolean {
    return this.workspaceId !== null;
  }

  start(workspaceId: string): void {
    if (this.blocked && this.blocked.workspaceId === workspaceId && Date.now() < this.blocked.until) return;
    this.stop();
    this.workspaceId = workspaceId;
    this.connections = 0;
    this.attempts = 0;
    void this.connect(this.generation);
  }

  stop(): void {
    this.generation++;
    this.workspaceId = null;
    for (const t of [this.timer, this.watchdog, this.stableTimer, this.resyncTimer]) if (t) clearTimeout(t);
    this.timer = this.watchdog = this.stableTimer = this.resyncTimer = null;
    this.stopPing();
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onclose = null;
      s.onmessage = null;
      s.onopen = null;
      s.onerror = null;
      try {
        s.close();
      } catch {
        // already closed
      }
    }
  }

  private async connect(gen: number): Promise<void> {
    const workspaceId = this.workspaceId;
    if (gen !== this.generation || !workspaceId) return;
    let token: string;
    try {
      token = await this.deps.upstream.accessToken();
    } catch (e: any) {
      if (gen !== this.generation) return;
      if (e?.code === "signed_out" || e?.code === "no_server") return; // nothing to reconnect to
      this.schedule(gen);
      return;
    }
    if (gen !== this.generation) return;
    const server = this.deps.upstream.serverUrl();
    if (!server) return;
    const url = new URL("/api/v1/ws", server);
    url.protocol = server.protocol === "https:" ? "wss:" : "ws:";
    const Impl = this.deps.webSocketImpl ?? (globalThis.WebSocket as unknown as WSCtor);
    let ws: WS;
    try {
      ws = new Impl(url.toString());
    } catch {
      this.schedule(gen);
      return;
    }
    this.socket = ws;
    this.live = false;
    const isReconnect = this.connections++ > 0;
    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token, workspace_id: workspaceId }));
    ws.onmessage = (e) => this.onFrame(gen, e.data, isReconnect);
    ws.onerror = () => {};
    ws.onclose = (e) => {
      if (gen !== this.generation) return;
      if (this.watchdog) clearTimeout(this.watchdog);
      if (this.stableTimer) clearTimeout(this.stableTimer);
      this.watchdog = this.stableTimer = null;
      this.stopPing();
      this.socket = null;
      this.live = false;
      if (e?.code === 4401 || e?.code === 4403) {
        // The server refused our credentials or role: retrying cannot help. Let the panel re-check the session.
        this.blocked = { workspaceId, until: Date.now() + AUTH_COOLDOWN };
        this.stop();
        this.deps.orca.panels.post("cb.resync", {});
        return;
      }
      this.schedule(gen);
    };
    this.watchdog = setTimeout(() => {
      if (gen === this.generation && this.socket === ws) ws.close(); // never became ready: force a retry
    }, READY_TIMEOUT);
  }

  private onFrame(gen: number, data: unknown, isReconnect: boolean): void {
    if (gen !== this.generation) return;
    let msg: any;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    switch (msg?.type) {
      case "ready":
        this.live = true;
        if (this.watchdog) clearTimeout(this.watchdog);
        this.watchdog = null;
        if (this.stableTimer) clearTimeout(this.stableTimer);
        this.stableTimer = setTimeout(() => {
          this.stableTimer = null;
          if (gen === this.generation) this.attempts = 0; // only a connection that stayed up resets the backoff
        }, STABLE_AFTER);
        this.startPing(gen);
        if (isReconnect) this.postResync();
        break;
      case "resync":
        this.postResync();
        break;
      case "event":
        this.deps.orca.panels.post("cb.event", msg.event ?? {});
        if (!this.live) break; // only events after the server said ready are live
        try {
          Promise.resolve(this.deps.onEvent?.(msg.event)).catch(() => {});
        } catch {
          // a notification problem must never disturb the stream
        }
        break;
      default:
        break; // ping and unknown frames
    }
  }

  private startPing(gen: number): void {
    this.stopPing();
    this.pinger = setInterval(() => {
      const ws = this.socket;
      if (gen !== this.generation || !ws || !this.live) return;
      try {
        ws.send("ping");
      } catch {
        // a dead socket is handled by its close event
      }
    }, PING_MS);
  }

  private stopPing(): void {
    if (this.pinger) clearInterval(this.pinger);
    this.pinger = null;
  }

  /** At most one cb.resync per MIN_RESYNC_GAP; extra requests collapse into one trailing post. */
  private postResync(): void {
    const wait = this.lastResync + MIN_RESYNC_GAP - Date.now();
    if (wait <= 0) {
      this.lastResync = Date.now();
      this.deps.orca.panels.post("cb.resync", {});
    } else if (!this.resyncTimer) {
      this.resyncTimer = setTimeout(() => {
        this.resyncTimer = null;
        this.lastResync = Date.now();
        this.deps.orca.panels.post("cb.resync", {});
      }, wait);
    }
  }

  private schedule(gen: number): void {
    if (gen !== this.generation) return;
    const base = Math.min(MAX_DELAY, MIN_DELAY * 2 ** this.attempts);
    this.attempts++;
    const rnd = (this.deps.random ?? Math.random)();
    const delay = Math.min(MAX_DELAY, Math.max(MIN_DELAY, Math.round(base * (0.8 + 0.4 * rnd))));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect(gen);
    }, delay);
  }
}
