import type { Agent, Overview } from "../types/api";
import { Dot } from "../components/ui";
import { LIST } from "./parts";

type Tone = "info" | "warn" | "bad" | "review" | "ok";

const CHIP: Record<Tone, string> = {
  info: "bg-info/12 text-info",
  warn: "bg-warn/12 text-warn",
  bad: "bg-bad/12 text-bad",
  review: "bg-review/12 text-review",
  ok: "bg-ok/12 text-ok",
};

function Chip({ id, label, value, tone, pulse }: { id: string; label: string; value: number | string; tone: Tone; pulse?: boolean }) {
  return (
    <li className={`inline-flex min-w-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${CHIP[tone]}`}>
      <Dot tone={tone} pulse={pulse} />
      <span data-testid={id} className="font-semibold tabular-nums">
        {value}
      </span>
      <span>{label}</span>
    </li>
  );
}

/**
 * A compact control strip: running, review and idle always show (zeros included); waiting-approval and
 * blocked appear when there is something. Below it, who is working on what. `reviewCount` is undefined while loading.
 */
export default function TeamPulse({ pulse, agents, reviewCount }: { pulse: Overview; agents: Agent[]; reviewCount?: number }) {
  const working = agents.filter((a) => a.current_task);
  const running = pulse.running_tasks ?? 0;
  const waiting = pulse.pending_approvals ?? 0;
  const blocked = pulse.tasks_by_status?.blocked ?? 0;
  const idleAgents = agents.filter((a) => a.status === "idle" || a.status === "online").length;
  const idle = running + waiting + blocked === 0 && working.length === 0 && reviewCount === 0;

  return (
    <div className="min-w-0 space-y-1.5" data-testid={idle ? "pulse-idle" : undefined}>
      <ul aria-label="Team status" className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Chip id="pulse-running" label="running" value={running} tone="info" pulse={running > 0} />
        <Chip id="pulse-review" label="review" value={reviewCount ?? "…"} tone="review" />
        <Chip id="pulse-idle-count" label="idle" value={idleAgents} tone="ok" />
        {waiting > 0 && <Chip id="pulse-waiting" label="Waiting approval" value={waiting} tone="warn" />}
        {blocked > 0 && <Chip id="pulse-blocked" label="Blocked" value={blocked} tone="bad" />}
      </ul>
      {working.length > 0 && (
        <ul className={LIST}>
          {working.map((a) => (
            <li key={a.id} className="panel-row min-w-0 rounded-md px-1.5 py-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <Dot tone="info" pulse />
                <p className="min-w-0 flex-1 truncate text-[11px] font-medium text-ink" title={a.name}>
                  {a.name}
                </p>
              </div>
              <p className="truncate pl-3.5 text-[11px] text-muted" title={a.current_task!.title}>
                {a.current_task!.title}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
