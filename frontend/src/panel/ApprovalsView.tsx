import { useState } from "react";
import { Json } from "../components/ui";
import type { Agent, Approval } from "../types/api";
import { panelClient, toPanelError } from "./client";
import { canReview } from "./NeedsReview";
import { Empty, SmallButton, StatusLabel, SubHeader } from "./parts";

export default function ApprovalsView({
  approvals,
  agents,
  role,
  previewManager,
  onBack,
  onChanged,
}: {
  approvals: Approval[];
  agents: Agent[];
  role?: "owner" | "admin" | "member" | "viewer" | null;
  previewManager?: boolean;
  onBack: () => void;
  onChanged: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  // Approving or rejecting a risky action takes a second tap, so a mis-tap in a narrow panel cannot decide it.
  const [confirm, setConfirm] = useState<{ id: string; decision: "approve" | "reject" } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const writable = canReview(role, previewManager);

  const decide = async (id: string, decision: "approve" | "reject") => {
    if (busyId) return;
    setConfirm(null);
    setBusyId(id);
    setErrors((prev) => {
      const { [id]: _drop, ...rest } = prev;
      return rest;
    });
    try {
      await panelClient.request("cb.decideApproval", { approvalId: id, decision });
      onChanged();
    } catch (e) {
      setErrors((prev) => ({ ...prev, [id]: toPanelError(e).message }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="Risky approvals" onBack={onBack} />
      {approvals.length === 0 ? (
        <div className="panel-card rounded-xl p-3">
          <Empty>No risky actions waiting for approval.</Empty>
        </div>
      ) : (
        <ul className="min-w-0 space-y-2">
          {approvals.map((a) => {
            const requester = a.requested_by_agent_id ? (names.get(a.requested_by_agent_id) ?? "Agent") : "Agent";
            const busy = busyId === a.id;
            return (
              <li key={a.id} className="panel-card min-w-0 space-y-2 rounded-xl p-3">
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-mono text-[11.5px] font-semibold text-ink">
                    {a.action_type}
                  </span>
                  <StatusLabel status={a.risk_level} />
                </div>
                <p className="text-[11px] text-muted">Requested by {requester}</p>
                {Object.keys(a.action_details ?? {}).length > 0 && <Json value={a.action_details} />}
                {errors[a.id] && <p role="alert" className="text-[11px] text-bad">{errors[a.id]}</p>}
                {writable && (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {confirm?.id === a.id ? (
                      <>
                        <SmallButton
                          variant={confirm.decision === "reject" ? "danger" : "primary"}
                          disabled={!!busyId}
                          aria-label={`Confirm ${confirm.decision}: ${a.action_type}`}
                          onClick={() => void decide(a.id, confirm.decision)}
                        >
                          {busy ? "Working…" : `Confirm ${confirm.decision}`}
                        </SmallButton>
                        <SmallButton disabled={!!busyId} onClick={() => setConfirm(null)}>
                          Cancel
                        </SmallButton>
                      </>
                    ) : (
                      <>
                        <SmallButton
                          variant="primary"
                          disabled={!!busyId}
                          aria-label={`Approve action: ${a.action_type}`}
                          onClick={() => setConfirm({ id: a.id, decision: "approve" })}
                        >
                          Approve
                        </SmallButton>
                        <SmallButton
                          variant="danger"
                          disabled={!!busyId}
                          aria-label={`Reject action: ${a.action_type}`}
                          onClick={() => setConfirm({ id: a.id, decision: "reject" })}
                        >
                          Reject
                        </SmallButton>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
