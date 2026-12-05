import type { GraphLane, GraphTask } from "../components/charts";
import { toolName } from "../pages/AgentsPage";
import type { Agent, Task } from "../types/api";

/**
 * A "commander" is an agent that directs others. An agent says who commands it with
 * `capabilities.commander = "<agent name>"`; without it (or with an unknown name) it is its own commander.
 */
export function commanderOf(agent: Agent, byName: Map<string, Agent>): string {
  const c = agent.capabilities?.commander;
  return typeof c === "string" && c !== agent.name && byName.has(c) ? c : agent.name;
}

export const UNASSIGNED_LANE = "Unassigned";

/** Groups tasks into one lane per commander, so each commander's work reads as its own flowchart. */
export function buildLanes(tasks: Task[], agents: Agent[]): { lanes: GraphLane[]; graphTasks: GraphTask[] } {
  const byName = new Map(agents.map((a) => [a.name, a]));
  const byId = new Map(agents.map((a) => [a.id, a]));
  const laneOfTask = (t: Task): { lane: string; who?: string } => {
    const a = t.assigned_agent_id ? byId.get(t.assigned_agent_id) : undefined;
    return a ? { lane: commanderOf(a, byName), who: a.name } : { lane: UNASSIGNED_LANE };
  };
  const placed = tasks.map((t) => ({ t, ...laneOfTask(t) }));
  const members = new Map<string, Set<string>>();
  for (const { lane, who } of placed) {
    if (!members.has(lane)) members.set(lane, new Set());
    if (who) members.get(lane)!.add(who);
  }
  const names = [...members.keys()].sort((a, b) => (a === UNASSIGNED_LANE ? 1 : b === UNASSIGNED_LANE ? -1 : a.localeCompare(b)));
  const lanes = names.map((name): GraphLane => {
    const lead = byName.get(name);
    const subs = [...(members.get(name) ?? [])].filter((n) => n !== name).sort();
    const tool = lead ? toolName(lead) : null;
    const parts = [tool, subs.length ? `with ${subs.map((n) => `${n}${byName.get(n) && toolName(byName.get(n)!) ? ` (${toolName(byName.get(n)!)})` : ""}`).join(", ")}` : null];
    return { key: name, label: name === UNASSIGNED_LANE ? "Unassigned" : `${name} · commander`, detail: parts.filter(Boolean).join(" · ") || undefined };
  });
  const graphTasks = placed.map(({ t, lane, who }): GraphTask => ({
    id: t.id, title: t.title, status: t.status, dependencies: t.dependencies, lane, assignee: who,
  }));
  return { lanes, graphTasks };
}
