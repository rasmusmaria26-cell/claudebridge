import { useState, type FormEvent } from "react";
import { agentOptionLabel } from "../lib/agent";
import type { Agent, Project } from "../types/api";
import { panelClient, toPanelError } from "./client";
import { Empty, ErrorBox, SmallButton, SubHeader } from "./parts";

const inputCls =
  "mt-1 h-8 w-full min-w-0 rounded-lg border border-line2 bg-canvas/75 px-2.5 text-xs placeholder:text-faint transition-colors focus:border-accent/60";

export default function NewTaskView({
  projects,
  agents,
  meId,
  defaultProjectId,
  onBack,
  onCreated,
}: {
  projects: Project[];
  agents: Agent[];
  meId?: string | null;
  defaultProjectId?: string;
  onBack: () => void;
  onCreated: () => void;
}) {
  const [projectId, setProjectId] = useState(defaultProjectId || projects[0]?.id || "");
  const effectiveProjectId = projectId || defaultProjectId || projects[0]?.id || "";
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assignedAgentId, setAssignedAgentId] = useState("");
  const [priority, setPriority] = useState<"low" | "normal" | "high" | "urgent">("normal");
  const [criteria, setCriteria] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const t = title.trim();
    if (!effectiveProjectId) return setError(new Error("Select a project first"));
    if (!t) return setError(new Error("Enter a task title"));
    setBusy(true);
    setError(null);
    const acceptanceCriteria = criteria
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      await panelClient.request("cb.createTask", {
        projectId: effectiveProjectId,
        title: t,
        description: description.trim(),
        priority,
        ...(assignedAgentId ? { assignedAgentId } : {}),
        ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
      });
      onCreated();
    } catch (err) {
      setError(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="New task" onBack={onBack} />
      {projects.length === 0 ? (
        <div className="panel-card rounded-xl p-3">
          <Empty>Create a project in the web dashboard before adding tasks.</Empty>
        </div>
      ) : (
        <form onSubmit={submit} className="panel-card min-w-0 space-y-2.5 rounded-xl p-3">
          <label className="block min-w-0 text-[11px] font-medium text-muted">
            Project
            <select
              value={effectiveProjectId}
              onChange={(e) => setProjectId(e.target.value)}
              className={inputCls}
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block min-w-0 text-[11px] font-medium text-muted">
            Title
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Fix invoice PDF formatting"
              className={inputCls}
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block min-w-0 text-[11px] font-medium text-muted">
              Assign bot
              <select
                value={assignedAgentId}
                onChange={(e) => setAssignedAgentId(e.target.value)}
                className={inputCls}
              >
                <option value="">Unassigned</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {agentOptionLabel(a, meId)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block min-w-0 text-[11px] font-medium text-muted">
              Priority
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as typeof priority)}
                className={inputCls}
              >
                <option value="low">low</option>
                <option value="normal">normal</option>
                <option value="high">high</option>
                <option value="urgent">urgent</option>
              </select>
            </label>
          </div>
          <label className="block min-w-0 text-[11px] font-medium text-muted">
            Instructions
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What should the agent do?"
              className="mt-1 w-full min-w-0 rounded-lg border border-line2 bg-canvas/75 p-2 text-xs placeholder:text-faint focus:border-accent/60"
            />
          </label>
          <label className="block min-w-0 text-[11px] font-medium text-muted">
            Acceptance criteria (optional, one per line)
            <textarea
              rows={2}
              value={criteria}
              onChange={(e) => setCriteria(e.target.value)}
              placeholder={"Tests pass\nUpdated docs"}
              className="mt-1 w-full min-w-0 rounded-lg border border-line2 bg-canvas/75 p-2 text-xs placeholder:text-faint focus:border-accent/60"
            />
          </label>
          {error && <ErrorBox error={error} />}
          <div className="flex gap-1.5 pt-0.5">
            <SmallButton type="submit" variant="primary" disabled={busy} className="h-8 flex-1 font-semibold">
              {busy ? "Creating…" : "Create task"}
            </SmallButton>
            <SmallButton variant="ghost" disabled={busy} onClick={onBack} className="h-8">
              Cancel
            </SmallButton>
          </div>
        </form>
      )}
    </div>
  );
}
