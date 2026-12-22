import { useCallback, useEffect, useId, useState, useRef } from "react";
import { CiChecksList, PrBadge, blockReason, isBlocking } from "../components/ci";
import { Json, Tag } from "../components/ui";
import type { Agent, Project, TaskDetail } from "../types/api";
import { panelClient, toPanelError, type PanelError } from "./client";
import { RemindMenu } from "./collab";
import { canReview, MAX_REASON } from "./NeedsReview";
import { ErrorBox, Loading, SmallButton, StatusLabel, SubHeader } from "./parts";

export default function TaskDetailView({
  taskId,
  agents,
  projects,
  role,
  previewManager,
  onBack,
  onChanged,
  onAskInChat,
}: {
  taskId: string;
  agents: Agent[];
  projects: Project[];
  role?: "owner" | "admin" | "member" | "viewer" | null;
  previewManager?: boolean;
  onBack: () => void;
  onChanged: () => void;
  /** Opens the chat picker with this text as the draft. Only offered to people who can write. */
  onAskInChat?: (prefill: string) => void;
}) {
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [error, setError] = useState<PanelError | null>(null);
  const [busy, setBusy] = useState(false);
  const [actError, setActError] = useState<string | null>(null);
  const [mode, setMode] = useState<"reject" | "override" | null>(null);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);
  const reasonId = useId();

  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setError(null);
    try {
      const d = await panelClient.request<TaskDetail>("cb.task", { taskId });
      if (mine !== seq.current) return; // a newer load (or another task) owns the screen now
      setDetail({ ...d, results: Array.isArray(d?.results) ? d.results : [], acceptance_criteria: Array.isArray(d?.acceptance_criteria) ? d.acceptance_criteria : [] });
    } catch (e) {
      if (mine !== seq.current) return;
      setDetail(null); // never keep showing actions next to an error for data we could not reload
      setError(toPanelError(e));
    }
  }, [taskId]);

  useEffect(() => () => void seq.current++, []);

  useEffect(() => {
    void load();
  }, [load]);

  const agentNames = new Map(agents.map((a) => [a.id, a.name]));
  const projectNames = new Map(projects.map((p) => [p.id, p.name]));
  const writable = canReview(role, previewManager);

  const runAction = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setActError(null);
    try {
      await fn();
      setMode(null);
      setReason("");
      onChanged();
      await load();
    } catch (e) {
      setActError(toPanelError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const submitReason = () => {
    const text = reason.trim();
    if (!text) return setReasonError("A reason is required");
    if (text.length > MAX_REASON) return setReasonError(`Keep the reason under ${MAX_REASON} characters`);
    setReasonError(null);
    if (!detail || !mode) return;
    void runAction(() =>
      panelClient.request("cb.review", {
        taskId: detail.id,
        action: mode === "reject" ? "reject" : "approve",
        reason: text,
        ...(mode === "override" ? { override: true } : {}),
      }),
    );
  };

  const latest = detail?.results[0];
  const canRemind = !!role && !previewManager;
  const askText = detail
    ? [
        `About task "${detail.title}" (${detail.status})`,
        latest?.git_branch ? `Branch: ${latest.git_branch}${latest.git_commit ? ` @ ${latest.git_commit.slice(0, 10)}` : ""}` : "",
        latest?.result_summary ? `Result: ${latest.result_summary.slice(0, 1200)}` : "",
        "",
      ]
        .filter((x, i, a) => x || i === a.length - 1)
        .join("\n")
    : "";
  const pr = latest?.pull_request ?? detail?.pull_request ?? null;
  const ciStatus = latest?.ci_status ?? detail?.ci_status ?? null;
  const blocked = isBlocking(ciStatus);
  const inReview = detail?.status === "submitted" || detail?.status === "reviewing";
  const canRetry = detail?.status === "failed" || detail?.status === "cancelled";

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="Task detail" onBack={onBack} />
      {error && <ErrorBox error={error} onRetry={() => void load()} />}
      {!detail && !error && (
        <div className="panel-card rounded-xl p-3">
          <Loading label="Loading task" />
        </div>
      )}
      {detail && (
        <div className="min-w-0 space-y-2.5">
          <div className="panel-card min-w-0 space-y-2 rounded-xl p-3">
            <h3 className="break-words text-[13px] font-semibold leading-snug text-ink">{detail.title}</h3>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <StatusLabel status={detail.status} />
              {detail.priority !== "normal" && <StatusLabel status={detail.priority} />}
              {pr && <PrBadge pr={pr} status={ciStatus} />}
            </div>
            <div className="grid grid-cols-2 gap-2 border-t border-line pt-2 text-[11px]">
              <div className="min-w-0">
                <span className="block text-[10px] uppercase tracking-wider text-faint">Project</span>
                <span className="block truncate font-medium text-ink">
                  {projectNames.get(detail.project_id) ?? "Project"}
                </span>
              </div>
              <div className="min-w-0">
                <span className="block text-[10px] uppercase tracking-wider text-faint">Assignee</span>
                <span className="block truncate font-medium text-ink">
                  {detail.assigned_agent_id ? (agentNames.get(detail.assigned_agent_id) ?? "Agent") : "Unassigned"}
                </span>
              </div>
            </div>
            {detail.description && (
              <p className="whitespace-pre-wrap break-words border-t border-line pt-2 text-[11.5px] leading-relaxed text-muted">
                {detail.description}
              </p>
            )}
            {detail.acceptance_criteria.length > 0 && (
              <div className="border-t border-line pt-2">
                <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-faint">Acceptance criteria</p>
                <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-muted">
                  {detail.acceptance_criteria.map((c, i) => (
                    <li key={i} className="break-words">
                      {typeof c === "string" ? c : JSON.stringify(c)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {latest && (
            <div className="panel-card min-w-0 space-y-2 rounded-xl p-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted">Latest submission</p>
              <p className="whitespace-pre-wrap break-words text-[11.5px] text-ink">{latest.result_summary}</p>
              {(latest.git_branch || latest.git_commit) && (
                <div className="flex flex-wrap gap-1.5">
                  {latest.git_branch && <Tag>{latest.git_branch}</Tag>}
                  {latest.git_commit && <Tag>{latest.git_commit.slice(0, 10)}</Tag>}
                </div>
              )}
              {pr && (latest.ci_checks?.length ?? 0) > 0 && (
                <div className="space-y-1 pt-1">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-muted">CI checks</p>
                  <CiChecksList checks={latest.ci_checks ?? []} />
                </div>
              )}
              {Object.keys(latest.test_results ?? {}).length > 0 && (
                <div className="pt-1">
                  <p className="mb-1 text-[10px] text-faint">Agent's own test report (self-reported, not verified)</p>
                  <Json value={latest.test_results} />
                </div>
              )}
            </div>
          )}

          {(canRemind || (writable && onAskInChat)) && (
            <div className="panel-card flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1.5 rounded-xl p-2.5">
              {writable && onAskInChat && (
                <SmallButton aria-label="Ask in chat" onClick={() => onAskInChat(askText)}>
                  Ask in chat
                </SmallButton>
              )}
              <RemindMenu resourceType="task" resourceId={detail.id} note={`Task: ${detail.title}`} label={`task ${detail.title}`} allowed={canRemind} />
            </div>
          )}

          {writable && (inReview || canRetry) && (
            <div className="panel-card min-w-0 space-y-2 rounded-xl p-3">
              {inReview && blocked && ciStatus && (
                <p className="break-words rounded-md border border-warn/25 bg-warn/10 px-2 py-1.5 text-[11px] text-warn">
                  Approval is blocked: {blockReason(ciStatus)}.
                </p>
              )}
              {actError && <p role="alert" className="break-words text-[11px] text-bad">{actError}</p>}
              {!mode && (
                <div className="flex flex-wrap gap-1.5">
                  {inReview && !blocked && (
                    <SmallButton variant="primary" disabled={busy} onClick={() => void runAction(() => panelClient.request("cb.review", { taskId: detail.id, action: "approve" }))}>
                      {busy ? "Approving…" : "Approve"}
                    </SmallButton>
                  )}
                  {inReview && blocked && (
                    <SmallButton variant="danger" disabled={busy} onClick={() => setMode("override")}>
                      Approve anyway
                    </SmallButton>
                  )}
                  {inReview && (
                    <SmallButton disabled={busy} onClick={() => setMode("reject")}>
                      Reject
                    </SmallButton>
                  )}
                  {canRetry && (
                    <SmallButton variant="primary" disabled={busy} onClick={() => void runAction(() => panelClient.request("cb.retryTask", { taskId: detail.id }))}>
                      {busy ? "Retrying…" : "Retry task"}
                    </SmallButton>
                  )}
                </div>
              )}
              {mode && (
                <form
                  className="space-y-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    submitReason();
                  }}
                >
                  <label htmlFor={reasonId} className="block text-[11px] text-muted">
                    {mode === "reject" ? "Why reject?" : "Why approve despite the gate?"}
                  </label>
                  <textarea
                    id={reasonId}
                    rows={3}
                    autoFocus
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value);
                      setReasonError(null);
                    }}
                    className="w-full min-w-0 rounded-lg border border-line2 bg-canvas/80 px-2 py-1.5 text-xs"
                  />
                  {reasonError && <p role="alert" className="text-[11px] text-bad">{reasonError}</p>}
                  <div className="flex flex-wrap gap-1.5">
                    <SmallButton variant={mode === "reject" ? "danger" : "primary"} type="submit" disabled={busy}>
                      {mode === "reject" ? "Send rejection" : "Approve anyway"}
                    </SmallButton>
                    <SmallButton variant="ghost" disabled={busy} onClick={() => { setMode(null); setReason(""); setReasonError(null); }}>
                      Cancel
                    </SmallButton>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
