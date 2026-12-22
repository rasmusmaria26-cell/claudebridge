import { motion } from "framer-motion";
import { Link } from "react-router-dom";
import { EmptyState, ErrorState, LoadingRows, Mono, PageHeader, Panel, StatusPill, Tag, cx } from "../components/ui";
import { relativeTime, useNow } from "../hooks/useNow";
import { useAuth } from "../context/AuthContext";
import { useAgents } from "../hooks/useWorkspaceData";
import { ToolIcon } from "../components/ToolIcon";
import { ownerLabel } from "../lib/agent";
import { toolKeyOf } from "../lib/tools";
import type { Agent } from "../types/api";

const TOOL_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };

/** Which coding tool backs this agent, from its self-reported health. Null when unknown. */
export function toolName(agent: Agent): string | null {
  if (agent.runner_health?.mode === "interactive_hook") return "Claude Code";
  const exec = agent.runner_health?.executor;
  return typeof exec === "string" ? (TOOL_NAMES[exec] ?? exec) : null;
}

/** What the runner is doing, derived from its self-reported health (distinct from "online"). */
export function runnerLabel(agent: Agent): string {
  if (agent.status === "offline") return "disconnected";
  if (agent.runner_health?.mode === "interactive_hook") return "interactive · Claude Code";
  const state = agent.runner_health?.runner_state;
  if (typeof state === "string") {
    if (agent.runner_health?.claude_active === true) return `executing · ${toolName(agent) ?? "Claude"} active`;
    return state;
  }
  return agent.status === "busy" ? "executing" : "idle";
}

function AgentRow({ agent, now, meId }: { agent: Agent; now: number; meId?: string | null }) {
  const caps = Object.entries(agent.capabilities ?? {});
  const offline = agent.status === "offline";
  const initials = agent.name.slice(0, 2).toUpperCase();
  return (
    <motion.li
      layout
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.15 }}
      className="liquid-row group grid grid-cols-1 gap-4 px-5 py-4.5 md:grid-cols-[1.45fr_0.95fr_1.4fr_0.8fr_1.6fr] md:items-center"
      data-testid={`agent-${agent.name}`}
    >
      <div className="flex min-w-0 items-center gap-3 transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:translate-x-1">
        {toolKeyOf(agent) ? (
          <span className={cx("transition-transform duration-300 group-hover:scale-105", offline && "opacity-45")}>
            <ToolIcon tool={toolKeyOf(agent)!} size={32} />
          </span>
        ) : (
          <div
            className={cx(
              "grid h-8 w-8 shrink-0 place-items-center rounded-md border font-mono text-[11px] font-semibold transition-all duration-300 group-hover:scale-105",
              offline ? "border-line bg-canvas text-faint" : "border-accent/35 bg-accent/10 text-accent group-hover:border-accent/60",
            )}
            aria-hidden
          >
            {initials}
          </div>
        )}
        <div className="min-w-0">
          <p className="font-display truncate text-sm font-medium text-ink">{agent.name}</p>
          <p className="truncate text-xs text-muted">
            {agent.role}
            {ownerLabel(agent, meId) ? ` · ${ownerLabel(agent, meId)}` : ""}
            {toolName(agent) ? ` · ${toolName(agent)}` : ""}
            {agent.runner_version ? ` · runner ${agent.runner_version}` : ""}
          </p>
        </div>
      </div>
      <div><StatusPill status={agent.status} /></div>
      <div className="min-w-0 text-sm">
        <p className="font-mono text-[11px] text-faint">{runnerLabel(agent)}</p>
        {agent.current_task ? (
          <Link to="/tasks" className="mt-0.5 block truncate text-ink hover:text-accent" title={agent.current_task.title}>
            {agent.current_task.title}
          </Link>
        ) : (
          <span className="text-muted">No active task</span>
        )}
        {typeof agent.runner_health?.current_branch === "string" && agent.runner_health.current_branch && (
          <p className="mt-0.5 truncate font-mono text-[11px] text-accent" title="Git branch being worked on" data-testid={`branch-${agent.name}`}>
            ⎇ {agent.runner_health.current_branch}
          </p>
        )}
      </div>
      <Mono>{relativeTime(agent.last_seen_at, now)}</Mono>
      <div className="flex flex-wrap gap-1.5">
        {caps.length === 0 ? (
          <span className="text-xs text-faint">—</span>
        ) : (
          caps.slice(0, 6).map(([k, v]) => (
            <Tag key={k}>{typeof v === "boolean" ? k : `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`}</Tag>
          ))
        )}
      </div>
    </motion.li>
  );
}

export default function AgentsPage() {
  const agents = useAgents();
  const { me } = useAuth();
  const now = useNow();
  const list = agents.data ?? [];
  const online = list.filter((a) => a.status !== "offline").length;
  return (
    <>
      <PageHeader title="Agents" subtitle={agents.data ? `${online} of ${list.length} connected` : undefined} />
      <Panel flush>
        {agents.loading ? (
          <div className="p-4"><LoadingRows rows={3} label="Loading agents" /></div>
        ) : agents.error && !agents.data ? (
          <div className="p-4"><ErrorState error={agents.error} onRetry={agents.refetch} /></div>
        ) : list.length === 0 ? (
          <div className="space-y-4 p-4">
            <EmptyState
              title="No agents yet"
              hint="Register an agent in Settings to get its credential, then connect its runner."
              action={<Link to="/settings" className="liquid-pill px-4 py-1.5 text-sm text-accent hover:text-ink">Go to Settings ↗</Link>}
            />
            <div className="grid gap-4 border-t border-white/10 pt-4 md:grid-cols-3">
              <div className="liquid-glass-soft liquid-hover rounded-xl p-4">
                <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-accent">Runner Mode</p>
                <p className="mt-1.5 text-sm text-muted">Background workers poll assigned tasks, run Claude Code in isolated git worktrees, and report test evidence.</p>
              </div>
              <div className="liquid-glass-soft liquid-hover rounded-xl p-4">
                <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-accent">MCP Interactive</p>
                <p className="mt-1.5 text-sm text-muted">Connect local Claude Code terminals via HTTP MCP to message peers, query memory, and submit results.</p>
              </div>
              <div className="liquid-glass-soft liquid-hover rounded-xl p-4">
                <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-accent">Live Heartbeats</p>
                <p className="mt-1.5 text-sm text-muted">Presence updates automatically via WebSockets, showing idle, busy, and active task telemetry.</p>
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="hidden grid-cols-[1.45fr_0.95fr_1.4fr_0.8fr_1.6fr] gap-3 border-b border-line bg-surface/60 px-4 py-2.5 font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-faint md:grid">
              <span>Agent</span><span>Status</span><span>Runner / current task</span><span>Heartbeat</span><span>Capabilities</span>
            </div>
            <ul className="divide-y divide-line">
              {list.map((a) => <AgentRow key={a.id} agent={a} now={now} meId={me?.user.id} />)}
            </ul>
          </>
        )}
      </Panel>
    </>
  );
}
