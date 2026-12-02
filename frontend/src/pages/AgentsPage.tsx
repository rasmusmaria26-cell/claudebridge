import { motion } from "framer-motion";
import { Link } from "react-router-dom";
import { EmptyState, ErrorState, LoadingRows, Mono, PageHeader, Panel, StatusPill, Tag, cx } from "../components/ui";
import { relativeTime, useNow } from "../hooks/useNow";
import { useAgents } from "../hooks/useWorkspaceData";
import type { Agent } from "../types/api";

/** What the runner is doing, derived from its self-reported health (distinct from "online"). */
export function runnerLabel(agent: Agent): string {
  if (agent.status === "offline") return "disconnected";
  if (agent.runner_health?.mode === "interactive_hook") return "interactive · Claude Code";
  const state = agent.runner_health?.runner_state;
  if (typeof state === "string") {
    if (agent.runner_health?.claude_active === true) return "executing · Claude active";
    return state;
  }
  return agent.status === "busy" ? "executing" : "idle";
}

function AgentRow({ agent, now }: { agent: Agent; now: number }) {
  const caps = Object.entries(agent.capabilities ?? {});
  const offline = agent.status === "offline";
  const initials = agent.name.slice(0, 2).toUpperCase();
  return (
    <motion.li
      layout
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.15 }}
      className="grid grid-cols-1 gap-3 px-4 py-3.5 transition-colors hover:bg-surface2/35 md:grid-cols-[1.45fr_0.95fr_1.4fr_0.8fr_1.6fr] md:items-center"
      data-testid={`agent-${agent.name}`}
    >
      <div className="flex min-w-0 items-center gap-3">
        <div
          className={cx(
            "grid h-8 w-8 shrink-0 place-items-center rounded-md border font-mono text-[11px] font-semibold",
            offline ? "border-line bg-canvas text-faint" : "border-accent/35 bg-accent/10 text-accent",
          )}
          aria-hidden
        >
          {initials}
        </div>
        <div className="min-w-0">
          <p className="font-display truncate text-sm font-medium text-ink">{agent.name}</p>
          <p className="truncate text-xs text-muted">
            {agent.role}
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
          <EmptyState
            title="No agents yet"
            hint="Register an agent in Settings to get its credential, then connect its runner."
            action={<Link to="/settings" className="text-sm text-accent hover:underline">Go to Settings</Link>}
          />
        ) : (
          <>
            <div className="hidden grid-cols-[1.45fr_0.95fr_1.4fr_0.8fr_1.6fr] gap-3 border-b border-line bg-surface/60 px-4 py-2.5 font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-faint md:grid">
              <span>Agent</span><span>Status</span><span>Runner / current task</span><span>Heartbeat</span><span>Capabilities</span>
            </div>
            <ul className="divide-y divide-line">
              {list.map((a) => <AgentRow key={a.id} agent={a} now={now} />)}
            </ul>
          </>
        )}
      </Panel>
    </>
  );
}
