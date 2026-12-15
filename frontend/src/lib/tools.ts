import type { Agent } from "../types/api";

export type ToolKey = "claude" | "codex" | "agy";

/** The coding tools an agent can run on. `color` is the accent for that tool wherever it appears. */
/** `fill` is how much of the badge the mark covers; some official files have a wide empty margin. */
export const TOOLS: Record<ToolKey, { label: string; color: string; fill: number }> = {
  claude: { label: "Claude", color: "#D97757", fill: 0.66 },
  codex: { label: "Codex", color: "#10A37F", fill: 1.35 },
  agy: { label: "Antigravity", color: "#4C8DF6", fill: 0.66 },
};

const FILES: Record<ToolKey, string> = { claude: "claude", codex: "codex", agy: "antigravity" };

// Official brand marks live in src/assets/tools/*.svg. A missing file falls back to a letter badge.
const urls = import.meta.glob("../assets/tools/*.svg", { eager: true, query: "?url", import: "default" }) as Record<string, string>;

export function isToolKey(v: unknown): v is ToolKey {
  return v === "claude" || v === "codex" || v === "agy";
}

export function toolIconUrl(tool: ToolKey): string | undefined {
  return urls[`../assets/tools/${FILES[tool]}.svg`];
}

/** Which tool backs this agent, from its self-reported health or declared executor. Null when unknown. */
export function toolKeyOf(agent: Agent | undefined | null): ToolKey | null {
  if (!agent) return null;
  if (agent.runner_health?.mode === "interactive_hook") return "claude";
  const exec = agent.runner_health?.executor ?? agent.executor;
  return isToolKey(exec) ? exec : null;
}
