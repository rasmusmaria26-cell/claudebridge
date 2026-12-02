import { useCallback, useState } from "react";
import { Button, EmptyState, ErrorState, Json, LoadingRows, Mono, PageHeader, Panel, StatusPill, Tag, cx } from "../components/ui";
import { useWorkspace } from "../context/WorkspaceContext";
import { relativeTime, useNow } from "../hooks/useNow";
import { useResource } from "../hooks/useResource";
import { useAgents } from "../hooks/useWorkspaceData";
import { api, ApiError } from "../services/api";
import type { Approval } from "../types/api";

function describe(a: Approval): string {
  if (a.action_type === "workflow_step") {
    const d = a.action_details as { workflow_name?: string; title?: string };
    return `Start step “${d.title ?? "?"}” of workflow “${d.workflow_name ?? "?"}”`;
  }
  return a.action_type.replace(/_/g, " ");
}

const RISK_BORDER: Record<string, string> = {
  urgent: "border-l-bad",
  high: "border-l-bad",
  medium: "border-l-warn",
  low: "border-l-line2",
};

function PendingCard({ approval, requester, onDecided }: { approval: Approval; requester: string; onDecided: () => void }) {
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useNow();

  async function decide(kind: "approve" | "reject") {
    setBusy(kind);
    setError(null);
    try {
      await (kind === "approve" ? api.approve(approval.id) : api.reject(approval.id));
      onDecided();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not record your decision");
    } finally {
      setBusy(null);
    }
  }
  return (
    <li
      className={cx(
        "liquid-glass liquid-hover space-y-3 rounded-2xl border-l-2 p-5",
        RISK_BORDER[approval.risk_level] ?? "border-l-accent",
      )}
      data-testid={`approval-${approval.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-display text-base font-medium text-ink">{describe(approval)}</p>
          <p className="mt-0.5 text-xs text-muted">
            Requested by {requester} · <Mono>{relativeTime(approval.created_at, now)}</Mono>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Tag>{approval.action_type}</Tag>
          <StatusPill status={approval.risk_level} label={`${approval.risk_level} risk`} />
        </div>
      </div>
      {Object.keys(approval.action_details).length > 0 && <Json value={approval.action_details} />}
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
      <div className="flex gap-2 border-t border-line/70 pt-3">
        <Button variant="primary" disabled={busy !== null} onClick={() => void decide("approve")}>{busy === "approve" ? "Approving…" : "Approve"}</Button>
        <Button variant="danger" disabled={busy !== null} onClick={() => void decide("reject")}>{busy === "reject" ? "Rejecting…" : "Reject"}</Button>
      </div>
    </li>
  );
}

export default function ApprovalsPage() {
  const { workspace } = useWorkspace();
  const { nameOf } = useAgents();
  const now = useNow();
  const pending = useResource(useCallback(() => api.approvals(workspace.id, ["pending"]), [workspace.id]), [workspace.id], ["approval.", "workflow."]);
  const history = useResource(useCallback(() => api.approvals(workspace.id, ["approved", "rejected", "expired"]), [workspace.id]), [workspace.id], ["approval."]);
  const refresh = () => { void pending.refetch(); void history.refetch(); };

  const hasHistory = Boolean(history.data && history.data.length > 0);
  return (
    <>
      <PageHeader title="Approvals" subtitle="Sensitive actions wait here for a human decision" />
      <div className={cx("grid items-start gap-5", hasHistory && "lg:grid-cols-12")}>
        <div className={hasHistory ? "lg:col-span-7" : ""}>
          {pending.loading ? (
            <LoadingRows rows={2} label="Loading approvals" />
          ) : pending.error && !pending.data ? (
            <ErrorState error={pending.error} onRetry={pending.refetch} />
          ) : pending.data && pending.data.length === 0 ? (
            <Panel><EmptyState title="Nothing needs your approval" hint="When an agent asks to do something sensitive, or a workflow reaches a checkpoint, it will show up here." /></Panel>
          ) : (
            <ul className="space-y-4" aria-label="Pending approvals">
              {pending.data?.map((a) => (
                <PendingCard key={a.id} approval={a} requester={a.requested_by_agent_id ? nameOf(a.requested_by_agent_id) : "a workflow"} onDecided={refresh} />
              ))}
            </ul>
          )}
        </div>
        {hasHistory && (
          <Panel title="Recent decisions" className="lg:col-span-5" flush>
            <ul className="divide-y divide-white/10">
              {history.data?.map((a) => (
                <li key={a.id} className="liquid-row flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm text-ink">{describe(a)}</p>
                    <p className="text-xs text-faint">{a.requested_by_agent_id ? nameOf(a.requested_by_agent_id) : "workflow"}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <StatusPill status={a.status} />
                    <Mono>{relativeTime(a.reviewed_at ?? a.created_at, now)}</Mono>
                  </div>
                </li>
              ))}
            </ul>
          </Panel>
        )}
      </div>
    </>
  );
}
