import { useCallback, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Button, EmptyState, ErrorState, Field, Input, LoadingRows, Modal, Mono, PageHeader, Panel, Select, StatusPill, Tag, Textarea, cx, toneFor } from "../components/ui";
import { BarList, HeroStat, SegmentedBar, TaskGraph, type BarPart } from "../components/charts";
import { ToolIcon } from "../components/ToolIcon";
import { buildLanes } from "../lib/commanders";
import { toolKeyOf, type ToolKey } from "../lib/tools";
import { useWorkspace } from "../context/WorkspaceContext";
import { relativeTime, useNow } from "../hooks/useNow";
import { useResource, type Resource } from "../hooks/useResource";
import { useAgents, useProjects } from "../hooks/useWorkspaceData";
import { api, ApiError } from "../services/api";
import { MEMORY_CATEGORIES, type Decision, type ExecutorKind, type MemoryCategory, type Page, type Project, type Task } from "../types/api";

type AgentPick = { selected: boolean; canReview: boolean };
type SubSpecDraft = { enabled: boolean; count: number; role: string };
const DEFAULT_SPECS: Record<ExecutorKind, SubSpecDraft> = {
  codex: { enabled: true, count: 1, role: "backend" },
  agy: { enabled: true, count: 1, role: "frontend" },
  claude: { enabled: false, count: 1, role: "developer" },
};

