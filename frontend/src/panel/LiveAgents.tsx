import { useState } from "react";
import ActorAvatar from "../components/ActorAvatar";
import { ownerLabel } from "../lib/agent";
import { toolKeyOf } from "../lib/tools";
import type { Agent } from "../types/api";
import { Empty, LIST, SmallButton, StatusLabel } from "./parts";

const ORDER: Record<string, number> = { busy: 0, error: 1, online: 2, idle: 3 };
const byActivity = (a: Agent, b: Agent) => (ORDER[a.status] ?? 5) - (ORDER[b.status] ?? 5) || a.name.localeCompare(b.name);

function AgentRow({ agent, meId }: { agent: Agent; meId?: string | null }) {
  const owner = ownerLabel(agent, meId);
  return (
    <li className={`panel-row flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1.5 ${agent.status === "offline" ? "opacity-70" : ""}`}>
      <ActorAvatar kind="agent" name={agent.name} tool={toolKeyOf(agent)} size={22} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[11.5px] font-medium text-ink" title={agent.name}>
          {agent.name}
        </span>
        {owner && (
          <span data-testid="agent-owner" className="block truncate text-[10px] text-faint" title={`Owner: ${owner}`}>
            {owner}
          </span>
        )}
      </span>
      {agent.executor && !agent.host_id && <span className="shrink-0 text-[10px] text-warn">unhosted</span>}
      <StatusLabel status={agent.status} />
    </li>
  );
}

export default function LiveAgents({
  agents,
  meId,
  onConnectAgent,
}: {
  agents: Agent[];
  meId?: string | null;
  onConnectAgent?: () => void;
}) {
  const [showOffline, setShowOffline] = useState(false);
  if (agents.length === 0) {
    return (
      <div className="space-y-2">
        <Empty>No agents registered in this workspace yet.</Empty>
        {onConnectAgent && (
          <SmallButton variant="primary" onClick={onConnectAgent}>
            Connect my agent
          </SmallButton>
        )}
      </div>
    );
  }
  const active = agents.filter((a) => a.status !== "offline").sort(byActivity);
  const offline = agents.filter((a) => a.status === "offline").sort(byActivity);
  return (
    <div className="min-w-0">
      {active.length > 0 ? (
        <ul className={LIST}>
          {active.map((a) => (
            <AgentRow key={a.id} agent={a} meId={meId} />
          ))}
        </ul>
      ) : (
        <Empty>No agents online right now.</Empty>
      )}
      {offline.length > 0 && (
        <div className={active.length > 0 ? "mt-0.5" : ""}>
          <button
            type="button"
            aria-expanded={showOffline}
            onClick={() => setShowOffline((v) => !v)}
            className="flex w-full min-w-0 cursor-pointer items-center gap-1 py-1 text-left text-[10.5px] text-muted transition-colors hover:text-ink"
          >
            <span aria-hidden className={`inline-block transition-transform ${showOffline ? "rotate-90" : ""}`}>
              ›
            </span>
            Offline ({offline.length})
          </button>
          {showOffline && (
            <ul className={LIST}>
              {offline.map((a) => (
                <AgentRow key={a.id} agent={a} meId={meId} />
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
