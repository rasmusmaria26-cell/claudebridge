/** Helpers for the browser device-code pairing page. Nothing here trusts a server-provided URL. */

export const LOOPBACK_MIN_PORT = 1024;
export const LOOPBACK_MAX_PORT = 65535;

/**
 * The runner's local confirmation URL. Built here from an integer port in range and a fixed path; the bind
 * token travels in the fragment (never sent over HTTP) and is fragment-encoded. Returns null if either input
 * is unusable, in which case the caller must not redirect.
 */
export function buildLoopbackUrl(port: unknown, bindToken: unknown): string | null {
  if (typeof port !== "number" || !Number.isInteger(port)) return null;
  if (port < LOOPBACK_MIN_PORT || port > LOOPBACK_MAX_PORT) return null;
  if (typeof bindToken !== "string" || bindToken.length === 0) return null;
  return `http://127.0.0.1:${port}/approved#bind=${encodeURIComponent(bindToken)}`;
}

/** Upper-case, drop everything but letters and digits: "abcd-efgh" -> "ABCDEFGH". */
export function normalizeCode(code: string): string {
  return code.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

/** Indirection so tests can observe the hand-off to the runner without a real navigation. */
export const redirector = {
  go(url: string) {
    window.location.assign(url);
  },
};

export function agoText(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "just now";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s} seconds ago`;
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`;
  return `${Math.round(s / 3600)} hours ago`;
}
