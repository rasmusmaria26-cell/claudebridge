import type { WorkerHost } from "./types";

export const DEFAULT_SERVER = "http://127.0.0.1:8010";
export const LOCAL_SERVER = DEFAULT_SERVER;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
const LOCAL_DASHBOARD_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Validates a server-announced dashboard URL and normalizes it to its origin, or null. */
export function safeDashboardOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.username || u.password) return null;
    const host = u.hostname.toLowerCase();
    const ok = u.protocol === "https:" || (u.protocol === "http:" && LOCAL_DASHBOARD_HOSTS.has(host));
    return ok && u.hostname ? u.origin : null;
  } catch {
    return null;
  }
}

function bad(): Error {
  return Object.assign(new Error("invalid_server_url"), { code: "invalid_server_url" });
}

/**
 * Accepts http only for localhost/127.0.0.1, https for everything else; rejects userinfo, other schemes,
 * empty input and query/fragment. The result is reduced to its origin, so the worker only ever talks to
 * one scheme://host:port.
 */
export function validateServerUrl(input: string): URL {
  if (typeof input !== "string") throw bad();
  const trimmed = input.trim();
  if (!trimmed) throw bad();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw bad();
  }
  if (u.username || u.password) throw bad();
  if (u.search || u.hash) throw bad();
  if (u.protocol === "http:") {
    if (!LOCAL_HOSTS.has(u.hostname)) throw bad();
  } else if (u.protocol !== "https:") {
    throw bad();
  }
  if (!u.hostname) throw bad();
  return new URL(u.origin);
}

/** The server URL from the plugin setting (settings:own); the manifest default is the local backend. */
export async function loadServerSetting(orca: WorkerHost): Promise<string> {
  try {
    const r = await orca.host.call("settings.get", {});
    const v = r?.settings?.server;
    return typeof v === "string" && v.trim() ? v : DEFAULT_SERVER;
  } catch {
    return DEFAULT_SERVER;
  }
}

export async function saveServerSetting(orca: WorkerHost, url: URL): Promise<boolean> {
  try {
    await orca.host.call("settings.set", { key: "server", value: url.origin });
    return true;
  } catch {
    orca.log("could not persist the server setting");
    return false;
  }
}

export function isLocalServer(url: URL): boolean {
  return url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
}

/** The remembered hosted (https) server, or null. Anything invalid or local counts as "not set". */
export async function loadHostedSetting(orca: WorkerHost): Promise<string | null> {
  try {
    const r = await orca.host.call("settings.get", {});
    const v = r?.settings?.hostedServer;
    if (typeof v !== "string" || !v.trim()) return null;
    const u = validateServerUrl(v);
    return isLocalServer(u) ? null : u.origin;
  } catch {
    return null;
  }
}

/** Best effort: remembering the hosted address is a convenience and never blocks a sign-in. */
export async function saveHostedSetting(orca: WorkerHost, url: URL): Promise<void> {
  if (isLocalServer(url)) return;
  try {
    await orca.host.call("settings.set", { key: "hostedServer", value: url.origin });
  } catch {
    orca.log("could not persist the hosted server setting");
  }
}
