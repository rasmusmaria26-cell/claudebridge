import { useState, type FormEvent } from "react";
import { ToolIcon } from "../components/ToolIcon";
import type { Agent, ExecutorKind, Project, ProvisionAgentsResponse } from "../types/api";
import { panelClient, toPanelError } from "./client";
import { ErrorBox, SmallButton, SubHeader } from "./parts";

const inputCls =
  "mt-1 h-8 w-full min-w-0 rounded-lg border border-line2 bg-canvas/75 px-2.5 text-xs placeholder:text-faint transition-colors focus:border-accent/60";

interface SpecDraft {
  enabled: boolean;
  count: number;
  role: string;
}

const DEFAULT_SPECS: Record<ExecutorKind, SpecDraft> = {
  codex: { enabled: true, count: 1, role: "backend" },
  agy: { enabled: true, count: 1, role: "frontend" },
  claude: { enabled: false, count: 1, role: "developer" },
};

export default function ProvisionView({
  project,
  agents,
  onBack,
  onProvisioned,
}: {
  project: Project;
  agents: Agent[];
  onBack: () => void;
  onProvisioned: () => void;
}) {
  const commanders = agents.filter((a) => a.commander_id === null);
  const [orchestratorId, setOrchestratorId] = useState(project.orchestrator_agent_id ?? commanders[0]?.id ?? "");
  const [specs, setSpecs] = useState<Record<ExecutorKind, SpecDraft>>(DEFAULT_SPECS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [result, setResult] = useState<ProvisionAgentsResponse | null>(null);

  const selectedOrch = orchestratorId || project.orchestrator_agent_id || commanders[0]?.id || "";

  function patchSpec(kind: ExecutorKind, patch: Partial<SpecDraft>) {
    setSpecs((cur) => ({ ...cur, [kind]: { ...cur[kind], ...patch } }));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !selectedOrch) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const active = (["codex", "agy", "claude"] as const)
        .filter((k) => specs[k].enabled && specs[k].count > 0)
        .map((k) => ({ executor: k, count: specs[k].count, role: specs[k].role.trim() || "developer" }));
      const res = await panelClient.request<ProvisionAgentsResponse>("cb.provisionProjectAgents", {
        projectId: project.id,
        orchestratorAgentId: selectedOrch,
        specs: active,
      });
      setResult(res);
      onProvisioned();
    } catch (err) {
      setError(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title={`Orchestrator · ${project.name}`} onBack={onBack} />
      <form onSubmit={submit} className="panel-card min-w-0 space-y-2.5 rounded-xl p-3" aria-label="Provision sub-agents">
        <label className="block min-w-0 text-[11px] font-medium text-muted">
          Commander
          <select value={selectedOrch} onChange={(e) => setOrchestratorId(e.target.value)} className={inputCls}>
            <option value="">Select commander…</option>
            {commanders.map((c) => (
              <option key={c.id} value={c.id}>{c.name} ({c.role})</option>
            ))}
          </select>
        </label>

        <div className="space-y-1.5">
          <span className="block text-[10.5px] font-semibold uppercase tracking-[0.1em] text-muted">Hosted sub-agents</span>
          {(["codex", "agy", "claude"] as const).map((kind) => {
            const s = specs[kind];
            const label = kind === "agy" ? "Antigravity" : kind === "codex" ? "Codex" : "Claude";
            return (
              <div key={kind} className="flex min-w-0 items-center justify-between gap-1.5 text-[11px]">
                <label className="flex min-w-0 items-center gap-1.5 text-ink">
                  <input type="checkbox" checked={s.enabled} onChange={(e) => patchSpec(kind, { enabled: e.target.checked })} />
                  <ToolIcon tool={kind} size={13} />
                  <span className="truncate">{label}</span>
                </label>
                {s.enabled && (
                  <div className="flex shrink-0 items-center gap-1">
                    <input
                      aria-label={`${label} count`}
                      type="number"
                      min={1}
                      max={5}
                      value={s.count}
                      onChange={(e) => patchSpec(kind, { count: Math.max(1, Math.min(5, Number(e.target.value) || 1)) })}
                      className="h-6 w-10 rounded border border-line2 bg-canvas/75 px-1 text-center text-[11px]"
                    />
                    <input
                      aria-label={`${label} role`}
                      value={s.role}
                      onChange={(e) => patchSpec(kind, { role: e.target.value })}
                      className="h-6 w-16 rounded border border-line2 bg-canvas/75 px-1.5 text-[11px]"
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {error && <ErrorBox error={error} />}
        {result && (
          <div className="rounded-lg border border-line bg-surface2/60 p-2 text-[10.5px] text-muted">
            {result.provisioned.length === 0 ? (
              <p>Updated project orchestrator.</p>
            ) : (
              <ul className="space-y-0.5">
                {result.provisioned.map((p) => (
                  <li key={p.agent.id} className="truncate">
                    <span className="font-medium text-ink">{p.agent.name}</span>: {p.hosting}
                    {p.reason ? ` (${p.reason})` : ""}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="flex justify-end gap-1.5 pt-1">
          <SmallButton onClick={onBack} disabled={busy}>Back</SmallButton>
          <SmallButton type="submit" variant="primary" disabled={busy || !selectedOrch}>
            {busy ? "Provisioning…" : "Provision"}
          </SmallButton>
        </div>
      </form>
    </div>
  );
}
