/**
 * Post-login return path. Only a same-origin relative path is honoured: it must start with a single "/",
 * and contain no backslash, control character or scheme-like prefix. Anything else falls back to "/".
 */
export function safeNextPath(next: string | null | undefined): string {
  if (!next || typeof next !== "string") return "/";
  if (!next.startsWith("/") || next.startsWith("//")) return "/";
  if (/[\\\u0000-\u001f\u007f]/.test(next)) return "/";
  // Browsers treat "/%5C" style tricks as literal, but reject encoded slashes/backslashes at the start anyway.
  if (/^\/(%2f|%5c)/i.test(next)) return "/";
  return next;
}
