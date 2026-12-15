import type { WorkerHost } from "../worker/types";

export interface FakeOrca extends WorkerHost {
  secrets: Map<string, string>;
  storage: Map<string, unknown>;
  settings: Record<string, unknown>;
  posts: { name: string; payload: unknown }[];
  handlers: Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>;
  hostCalls: string[];
  protection: "os-keyring" | "unavailable";
  logs: string[];
  fail: Set<string>;
  available: Set<string>;
  notifications: { title: string; body?: string }[];
  context: unknown;
  workspaces: { id: string }[];
  opened: { workspaceId: string; path: string }[];
}

export function makeOrca(opts: { protection?: "os-keyring" | "unavailable"; settings?: Record<string, unknown> } = {}): FakeOrca {
  const o: FakeOrca = {
    secrets: new Map(),
    storage: new Map(),
    settings: { ...(opts.settings ?? {}) },
    posts: [],
    handlers: new Map(),
    hostCalls: [],
    protection: opts.protection ?? "os-keyring",
    logs: [],
    fail: new Set(),
    available: new Set(["notifications.show", "workspace.readContext"]),
    notifications: [],
    context: null,
    workspaces: [],
    opened: [],
    log(m: string) {
      o.logs.push(m);
    },
    host: {
      has: (name: string) => o.available.has(name),
      async call(name: string, params?: any) {
        o.hostCalls.push(name);
        if (o.fail.has(name)) throw Object.assign(new Error("forced failure " + name), { code: "unavailable" });
        switch (name) {
          case "secrets.protection":
            return { status: o.protection };
          case "secrets.get":
            return { value: o.secrets.get(params.key) ?? null };
          case "secrets.set":
            if (o.protection !== "os-keyring") throw Object.assign(new Error("unavailable"), { code: "unavailable" });
            o.secrets.set(params.key, params.value);
            return { ok: true };
          case "secrets.delete":
            o.secrets.delete(params.key);
            return { ok: true };
          case "storage.get":
            return { value: o.storage.has(params.key) ? o.storage.get(params.key) : null };
          case "storage.set":
            o.storage.set(params.key, params.value);
            return { ok: true };
          case "settings.get":
            return { settings: o.settings };
          case "settings.set":
            o.settings[params.key] = params.value;
            return { ok: true };
          case "notifications.show":
            o.notifications.push({ title: params.title, body: params.body });
            return { delivered: true };
          case "workspace.readContext":
            return o.context;
          case "workspace.list":
            return { workspaces: o.workspaces, truncated: false };
          case "editor.open":
            o.opened.push({ workspaceId: params.workspaceId, path: params.path });
            return { opened: true };
          default:
            throw new Error("unexpected host call " + name);
        }
      },
    },
    panels: {
      handle(name: string, fn: any) {
        o.handlers.set(name, fn);
      },
      post(name: string, payload: unknown) {
        o.posts.push({ name, payload });
      },
    },
  };
  return o;
}

export function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export const UUID = "3f2b8a1c-5d4e-4f60-8a7b-9c0d1e2f3a4b";
export const UUID2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: any;
  redirect?: string;
}

/** A fetch mock driven by a route function; records every call. */
export function makeFetch(route: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (input: any, init: any = {}) => {
    const call: Call = {
      method: init.method ?? "GET",
      url: String(input),
      headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])),
      body: init.body ? JSON.parse(init.body) : undefined,
      redirect: init.redirect,
    };
    calls.push(call);
    return route(call);
  }) as unknown as typeof fetch;
  return { fn, calls };
}
