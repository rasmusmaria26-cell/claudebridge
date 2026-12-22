/**
 * The web dashboard link shown in "More". It is derived from the session's current server, and is
 * only ever an https origin or an http origin on this machine, with no credentials, path or query.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function dashboardUrl(server: string | null | undefined): string | null {
  if (!server) return null;
  try {
    const u = new URL(server);
    if (u.username || u.password) return null;
    const host = u.hostname.toLowerCase();
    const ok = u.protocol === "https:" || (u.protocol === "http:" && LOCAL_HOSTS.has(host));
    return ok ? u.origin : null;
  } catch {
    return null;
  }
}
