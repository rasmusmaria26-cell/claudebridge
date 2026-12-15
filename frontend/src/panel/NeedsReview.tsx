import { useId, useState } from "react";
import { CiPill, blockReason, isBlocking } from "../components/ci";
import { StatusPill } from "../components/ui";
import type { Agent, Task } from "../types/api";
import { panelClient, toPanelError } from "./client";
import { RemindMenu } from "./collab";
import { Empty, SmallButton } from "./parts";

export const MAX_REASON = 2000;
const WRITE_ROLES = ["owner", "admin", "member"];

type Role = "owner" | "admin" | "member" | "viewer" | null;
type Mode = "reject" | "override";

/** Review actions only for roles that can write, and never while previewing the manager view. */
export function canReview(role: Role | undefined, previewManager: boolean | undefined): boolean {
  return !!role && WRITE_ROLES.includes(role) && !previewManager;
}

interface Props {
  tasks: Task[];
  agents: Agent[];
  role?: Role;
  previewManager?: boolean;
  /** Personal reminders: allowed for viewers, hidden in Preview as Manager. */
  canRemind?: boolean;
  /** Called after a review succeeded, so the queue refetches. */
  onReviewed?: () => void;
}

const CheckIcon = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

export default function NeedsReview({ tasks, agents, role, previewManager, canRemind, onReviewed }: Props) {
  const [done, setDone] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<{ id: string; mode: Mode } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);
  const reasonId = useId();
  const actions = canReview(role, previewManager);

  const visible = tasks.filter((t) => !done.has(t.id));
  if (visible.length === 0) return <Empty icon={CheckIcon}>Nothing waiting for review.</Empty>;
  const names = new Map(agents.map((a) => [a.id, a.name]));

  const close = () => {
    setOpen(null);
    setReason("");
    setReasonError(null);
  };

  const send = async (t: Task, body: { action: "approve" | "reject"; reason?: string; override?: boolean }) => {
    if (pending) return; // one request at a time: no double submit
    setPending(t.id);
    setErrors((e) => {
      const { [t.id]: _drop, ...rest } = e;
      return rest;
    });
    try {
      await panelClient.request("cb.review", { taskId: t.id, ...body });
      setDone((d) => new Set(d).add(t.id));
      close();
      onReviewed?.();
    } catch (e) {
      setErrors((x) => ({ ...x, [t.id]: toPanelError(e).message }));
    } finally {
      setPending(null);
    }
  };

  const submitReason = (t: Task, mode: Mode) => {
    const text = reason.trim();
    if (!text) return setReasonError("A reason is required");
    if (text.length > MAX_REASON) return setReasonError(`Keep the reason under ${MAX_REASON} characters`);
    setReasonError(null);
    void send(t, mode === "reject" ? { action: "reject", reason: text } : { action: "approve", override: true, reason: text });
  };

  return (
    <ul className="min-w-0 space-y-2">
      {visible.map((t) => {
        const agent = t.assigned_agent_id ? names.get(t.assigned_agent_id) : undefined;
        const project = (t as Task & { project_name?: string | null }).project_name;
        const blocked = isBlocking(t.ci_status);
        const busy = pending === t.id;
        const form = open?.id === t.id ? open.mode : null;
        const error = errors[t.id];
        return (
          <li
            key={t.id}
            className={`panel-row min-w-0 rounded-lg p-2.5 ${blocked ? "border-warn/30" : ""}`}
          >
            <p className="min-w-0 truncate text-[12px] font-medium text-ink" title={t.title}>
              {t.title}
            </p>
            {(project || agent) && (
              <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                {project && (
                  <p data-testid="project-name" className="min-w-0 truncate text-[10px] font-medium uppercase tracking-wide text-muted" title={project}>
                    {project}
                  </p>
                )}
                {project && agent && <span aria-hidden className="text-[10px] text-faint">·</span>}
                {agent && (
                  <p className="min-w-0 truncate text-[11px] text-muted" title={agent}>
                    {agent}
                  </p>
                )}
              </div>
            )}
            <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1">
              <StatusPill status={t.status} />
              {t.ci_status && <CiPill status={t.ci_status} />}
            </div>
            {actions && blocked && t.ci_status && (
              <p className="mt-1.5 break-words rounded-md border border-warn/25 bg-warn/10 px-2 py-1 text-[11px] text-warn">
                Approval is blocked: {blockReason(t.ci_status)}.
              </p>
            )}
            {canRemind && (
              <div className="mt-1.5 min-w-0">
                <RemindMenu resourceType="task" resourceId={t.id} note={`Review: ${t.title}`} label={`task ${t.title}`} allowed />
              </div>
            )}
            <div aria-live="polite" className="min-w-0">
              {error && (
                <p role="alert" className="mt-1.5 break-words text-[11px] text-bad">
                  {error}
                </p>
              )}
            </div>
            {actions && !form && (
              <div className="mt-2 flex min-w-0 flex-wrap gap-1.5">
                {blocked ? (
                  <SmallButton variant="danger" disabled={!!pending} aria-label={`Approve anyway: ${t.title}`} onClick={() => { close(); setOpen({ id: t.id, mode: "override" }); }}>
                    Approve anyway
                  </SmallButton>
                ) : (
                  <SmallButton variant="primary" disabled={!!pending} aria-label={`Approve: ${t.title}`} onClick={() => void send(t, { action: "approve" })}>
                    {busy ? "Approving…" : "Approve"}
                  </SmallButton>
                )}
                <SmallButton disabled={!!pending} aria-label={`Reject: ${t.title}`} onClick={() => { close(); setOpen({ id: t.id, mode: "reject" }); }}>
                  Reject
                </SmallButton>
              </div>
            )}
            {actions && form && (
              <form
                className="mt-2 min-w-0 space-y-1.5 border-t border-line pt-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  submitReason(t, form);
                }}
              >
                <label htmlFor={`${reasonId}-${t.id}`} className="block text-[11px] text-muted">
                  {form === "reject" ? "Why reject?" : "Why approve despite the gate?"}
                </label>
                <textarea
                  id={`${reasonId}-${t.id}`}
                  value={reason}
                  rows={3}
                  autoFocus
                  aria-invalid={!!reasonError}
                  onChange={(e) => {
                    setReason(e.target.value);
                    setReasonError(null);
                  }}
                  className="w-full min-w-0 rounded-lg border border-line2 bg-canvas/80 px-2 py-1.5 text-xs placeholder:text-faint"
                />
                <div aria-live="polite">
                  {reasonError && <p role="alert" className="break-words text-[11px] text-bad">{reasonError}</p>}
                </div>
                <div className="flex min-w-0 flex-wrap gap-1.5">
                  <SmallButton variant={form === "reject" ? "danger" : "primary"} type="submit" disabled={!!pending}>
                    {form === "reject" ? "Send rejection" : "Approve anyway"}
                  </SmallButton>
                  <SmallButton variant="ghost" disabled={!!pending} onClick={close}>
                    Cancel
                  </SmallButton>
                </div>
              </form>
            )}
          </li>
        );
      })}
    </ul>
  );
}
