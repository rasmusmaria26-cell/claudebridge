import { useState, type FormEvent } from "react";
import { ToolIcon } from "../components/ToolIcon";
import type { Agent, ExecutorKind, Project } from "../types/api";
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

export default function NewProjectView({
  agents,
  onBack,
  onCreated,
}: {
  agents: Agent[];
  onBack: () => void;
  onCreated: () => void;
}) {
  const commanders = agents.filter((a) => a.commander_id === null);
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [mode, setMode] = useState<"single" | "orchestrator">("single");
  const [orchestratorId, setOrchestratorId] = useState(commanders[0]?.id ?? "");
  const [specs, setSpecs] = useState<Record<ExecutorKind, SpecDraft>>(DEFAULT_SPECS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const selectedOrch = orchestratorId || commanders[0]?.id || "";

  function patchSpec(kind: ExecutorKind, patch: Partial<SpecDraft>) {
    setSpecs((cur) => ({ ...cur, [kind]: { ...cur[kind], ...patch } }));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) return setError(new Error("Enter a project name"));
    setBusy(true);
    setError(null);
    const orch = mode === "orchestrator" && selectedOrch ? selectedOrch : undefined;
    try {
      const proj = await panelClient.request<Project>("cb.createProject", {
        name: trimmed,
        ...(repo.trim() ? { repositoryUrl: repo.trim() } : {}),
        ...(orch ? { orchestratorAgentId: orch } : {}),
      });
      if (orch) {
        const active = (["codex", "agy", "claude"] as const)
          .filter((k) => specs[k].enabled && specs[k].count > 0)
          .map((k) => ({ executor: k, count: specs[k].count, role: specs[k].role.trim() || "developer" }));
        if (active.length > 0) {
          await panelClient.request("cb.provisionProjectAgents", {
            projectId: proj.id,
            orchestratorAgentId: orch,
            specs: active,
          });
        }
      }
      onCreated();
    } catch (err) {
      setError(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="New project" onBack={onBack} />
      <form onSubmit={submit} className="panel-card min-w-0 space-y-2.5 rounded-xl p-3" aria-label="New project">
        <label className="block min-w-0 text-[11px] font-medium text-muted">
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Billing v2" className={inputCls} maxLength={160} />
        </label>
        <label className="block min-w-0 text-[11px] font-medium text-muted">
          Repository URL (optional)
          <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="https://github.com/org/repo" className={inputCls} maxLength={500} />
        </label>

        <div className="space-y-1.5 border-t border-line pt-2">
          <span className="block text-[10.5px] font-semibold uppercase tracking-[0.1em] text-muted">Mode</span>
          <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="Execution mode">
            <button
              type="button"
              role="radio"
              aria-checked={mode === "single"}
              onClick={() => setMode("single")}
              className={`cursor-pointer rounded-lg border px-2 py-1.5 text-left text-[11px] ${
                mode === "single" ? "border-accent bg-accent/15 text-ink" : "border-line text-muted"
              }`}
            >
              Single
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "orchestrator"}
              onClick={() => setMode("orchestrator")}
              className={`cursor-pointer rounded-lg border px-2 py-1.5 text-left text-[11px] ${
                mode === "orchestrator" ? "border-accent bg-accent/15 text-ink" : "border-line text-muted"
              }`}
            >
              Orchestrator
            </button>
          </div>
        </div>

        {mode === "orchestrator" && (
          <div className="space-y-2 rounded-lg border border-line bg-surface2/60 p-2">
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
          </div>
        )}

        {error && <ErrorBox error={error} />}
        <div className="flex justify-end gap-1.5 pt-1">
          <SmallButton onClick={onBack} disabled={busy}>Cancel</SmallButton>
          <SmallButton type="submit" variant="primary" disabled={busy || !name.trim() || (mode === "orchestrator" && !selectedOrch)}>
            {busy ? "Creating…" : "Create"}
          </SmallButton>
        </div>
      </form>
    </div>
  );
}
