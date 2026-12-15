const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/** Strips control characters, collapses whitespace and caps the length. Returns "" for non-strings. */
export function cleanText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  const s = v.replace(/\s+/g, " ").replace(CONTROL, "").trim();
  return s.length <= max ? s : s.slice(0, max).trim();
}

export function cleanOrNull(v: unknown, max: number): string | null {
  const s = cleanText(v, max);
  return s === "" ? null : s;
}
