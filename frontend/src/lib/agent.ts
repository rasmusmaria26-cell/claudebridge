export function suggestedAgentName(displayName?: string | null, fallback = ""): string {
  if (!displayName) return fallback;
  const slug = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  return slug ? `${slug}-claude` : fallback;
}
