import type { GraphLane, GraphRow, GraphTask } from "../components/charts";
import type { Agent, Task } from "../types/api";
import { toolKeyOf } from "./tools";

/**
 * A "commander" is an agent that directs others (`commander_id` on the agent). Without one, or if the
 * commander is not in the list, the agent is its own commander. Returns the commander's name.
 */
export function commanderOf(agent: Agent, byId: Map<string, Agent>): string {
  const lead = agent.commander_id ? byId.get(agent.commander_id) : undefined;
  return lead && lead.id !== agent.id ? lead.name : agent.name;
}

export const UNASSIGNED_LANE = "Unassigned";

/** Groups tasks into one lane per commander and one row per agent, so each unit reads as its own flowchart. */
export function buildLanes(tasks: Task[], agents: Agent[]): { lanes: GraphLane[]; graphTasks: GraphTask[] } {
  const byName = new Map(agents.map((a) => [a.name, a]));
  const byId = new Map(agents.map((a) => [a.id, a]));
  const placed = tasks.map((t) => {
    const a = t.assigned_agent_id ? byId.get(t.assigned_agent_id) : undefined;
    return { t, agent: a, lane: a ? commanderOf(a, byId) : UNASSIGNED_LANE };
  });
  const members = new Map<string, Set<string>>();
  for (const { lane, agent } of placed) {
    if (!members.has(lane)) members.set(lane, new Set());
    if (agent) members.get(lane)!.add(agent.name);
  }
  const names = [...members.keys()].sort((a, b) => (a === UNASSIGNED_LANE ? 1 : b === UNASSIGNED_LANE ? -1 : a.localeCompare(b)));
  const rowOf = (a: Agent, lead: string): GraphRow => ({ key: a.name, name: a.name, role: a.role, tool: toolKeyOf(a), commander: a.name === lead });
  const lanes = names.map((name): GraphLane => {
    if (name === UNASSIGNED_LANE) return { key: name, label: "Unassigned" };
    const subs = [...(members.get(name) ?? [])].filter((n) => n !== name).sort();
    const rows = [name, ...subs].map((n) => byName.get(n)).filter((a): a is Agent => !!a).map((a) => rowOf(a, name));
    return { key: name, label: `${name}'s unit`, rows };
  });
  const graphTasks = placed.map(({ t, agent, lane }): GraphTask => ({
    id: t.id, title: t.title, status: t.status, dependencies: t.dependencies, lane, row: agent?.name, tool: toolKeyOf(agent),
  }));
  return { lanes, graphTasks };
}
