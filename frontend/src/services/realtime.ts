import type { LiveEvent } from "../types/api";

export type ConnectionState = "idle" | "connecting" | "open" | "reconnecting" | "closed";

export interface RealtimeOptions {
  workspaceId: string;
  /** Returns a current access token (refreshing it if needed). */
  getToken: () => Promise<string | null> | string | null;
  onEvent: (event: LiveEvent) => void;
  onState: (state: ConnectionState) => void;
  /** Called when the server asked the client to refetch everything (missed events). */
  onResync?: () => void;
  url?: string;
  /** Injected for tests. */
  WebSocketImpl?: typeof WebSocket;
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
}

const AUTH_FAILED = 4401;
const FORBIDDEN = 4403;

export function defaultSocketUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${window.location.host}/api/v1/ws`;
}

/**
 * WebSocket client that authenticates with a first message, reconnects with exponential
 * backoff and jitter, and tells the UI when events may have been missed so it can refetch.
 */
export class RealtimeClient {
  private socket: WebSocket | null = null;
  private attempts = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private everOpened = false;

  constructor(private opts: RealtimeOptions) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.socket?.close();
    this.socket = null;
    this.opts.onState("closed");
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.opts.onState(this.attempts === 0 && !this.everOpened ? "connecting" : "reconnecting");
    const Impl = this.opts.WebSocketImpl ?? WebSocket;
    const token = await this.opts.getToken();
    if (this.stopped) return;
    if (!token) return this.scheduleRetry();
    const socket = new Impl(this.opts.url ?? defaultSocketUrl());
    this.socket = socket;
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: "auth", token, workspace_id: this.opts.workspaceId }));
    };
    socket.onmessage = (ev: MessageEvent) => {
      let msg: { type: string; event?: LiveEvent };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === "ready") {
        const reconnected = this.everOpened;
        this.attempts = 0;
        this.everOpened = true;
        this.opts.onState("open");
        // Anything that happened while we were disconnected is unknown: refetch.
        if (reconnected) this.opts.onResync?.();
      } else if (msg.type === "event" && msg.event) {
        this.opts.onEvent(msg.event);
      } else if (msg.type === "resync") {
        this.opts.onResync?.();
      } else if (msg.type === "ping") {
        socket.send("ping");
      }
    };
    socket.onclose = (ev: CloseEvent) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.stopped) return;
      if (ev.code === FORBIDDEN) {
        this.opts.onState("closed"); // not allowed to watch this workspace: do not hammer the server
        return;
      }
      if (ev.code === AUTH_FAILED) this.attempts = Math.max(this.attempts, 1);
      this.scheduleRetry();
    };
    socket.onerror = () => {
      /* onclose follows and handles the retry */
    };
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    this.opts.onState("reconnecting");
    const base = this.opts.baseDelayMs ?? 1000;
    const max = this.opts.maxDelayMs ?? 30000;
    const rand = this.opts.random ?? Math.random;
    const delay = Math.min(max, base * 2 ** this.attempts) * (0.5 + rand() / 2);
    this.attempts += 1;
    this.timer = setTimeout(() => void this.connect(), delay);
  }
}