/** Parses the optional JSON metadata box. Returns undefined when blank, throws a readable Error otherwise. */
function parseMetadata(text: string): Record<string, unknown> | undefined {
  if (!text.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Metadata must be valid JSON, e.g. {"owner": "platform"}');
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Metadata must be a JSON object");
  return parsed as Record<string, unknown>;
}

function CreateProject({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (p: Project) => void }) {
  const { workspace } = useWorkspace();
  const agents = useAgents();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [repo, setRepo] = useState("");
  const [mode, setMode] = useState<"single" | "orchestrator">("single");
  const [orchestratorId, setOrchestratorId] = useState("");
  const [subSpecs, setSubSpecs] = useState<Record<ExecutorKind, SubSpecDraft>>(DEFAULT_SPECS);
  const [picks, setPicks] = useState<Record<string, AgentPick>>({});
  const [brief, setBrief] = useState("");
  const [architecture, setArchitecture] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Project | null>(null);
  const [busy, setBusy] = useState(false);

  function reset() {
    setName(""); setDescription(""); setRepo(""); setMode("single"); setOrchestratorId(""); setSubSpecs(DEFAULT_SPECS); setPicks({}); setBrief(""); setArchitecture(""); setError(null); setCreated(null);
  }
  function close() {
    reset();
    onClose();
  }
  function setPick(id: string, patch: Partial<AgentPick>) {
    setPicks((cur) => ({ ...cur, [id]: { ...(cur[id] ?? { selected: false, canReview: false }), ...patch } }));
  }
  function setSpec(kind: ExecutorKind, patch: Partial<SubSpecDraft>) {
    setSubSpecs((cur) => ({ ...cur, [kind]: { ...cur[kind], ...patch } }));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const chosenOrch = mode === "orchestrator" && orchestratorId ? orchestratorId : undefined;
    let p: Project;
    try {
      p = await api.createProject({
        workspace_id: workspace.id,
        name,
        description: description || undefined,
        repository_url: repo || undefined,
        ...(chosenOrch ? { orchestrator_agent_id: chosenOrch } : {}),
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the project");
      setBusy(false);
      return;
    }
    // The project exists from here on: follow-up failures are reported, never rolled back.
    setCreated(p);
    const failures: string[] = [];
    if (chosenOrch) {
      const specs = (["codex", "agy", "claude"] as const)
        .filter((k) => subSpecs[k].enabled && subSpecs[k].count > 0)
        .map((k) => ({ executor: k, count: subSpecs[k].count, role: subSpecs[k].role.trim() || "developer" }));
      if (specs.length > 0) {
        try {
          await api.provisionProjectAgents(p.id, { orchestrator_agent_id: chosenOrch, specs });
        } catch (err) {
          failures.push(`provision sub-agents (${err instanceof ApiError ? err.message : "failed"})`);
        }
      }
    }
    for (const a of agents.data ?? []) {
      const pick = picks[a.id];
      if (!pick?.selected) continue;
      try {
        await api.addProjectAgent(p.id, a.id, pick.canReview ? { can_review: true } : {});
      } catch (err) {
        failures.push(`add agent ${a.name} (${err instanceof ApiError ? err.message : "failed"})`);
      }
    }
    const notes: { category: MemoryCategory; title: string; text: string }[] = [
      { category: "project_context", title: "Project context and requirements", text: brief },
      { category: "architecture", title: "Architecture and constraints", text: architecture },
    ];
    for (const n of notes) {
      if (!n.text.trim()) continue;
      try {
        await api.createMemory({ project_id: p.id, category: n.category, title: n.title, content: n.text.trim() });
      } catch (err) {
        failures.push(`save "${n.title}" (${err instanceof ApiError ? err.message : "failed"})`);
      }
    }
    setBusy(false);
    onCreated(p);
    if (failures.length === 0) {
      reset();
      onClose();
    } else {
      setError(`Project "${p.name}" was created, but some steps failed: ${failures.join("; ")}. You can finish them from the project page.`);
    }
  }

  const roster = agents.data ?? [];
  const commanders = roster.filter((a) => a.commander_id === null);
  return (
    <Modal open={open} title="New project" onClose={close}>
      <form onSubmit={submit} className="space-y-4" aria-label="New project">
        <fieldset disabled={busy || created !== null} className="space-y-4">
          <Field label="Name">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required maxLength={160} />}</Field>
          <Field label="Description">{(id) => <Textarea id={id} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={5000} />}</Field>
          <Field label="Repository URL">{(id) => <Input id={id} value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="https://github.com/org/repo" />}</Field>

          <div className="space-y-3 border-t border-white/10 pt-4">
            <h3 className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-muted">Execution mode</h3>
            <div className="flex gap-2" role="radiogroup" aria-label="Execution mode">
              <button
                type="button"
                role="radio"
                aria-checked={mode === "single"}
                onClick={() => setMode("single")}
                className={cx("flex-1 rounded-lg border px-3 py-2 text-left text-xs transition-colors", mode === "single" ? "border-accent bg-accent/10 text-ink" : "border-white/10 text-muted hover:text-ink")}
              >
                <span className="block font-medium">Single agent</span>
                <span className="text-[11px] text-faint">Assign existing agents manually</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mode === "orchestrator"}
                onClick={() => {
                  setMode("orchestrator");
                  if (!orchestratorId && commanders.length > 0) setOrchestratorId(commanders[0].id);
                }}
                className={cx("flex-1 rounded-lg border px-3 py-2 text-left text-xs transition-colors", mode === "orchestrator" ? "border-accent bg-accent/10 text-ink" : "border-white/10 text-muted hover:text-ink")}
              >
                <span className="block font-medium">Orchestrator + sub-agents</span>
                <span className="text-[11px] text-faint">Auto-provision hosted Codex / Antigravity workers</span>
              </button>
            </div>
            {mode === "orchestrator" && (
              <div className="space-y-3 rounded-xl border border-white/10 bg-white/[0.02] p-3">
                <Field label="Orchestrator agent" hint="Commander agent (usually Claude Code) that delegates tasks to hosted sub-agents.">
                  {(id) => (
                    <Select id={id} value={orchestratorId} onChange={(e) => setOrchestratorId(e.target.value)}>
                      <option value="">Select commander agent…</option>
                      {commanders.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.role})</option>)}
                    </Select>
                  )}
                </Field>
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted">Sub-agents to spawn on your Host Runner</p>
                  {(["codex", "agy", "claude"] as const).map((kind) => {
                    const spec = subSpecs[kind];
                    const label = kind === "agy" ? "Antigravity (agy)" : kind === "codex" ? "Codex" : "Claude";
                    return (
                      <div key={kind} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <label className="flex items-center gap-2 text-ink">
                          <input type="checkbox" checked={spec.enabled} onChange={(e) => setSpec(kind, { enabled: e.target.checked })} aria-label={`Enable ${label} sub-agents`} />
                          <ToolIcon tool={kind} size={14} />
                          <span>{label}</span>
                        </label>
                        {spec.enabled && (
                          <div className="flex items-center gap-2">
                            <Input aria-label={`${label} count`} type="number" min={1} max={5} value={spec.count} onChange={(e) => setSpec(kind, { count: Math.max(1, Math.min(5, Number(e.target.value) || 1)) })} className="h-7 w-14 px-2 py-1 text-xs" />
                            <Input aria-label={`${label} role`} value={spec.role} onChange={(e) => setSpec(kind, { role: e.target.value })} placeholder="role" className="h-7 w-24 px-2 py-1 text-xs" />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-white/10 pt-4">
            <h3 className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-muted">Initial agents &amp; review roles (optional)</h3>
            {roster.length === 0 ? (
              <p className="text-xs text-faint">No agents in this workspace yet. Register one in Settings, then add it to the project.</p>
            ) : (
              <ul className="space-y-1.5" aria-label="Initial agents">
                {roster.map((a) => {
                  const pick = picks[a.id];
                  return (
                    <li key={a.id} className="flex items-center justify-between gap-3 text-sm">
                      <label className="flex items-center gap-2 text-ink">
                        <input type="checkbox" checked={pick?.selected ?? false} onChange={(e) => setPick(a.id, { selected: e.target.checked })} aria-label={`Add ${a.name}`} />
                        <span>{a.name}</span>
                        <span className="text-xs text-muted">{a.role}</span>
                      </label>
                      <label className="flex items-center gap-1.5 text-xs text-muted">
                        <input type="checkbox" checked={pick?.canReview ?? false} disabled={!pick?.selected} onChange={(e) => setPick(a.id, { canReview: e.target.checked })} aria-label={`${a.name} can review`} />
                        Can review
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="space-y-4 border-t border-white/10 pt-4">
            <h3 className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-muted">Initial project brief (optional)</h3>
            <Field label="Project context / requirements" hint="Saved to shared memory so agents have context on their first task.">
              {(id) => <Textarea id={id} value={brief} onChange={(e) => setBrief(e.target.value)} />}
            </Field>
            <Field label="Architecture / constraints">
              {(id) => <Textarea id={id} value={architecture} onChange={(e) => setArchitecture(e.target.value)} />}
            </Field>
          </div>
        </fieldset>
        {error && <p role="alert" className="text-sm text-bad">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={close}>{created ? "Close" : "Cancel"}</Button>
          {!created && <Button type="submit" variant="primary" disabled={busy || !name.trim()}>Create project</Button>}
        </div>
      </form>
    </Modal>
  );
}

/** Add a shared-memory entry (POST /memory) from the dashboard. */
function AddContext({ project, open, onClose, onSaved }: { project: Project; open: boolean; onClose: () => void; onSaved: () => void }) {
  const [category, setCategory] = useState<MemoryCategory>("project_context");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [metadata, setMetadata] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    let meta: Record<string, unknown> | undefined;
    try {
      meta = parseMetadata(metadata);
    } catch (err) {
      setError((err as Error).message);
      return;
    }
    setBusy(true);
    try {
      await api.createMemory({ project_id: project.id, category, title, content, ...(meta ? { metadata: meta } : {}) });
      setTitle(""); setContent(""); setMetadata(""); setCategory("project_context");
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the context");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open={open} title="Add context" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4" aria-label="Add context">
        <Field label="Category" hint="Technical decisions go through Propose decision instead.">
          {(id) => <Select id={id} value={category} onChange={(e) => setCategory(e.target.value as MemoryCategory)}>{MEMORY_CATEGORIES.map((c) => <option key={c} value={c}>{c.replace(/_/g, " ")}</option>)}</Select>}
        </Field>
        <Field label="Title">{(id) => <Input id={id} value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={300} />}</Field>
        <Field label="Content">{(id) => <Textarea id={id} value={content} onChange={(e) => setContent(e.target.value)} required />}</Field>
        <Field label="Metadata (JSON, optional)" hint="Never put passwords, tokens or connection strings here: the server rejects them.">
          {(id) => <Textarea id={id} value={metadata} onChange={(e) => setMetadata(e.target.value)} placeholder='{"source": "design review"}' className="font-mono" />}
        </Field>
        {error && <p role="alert" className="text-sm text-bad">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !title.trim() || !content.trim()}>Save context</Button>
        </div>
      </form>
    </Modal>
  );
}

function ProvisionModal({ project, open, onClose, onProvisioned }: { project: Project; open: boolean; onClose: () => void; onProvisioned: () => void }) {
  const agents = useAgents();
  const commanders = (agents.data ?? []).filter((a) => a.commander_id === null);
  const [orchestratorId, setOrchestratorId] = useState(project.orchestrator_agent_id ?? commanders[0]?.id ?? "");
  const [specs, setSpecs] = useState<Record<ExecutorKind, SubSpecDraft>>(DEFAULT_SPECS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const selectedOrch = orchestratorId || project.orchestrator_agent_id || commanders[0]?.id || "";
  function updateSpec(kind: ExecutorKind, patch: Partial<SubSpecDraft>) {
    setSpecs((cur) => ({ ...cur, [kind]: { ...cur[kind], ...patch } }));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!selectedOrch) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const active = (["codex", "agy", "claude"] as const)
        .filter((k) => specs[k].enabled && specs[k].count > 0)
        .map((k) => ({ executor: k, count: specs[k].count, role: specs[k].role.trim() || "developer" }));
      const res = await api.provisionProjectAgents(project.id, { orchestrator_agent_id: selectedOrch, specs: active });
      await agents.refetch();
      onProvisioned();
      const unhosted = res.provisioned.filter((x) => x.hosting !== "hosted").map((x) => `${x.agent.name}: ${x.reason || "unhosted"}`);
      if (unhosted.length > 0) {
        setNote(`Provisioned ${res.provisioned.length} agent(s), waiting on Host Runner: ${unhosted.join("; ")}`);
      } else {
        onClose();
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not provision sub-agents");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} title="Provision orchestrator & sub-agents" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4" aria-label="Provision sub-agents">
        <Field label="Orchestrator agent">
          {(id) => (
            <Select id={id} value={selectedOrch} onChange={(e) => setOrchestratorId(e.target.value)} required>
              <option value="">Select commander…</option>
              {commanders.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.role})</option>)}
            </Select>
          )}
        </Field>
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted">Hosted sub-agents to create</p>
          {(["codex", "agy", "claude"] as const).map((kind) => {
            const spec = specs[kind];
            const label = kind === "agy" ? "Antigravity (agy)" : kind === "codex" ? "Codex" : "Claude";
            return (
              <div key={kind} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <label className="flex items-center gap-2 text-ink">
                  <input type="checkbox" checked={spec.enabled} onChange={(e) => updateSpec(kind, { enabled: e.target.checked })} />
                  <ToolIcon tool={kind} size={14} />
                  <span>{label}</span>
                </label>
                {spec.enabled && (
                  <div className="flex items-center gap-2">
                    <Input type="number" min={1} max={5} value={spec.count} onChange={(e) => updateSpec(kind, { count: Math.max(1, Math.min(5, Number(e.target.value) || 1)) })} className="h-7 w-14 px-2 py-1 text-xs" />
                    <Input value={spec.role} onChange={(e) => updateSpec(kind, { role: e.target.value })} className="h-7 w-24 px-2 py-1 text-xs" />
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {error && <p role="alert" className="text-sm text-bad">{error}</p>}
        {note && <p className="text-xs text-warn">{note}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          <Button type="submit" variant="primary" disabled={busy || !selectedOrch}>Provision</Button>
        </div>
      </form>
    </Modal>
  );
}

function Participants({ project }: { project: Project }) {
  const agents = useAgents();
  const projects = useProjects();
  const members = useResource(useCallback(() => api.projectMembers(project.id), [project.id]), [project.id], ["project.", "agent."]);
  const [pick, setPick] = useState("");
  const [provisioning, setProvisioning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const memberIds = new Set((members.data ?? []).map((m) => m.agent.id));
  const candidates = (agents.data ?? []).filter((a) => !memberIds.has(a.id));
  const hasCommanders = (agents.data ?? []).some((a) => a.commander_id === null);
  async function add() {
    if (!pick) return;
    setError(null);
    try {
      await api.addProjectAgent(project.id, pick);
      setPick("");
      await members.refetch();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not add the agent");
    }
  }
  return (
    <Panel title="Participating agents" action={hasCommanders ? <Button size="sm" onClick={() => setProvisioning(true)}>Provision sub-agents</Button> : undefined} flush>
      <ProvisionModal
        project={project}
        open={provisioning}
        onClose={() => setProvisioning(false)}
        onProvisioned={() => {
          void members.refetch();
          void projects.refetch();
        }}
      />
      {members.loading ? <div className="p-4"><LoadingRows rows={2} /></div> : members.error && !members.data ? <div className="p-4"><ErrorState error={members.error} onRetry={members.refetch} /></div> : (members.data ?? []).length === 0 ? (
        <EmptyState title="No agents on this project" hint="Add an agent so it can receive tasks and read the project's memory." />
      ) : (
        <ul className="divide-y divide-line">
          {members.data?.map((m) => {
            const tool = toolKeyOf(m.agent);
            return (
              <li key={m.agent.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="flex items-center gap-2">
                  {tool && <ToolIcon tool={tool} size={15} />}
                  <div>
                    <p className="text-sm text-ink">{m.agent.name}</p>
                    <p className="text-xs text-muted">{m.agent.role}</p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {m.agent.id === project.orchestrator_agent_id && <Tag>orchestrator</Tag>}
                  {m.agent.executor && !m.agent.host_id && <Tag>unhosted</Tag>}
                  {m.permissions.can_review === true && <Tag>can review</Tag>}
                  <StatusPill status={m.agent.status} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {candidates.length > 0 && (
        <div className="flex items-center gap-2 border-t border-line p-3">
          <Select aria-label="Agent to add" className="h-8 py-1 text-xs" value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Add an agent…</option>
            {candidates.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select>
          <Button size="sm" disabled={!pick} onClick={() => void add()}>Add</Button>
        </div>
      )}
      {error && <p role="alert" className="px-4 pb-3 text-xs text-bad">{error}</p>}
    </Panel>
  );
}

/** Long text collapsed to a few lines, with a toggle to read it all. */
function Collapsible({ text, lines = 3 }: { text: string; lines?: 2 | 3 }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 200 || text.split("\n").length > lines;
  return (
    <div>
      <p className={cx("whitespace-pre-wrap text-sm leading-relaxed text-muted", !open && (lines === 2 ? "line-clamp-2" : "line-clamp-3"))}>{text}</p>
      {long && (
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="mt-1 text-xs text-accent hover:underline">
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

/** A collapsed group of rows, e.g. completed tasks or replaced decisions. */
function FoldedGroup({ label, count, children }: { label: string; count: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (count === 0) return null;
  return (
    <div className="border-t border-white/10">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm text-muted hover:text-ink">
        <span>{label} ({count})</span>
        <span aria-hidden className="text-xs">{open ? "Hide" : "Show"}</span>
      </button>
      {open && children}
    </div>
  );
}

const DONE_TASK = new Set(["completed", "cancelled"]);
/** "blocked" is deliberately absent: tasks waiting on a dependency are blocked by design. */
const TROUBLED_TASK = new Set(["failed", "rejected", "timed_out"]);

function TaskRow({ t, numberOf, assignee, branch, tool }: { t: Task; numberOf: Map<string, number>; assignee: string; branch?: string; tool?: ToolKey | null }) {
  const waits = t.dependencies.map((d) => numberOf.get(d)).filter((n): n is number => n !== undefined).sort((x, y) => x - y);
  return (
    <li className="px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <p className="flex min-w-0 items-baseline gap-2 text-sm text-ink">
          <span className="shrink-0 font-mono text-xs text-faint">T{numberOf.get(t.id)}</span>
          <span className="truncate">{t.title}</span>
        </p>
        <StatusPill status={t.status} />
      </div>
      <p className="mt-0.5 flex flex-wrap items-center gap-x-1 text-xs text-muted">
        {tool && <ToolIcon tool={tool} size={14} className="mr-1" />}
        {assignee}
        {waits.length > 0 && <> · waits for {waits.map((n) => `T${n}`).join(", ")}</>}
        {branch && <> · <span className="font-mono text-accent" title="Branch being worked on right now">⎇ {branch}</span></>}
      </p>
    </li>
  );
}

const STATUS_ORDER = ["completed", "running", "submitted", "reviewing", "accepted", "assigned", "pending", "blocked", "failed", "cancelled"];

/** At-a-glance progress: one headline number, the status split and who carries the open work. */
function ProgressPanel({ tasks }: { tasks: Resource<Page<Task>> }) {
  const { nameOf } = useAgents();
  const items = tasks.data?.items ?? [];
  if (items.length === 0) return null;
  const counts = new Map<string, number>();
  items.forEach((t) => counts.set(t.status, (counts.get(t.status) ?? 0) + 1));
  const statuses = [...STATUS_ORDER.filter((s) => counts.has(s)), ...[...counts.keys()].filter((s) => !STATUS_ORDER.includes(s))];
  const parts: BarPart[] = statuses.map((s) => ({ key: s, label: s.replace(/_/g, " "), value: counts.get(s) ?? 0, tone: toneFor(s) }));
  const load = new Map<string, number>();
  items.filter((t) => !DONE_TASK.has(t.status)).forEach((t) => {
    const who = t.assigned_agent_id ? nameOf(t.assigned_agent_id) : "Unassigned";
    load.set(who, (load.get(who) ?? 0) + 1);
  });
  const rows = [...load.entries()].sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ key: label, label, value }));
  return (
    <Panel title="Progress">
      <div className="grid gap-6 md:grid-cols-[auto_1fr] md:items-center">
        <HeroStat value={counts.get("completed") ?? 0} of={items.length} label="tasks completed" />
        <SegmentedBar parts={parts} ariaLabel="Tasks by status" />
      </div>
      {rows.length > 0 && (
        <div className="mt-6 border-t border-white/10 pt-4">
          <h3 className="mb-3 text-xs font-medium text-muted">Open tasks per agent</h3>
          <BarList rows={rows} ariaLabel="Open tasks per agent" />
        </div>
      )}
    </Panel>
  );
}

function TasksTab({ tasks }: { tasks: Resource<Page<Task>> }) {
  const { nameOf, branchByTask, data: agentList } = useAgents();
  const items = tasks.data?.items ?? [];
  const open = items.filter((t) => !DONE_TASK.has(t.status));
  const done = items.filter((t) => DONE_TASK.has(t.status));
  const ordered = [...items].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const numberOf = new Map(ordered.map((t, i) => [t.id, i + 1]));
  const who = (t: Task) => (nameOf(t.assigned_agent_id) === "—" ? "Unassigned" : nameOf(t.assigned_agent_id));
  const { lanes, graphTasks } = buildLanes(ordered, agentList ?? []);
  const toolFor = (t: Task) => toolKeyOf((agentList ?? []).find((a) => a.id === t.assigned_agent_id));
  return (
    <div className="space-y-4">
    {ordered.some((t) => t.dependencies.length > 0) && (
      <Panel title="How the work flows"><TaskGraph tasks={graphTasks} lanes={lanes} /></Panel>
    )}
    <Panel title="Tasks" action={<Link to="/tasks" className="text-xs text-muted hover:text-ink">Open board</Link>} flush>
      {tasks.loading ? <div className="p-4"><LoadingRows rows={3} /></div> : tasks.error && !tasks.data ? <div className="p-4"><ErrorState error={tasks.error} onRetry={tasks.refetch} /></div> : items.length === 0 ? (
        <EmptyState title="No tasks yet" hint="Create tasks on the Tasks page and assign them to an agent." />
      ) : (
        <>
          {open.length === 0 ? <p className="px-4 py-3 text-sm text-muted">Everything is done.</p> : (
            <ul className="divide-y divide-line">{open.map((t) => <TaskRow key={t.id} t={t} numberOf={numberOf} assignee={who(t)} branch={branchByTask.get(t.id)} tool={toolFor(t)} />)}</ul>
          )}
          <FoldedGroup label="Completed" count={done.length}>
            <ul className="divide-y divide-line">{done.map((t) => <TaskRow key={t.id} t={t} numberOf={numberOf} assignee={who(t)} branch={branchByTask.get(t.id)} tool={toolFor(t)} />)}</ul>
          </FoldedGroup>
        </>
      )}
    </Panel>
    </div>
  );
}

function SharedContext({ project }: { project: Project }) {
  const ctx = useResource(useCallback(() => api.projectContext(project.id), [project.id]), [project.id], ["memory.", "decision.", "task."]);
  const sections = Object.entries(ctx.data?.sections ?? {}).filter(([, v]) => v.length > 0);
  const [adding, setAdding] = useState(false);
  return (
    <Panel title="Shared context" action={<Button size="sm" onClick={() => setAdding(true)}>Add context</Button>}>
      <AddContext project={project} open={adding} onClose={() => setAdding(false)} onSaved={() => void ctx.refetch()} />
      {ctx.loading ? <LoadingRows rows={2} /> : ctx.error && !ctx.data ? <ErrorState error={ctx.error} onRetry={ctx.refetch} /> : sections.length === 0 ? (
        <p className="text-sm text-muted">Agents haven't saved any shared knowledge for this project yet.</p>
      ) : (
        <div className="space-y-6">
          {sections.map(([name, entries]) => (
            <div key={name}>
              <h3 className="mb-2 text-xs font-medium capitalize text-muted">{name.replace(/_/g, " ")} <span className="text-faint">({entries.length})</span></h3>
              <ul className="space-y-4">
                {entries.map((e) => (
                  <li key={e.id}>
                    <p className="text-sm font-medium text-ink">{e.title} <Mono>v{e.version}</Mono></p>
                    <Collapsible text={e.content} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

function DecisionRow({ d, proposer, now, onDecide }: { d: Decision; proposer: string; now: number; onDecide?: (id: string, ok: boolean) => void }) {
  return (
    <li className="space-y-2 px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm font-medium text-ink">{d.title}</p>
        <StatusPill status={d.status} />
      </div>
      <Collapsible text={d.description} />
      <p className="text-xs text-faint">Proposed by {proposer} · <Mono>{relativeTime(d.created_at, now)}</Mono></p>
      {d.status === "proposed" && onDecide && (
        <div className="flex gap-2">
          <Button size="sm" variant="primary" onClick={() => onDecide(d.id, true)}>Approve</Button>
          <Button size="sm" variant="danger" onClick={() => onDecide(d.id, false)}>Reject</Button>
        </div>
      )}
    </li>
  );
}

function DecisionsTab({ list }: { list: Resource<Decision[]> }) {
  const { nameOf } = useAgents();
  const now = useNow();
  const [error, setError] = useState<string | null>(null);
  async function decide(id: string, ok: boolean) {
    setError(null);
    try {
      await (ok ? api.approveDecision(id) : api.rejectDecision(id));
      await list.refetch();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not record the decision");
    }
  }
  const all = list.data ?? [];
  const waiting = all.filter((d) => d.status === "proposed");
  const inEffect = all.filter((d) => d.status === "approved");
  const older = all.filter((d) => d.status !== "proposed" && d.status !== "approved");
  const row = (d: Decision, onDecide?: (id: string, ok: boolean) => void) => (
    <DecisionRow key={d.id} d={d} proposer={nameOf(d.proposed_by_agent_id)} now={now} onDecide={onDecide} />
  );
  return (
    <div className="space-y-4">
      {all.length > 0 && (
        <SegmentedBar
          ariaLabel="Decisions by state"
          parts={[
            { key: "approved", label: "In effect", value: inEffect.length, tone: "ok" },
            { key: "proposed", label: "Waiting for approval", value: waiting.length, tone: "warn" },
            { key: "older", label: "Replaced or rejected", value: older.length, tone: "neutral" },
          ]}
        />
      )}
      <p className="text-sm text-muted">Agents propose decisions with <span className="font-mono text-xs">record_decision</span>. You approve them here to make them binding.</p>
      {list.loading ? <LoadingRows rows={3} /> : list.error && !list.data ? <ErrorState error={list.error} onRetry={list.refetch} /> : all.length === 0 ? (
        <Panel><EmptyState title="No decisions recorded" hint="When an agent proposes a decision it will appear here for your approval." /></Panel>
      ) : (
        <>
          {waiting.length > 0 && (
            <Panel title={`Waiting for your approval (${waiting.length})`} flush><ul className="divide-y divide-line">{waiting.map((d) => row(d, decide))}</ul></Panel>
          )}
          <Panel title={`In effect (${inEffect.length})`} flush>
            {inEffect.length === 0 ? <p className="px-4 py-3 text-sm text-muted">Nothing approved yet.</p> : <ul className="divide-y divide-line">{inEffect.map((d) => row(d))}</ul>}
            <FoldedGroup label="Replaced or rejected" count={older.length}>
              <ul className="divide-y divide-line">{older.map((d) => row(d))}</ul>
            </FoldedGroup>
          </Panel>
        </>
      )}
      {error && <p role="alert" className="text-xs text-bad">{error}</p>}
    </div>
  );
}

function Workflows({ project }: { project: Project }) {
  const { workspace } = useWorkspace();
  const list = useResource(useCallback(() => api.workflows(workspace.id, project.id), [workspace.id, project.id]), [workspace.id, project.id], ["workflow.", "task."]);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<unknown>) {
    setError(null);
    try { await fn(); await list.refetch(); } catch (e) { setError(e instanceof ApiError ? e.message : "Action failed"); }
  }
  const items = list.data?.items ?? [];
  if (!list.loading && !list.error && items.length === 0) return null; // an empty panel is just noise
  return (
    <Panel title="Workflows" flush>
      {list.loading ? <div className="p-4"><LoadingRows rows={2} /></div> : list.error && !list.data ? <div className="p-4"><ErrorState error={list.error} onRetry={list.refetch} /></div> : (
        <ul className="divide-y divide-line">
          {items.map((w) => (
            <li key={w.id} className="px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <p className="truncate text-sm text-ink">{w.name}</p>
                <StatusPill status={w.status} />
              </div>
              {w.status_reason && <p className="mt-1 text-xs text-muted">{w.status_reason}</p>}
              <div className="mt-2 flex gap-2">
                {w.status === "paused" && <Button size="sm" onClick={() => void run(() => api.resumeWorkflow(w.id))}>Resume</Button>}
                {(w.status === "running" || w.status === "paused") && <Button size="sm" variant="danger" onClick={() => void run(() => api.cancelWorkflow(w.id))}>Cancel</Button>}
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="px-4 pb-3 text-xs text-bad">{error}</p>}
    </Panel>
  );
}

type TabKey = "overview" | "tasks" | "decisions" | "context";

function ProjectView({ project }: { project: Project }) {
  const { workspace } = useWorkspace();
  const [tab, setTab] = useState<TabKey>("overview");
  const tasks = useResource(useCallback(() => api.tasks(workspace.id, { project_id: project.id }), [workspace.id, project.id]), [workspace.id, project.id], ["task."]);
  const decisions = useResource(useCallback(() => api.decisions(project.id), [project.id]), [project.id], ["decision."]);
  const taskItems = tasks.data?.items ?? [];
  const openTasks = taskItems.filter((t) => !DONE_TASK.has(t.status)).length;
  const troubled = taskItems.filter((t) => TROUBLED_TASK.has(t.status)).length;
  const waiting = (decisions.data ?? []).filter((d) => d.status === "proposed").length;
  const tabs: { key: TabKey; label: string; badge?: number; alert?: boolean }[] = [
    { key: "overview", label: "Overview" },
    { key: "tasks", label: "Tasks", badge: openTasks || undefined },
    { key: "decisions", label: "Decisions", badge: waiting || undefined, alert: waiting > 0 },
    { key: "context", label: "Context" },
  ];
  return (
    <div className="min-w-0 space-y-4">
      <div className="flex items-start justify-between gap-3 px-1">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-ink">{project.name}</h2>
          {project.repository_url && (/^https?:\/\//i.test(project.repository_url) ? <a href={project.repository_url} target="_blank" rel="noopener noreferrer" className="mt-1 inline-block break-all text-xs text-accent hover:underline">{project.repository_url}</a> : <span className="mt-1 inline-block break-all font-mono text-xs text-muted">{project.repository_url}</span>)}
        </div>
        <StatusPill status={project.status} />
      </div>
      <div role="tablist" aria-label="Project sections" className="flex gap-1 border-b border-white/10">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            id={`tab-${t.key}`}
            aria-selected={tab === t.key}
            aria-controls="project-tabpanel"
            onClick={() => setTab(t.key)}
            className={cx(
              "-mb-px inline-flex items-center gap-2 border-b-2 px-3.5 py-2.5 text-sm transition-colors",
              tab === t.key ? "border-accent font-medium text-ink" : "border-transparent text-muted hover:text-ink",
            )}
          >
            {t.label}
            {t.badge !== undefined && (
              <span className={cx("rounded-full px-1.5 py-0.5 text-[11px] leading-none", t.alert ? "bg-warn/20 text-warn" : "bg-white/10 text-muted")}>{t.badge}</span>
            )}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="project-tabpanel" aria-labelledby={`tab-${tab}`} className="space-y-4">
        {tab === "overview" && (
          <>
            {project.description && <Collapsible text={project.description} lines={3} />}
            {(waiting > 0 || troubled > 0) && (
              <Panel title="Needs your attention">
                <ul className="space-y-1.5 text-sm">
                  {waiting > 0 && <li><button type="button" className="text-accent hover:underline" onClick={() => setTab("decisions")}>{waiting} decision{waiting === 1 ? "" : "s"} waiting for approval</button></li>}
                  {troubled > 0 && <li><button type="button" className="text-accent hover:underline" onClick={() => setTab("tasks")}>{troubled} task{troubled === 1 ? "" : "s"} failed</button></li>}
                </ul>
              </Panel>
            )}
            <ProgressPanel tasks={tasks} />
            <Participants project={project} />
            <Workflows project={project} />
          </>
        )}
        {tab === "tasks" && <TasksTab tasks={tasks} />}
        {tab === "decisions" && <DecisionsTab list={decisions} />}
        {tab === "context" && <SharedContext project={project} />}
      </div>
    </div>
  );
}

export default function ProjectsPage() {
  const { projectId } = useParams();
  const navigate = useNavigate();
  const projects = useProjects();
  const [creating, setCreating] = useState(false);
  const list = projects.data ?? [];
  const current = list.find((p) => p.id === projectId) ?? (projectId ? undefined : list[0]);

  return (
    <>
      <PageHeader title="Projects" subtitle="Context, participants and decisions for each project" actions={<Button variant="primary" onClick={() => setCreating(true)}>New project</Button>} />
      {projects.loading ? (
        <LoadingRows rows={3} label="Loading projects" />
      ) : projects.error && !projects.data ? (
        <ErrorState error={projects.error} onRetry={projects.refetch} />
      ) : list.length === 0 ? (
        <div className="space-y-5">
          <Panel>
            <EmptyState
              title="No projects yet"
              hint="A project groups agents, tasks and shared memory."
              action={<Button variant="primary" onClick={() => setCreating(true)}>Create your first project</Button>}
            />
          </Panel>
          <div className="grid gap-4 md:grid-cols-3">
            <div className="liquid-glass liquid-hover rounded-2xl p-5">
              <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-accent">01 · Scoped Agents</p>
              <h3 className="font-display mt-2 text-base font-medium text-ink">Participating team &amp; roles</h3>
              <p className="mt-1.5 text-sm text-muted">Assign which Claude Code agents can access the repository, claim tasks, or review results.</p>
            </div>
            <div className="liquid-glass liquid-hover rounded-2xl p-5">
              <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-accent">02 · Shared Memory</p>
              <h3 className="font-display mt-2 text-base font-medium text-ink">Context &amp; technical decisions</h3>
              <p className="mt-1.5 text-sm text-muted">Keep architecture notes and human-approved decisions searchable across every session.</p>
            </div>
            <div className="liquid-glass liquid-hover rounded-2xl p-5">
              <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-accent">03 · Orchestration</p>
              <h3 className="font-display mt-2 text-base font-medium text-ink">Tasks &amp; approval workflows</h3>
              <p className="mt-1.5 text-sm text-muted">Track multi-step DAG pipelines, test evidence, and human approval checkpoints in one place.</p>
            </div>
          </div>
        </div>
      ) : (
        <div className="grid gap-5 lg:grid-cols-[240px_1fr]">
          <nav aria-label="Projects" className="liquid-glass space-y-1 self-start rounded-2xl p-2">
            {list.map((p) => (
              <Link
                key={p.id}
                to={`/projects/${p.id}`}
                aria-current={p.id === current?.id ? "page" : undefined}
                className={cx(
                  "block rounded-xl px-3.5 py-2 text-sm transition-all",
                  p.id === current?.id ? "bg-white/[0.14] font-medium text-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]" : "text-muted hover:bg-white/[0.06] hover:text-ink",
                )}
              >
                {p.name}
              </Link>
            ))}
          </nav>
          {current ? (
            <ProjectView key={current.id} project={current} />
          ) : (
            <Panel><EmptyState title="Project not found" hint="It may have been removed, or you may not have access." /></Panel>
          )}
        </div>
      )}
      <CreateProject open={creating} onClose={() => setCreating(false)} onCreated={(p) => { void projects.refetch(); navigate(`/projects/${p.id}`); }} />
    </>
  );
}
