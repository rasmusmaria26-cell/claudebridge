import { act, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, vi } from "vitest";
import App from "../App";
import { AuthProvider } from "../context/AuthContext";
import { tokenStore } from "../services/api";
import type { LiveEvent } from "../types/api";

/** A WebSocket the test drives by hand. */
export class FakeSocket {
  static instances: FakeSocket[] = [];
  static reset() {
    FakeSocket.instances = [];
  }
  static get last(): FakeSocket {
    return FakeSocket.instances[FakeSocket.instances.length - 1];
  }
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  closed = false;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  // --- test controls ---
  open() {
    act(() => this.onopen?.());
  }
  message(obj: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(obj) } as MessageEvent));
  }
  ready() {
    this.open();
    this.message({ type: "ready", workspace_id: "ws-1" });
  }
  event(partial: Partial<LiveEvent> & { kind: string }) {
    this.message({
      type: "event",
      event: { workspace_id: "ws-1", resource_type: null, resource_id: null, data: {}, ts: new Date().toISOString(), ...partial },
    });
  }
  serverClose(code = 1006) {
    act(() => this.onclose?.({ code } as CloseEvent));
  }
}

export type Handler = (req: { url: URL; method: string; body: any }) => unknown | { __status: number; body?: unknown };
export const status = (code: number, body?: unknown) => ({ __status: code, body });

export const ME = {
  user: { id: "u1", email: "ann@example.com", display_name: "Ann" },
  workspaces: [{ id: "ws-1", name: "Ann's workspace", role: "owner" }],
};

/** Replaces fetch with a tiny router: keys look like "GET /overview" (relative to /api/v1). */
export function installApi(routes: Record<string, Handler>) {
  const calls: { method: string; path: string; body: any }[] = [];
  const all: Record<string, Handler> = {
    "POST /auth/refresh": () => ({ access_token: "at", refresh_token: "rt2", token_type: "bearer", expires_in: 900 }),
    "GET /auth/me": () => ME,
    ...routes,
  };
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const handler = all[`${method} ${path}`];
    if (!handler) return new Response(JSON.stringify({ error: { code: "not_found", message: `no route ${method} ${path}` } }), { status: 404 });
    const out = handler({ url, method, body }) as { __status?: number; body?: unknown; __headers?: Record<string, string> } | undefined;
    if (out && typeof out === "object" && "__status" in out) {
      return new Response(out.body === undefined ? null : JSON.stringify(out.body), { status: out.__status, headers: out.__headers });
    }
    return new Response(JSON.stringify(out ?? {}), { status: 200 });
  });
  return { spy, calls, count: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path).length };
}

export const SOCKET_OPTIONS = { WebSocketImpl: FakeSocket as unknown as typeof WebSocket, baseDelayMs: 1, maxDelayMs: 5, random: () => 0, url: "ws://test/api/v1/ws" };

export async function renderApp(path: string, routes: Record<string, Handler>, opts: { connect?: boolean } = {}) {
  FakeSocket.reset();
  localStorage.setItem("claudebridge.refresh", "rt");
  tokenStore.access = null;
  const api = installApi(routes);
  const utils = render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <App socketOptions={SOCKET_OPTIONS} />
      </AuthProvider>
    </MemoryRouter>,
  );
  if (opts.connect !== false) {
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
    FakeSocket.last.ready();
  }
  return { ...utils, api };
}
