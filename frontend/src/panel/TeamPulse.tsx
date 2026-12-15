import type { Agent, Overview } from "../types/api";
import { Dot } from "../components/ui";
import { Empty } from "./parts";

const STAT_TONE = {
  info: "border-info/25 bg-info/8",
  warn: "border-warn/25 bg-warn/8",
  bad: "border-bad/25 bg-bad/8",
} as const;

function Stat({ id, label, value, tone }: { id: string; label: string; value: number; tone: "info" | "warn" | "bad" }) {
  const active = value > 0;
  return (
    <li
      className={`flex min-w-0 flex-col justify-between rounded-lg border px-2 py-1.5 transition-colors ${
        active ? STAT_TONE[tone] : "border-line bg-surface/60"
      }`}
    >
      <div className="flex min-w-0 items-center justify-between gap-1">
        <span data-testid={id} className="text-sm font-semibold tabular-nums leading-none text-ink">
          {value}
        </span>
        <Dot tone={active ? tone : "neutral"} pulse={active && tone === "info"} />
      </div>
      <span className="mt-1.5 block text-[10px] leading-[1.2] text-muted">
        {label}
      </span>
    </li>
  );
}

export default function TeamPulse({ pulse, agents }: { pulse: Overview; agents: Agent[] }) {
  const working = agents.filter((a) => a.current_task);
  return (
    <div className="min-w-0 space-y-2">
      <ul className="grid min-w-0 grid-cols-3 gap-1.5">
        <Stat id="pulse-running" label="Running" value={pulse.running_tasks ?? 0} tone="info" />
        <Stat id="pulse-waiting" label="Waiting approval" value={pulse.pending_approvals ?? 0} tone="warn" />
        <Stat id="pulse-blocked" label="Blocked" value={pulse.tasks_by_status?.blocked ?? 0} tone="bad" />
      </ul>
      {working.length === 0 ? (
        <Empty>Nobody is working on a task right now.</Empty>
      ) : (
        <ul className="min-w-0 space-y-1">
          {working.map((a) => (
            <li key={a.id} className="panel-row min-w-0 rounded-lg px-2 py-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <Dot tone="info" pulse />
                <p className="min-w-0 flex-1 truncate text-[11px] font-medium text-ink" title={a.name}>
                  {a.name}
                </p>
              </div>
              <p className="mt-0.5 truncate pl-3.5 text-[11px] text-muted" title={a.current_task!.title}>
                {a.current_task!.title}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
