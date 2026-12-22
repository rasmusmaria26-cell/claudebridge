export function suggestedAgentName(displayName?: string | null, fallback = ""): string {
  if (!displayName) return fallback;
  const slug = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  return slug ? `${slug}-claude` : fallback;
}

/** "you" for your own bot, otherwise the owner's display name; null when unknown. */
export function ownerLabel(agent: { owner_id?: string | null; owner_name?: string | null }, meId?: string | null): string | null {
  if (meId && agent.owner_id === meId) return "you";
  return agent.owner_name || null;
}

/** "name · owner" for a picker option. */
export function agentOptionLabel(agent: { name: string; owner_id?: string | null; owner_name?: string | null }, meId?: string | null): string {
  const owner = ownerLabel(agent, meId);
  return owner ? `${agent.name} · ${owner}` : agent.name;
}
