import ActorAvatar from "../components/ActorAvatar";
import { StatusPill } from "../components/ui";
import { toolKeyOf } from "../lib/tools";
import type { Agent } from "../types/api";
import { Empty, SmallButton } from "./parts";

const ORDER: Record<string, number> = { busy: 0, error: 1, online: 2, idle: 3, offline: 4 };

export default function LiveAgents({ agents, onConnectAgent }: { agents: Agent[]; onConnectAgent?: () => void }) {
  if (agents.length === 0) {
    return (
      <div className="space-y-2">
        <Empty>No agents registered in this workspace yet.</Empty>
        {onConnectAgent && (
          <div className="flex justify-center">
            <SmallButton variant="primary" onClick={onConnectAgent}>
              Connect my agent
            </SmallButton>
          </div>
        )}
      </div>
    );
  }
  const sorted = [...agents].sort((a, b) => (ORDER[a.status] ?? 5) - (ORDER[b.status] ?? 5) || a.name.localeCompare(b.name));
  return (
    <ul className="min-w-0 space-y-1.5">
      {sorted.map((a) => {
        const tool = toolKeyOf(a);
        const offline = a.status === "offline";
        return (
          <li
            key={a.id}
            className={`panel-row flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 ${offline ? "opacity-75" : ""}`}
          >
            <ActorAvatar kind="agent" name={a.name} tool={tool} size={24} />
            <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-ink" title={a.name}>
              {a.name}
            </span>
            {a.executor && !a.host_id && (
              <span className="shrink-0 rounded border border-warn/30 bg-warn/10 px-1 py-0.5 text-[9px] text-warn">
                unhosted
              </span>
            )}
            <StatusPill status={a.status} />
          </li>
        );
      })}
    </ul>
  );
}
