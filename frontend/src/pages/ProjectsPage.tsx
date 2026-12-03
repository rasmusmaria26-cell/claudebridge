import { useCallback, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Button, EmptyState, ErrorState, Field, Input, LoadingRows, Modal, Mono, PageHeader, Panel, Select, StatusPill, Tag, Textarea, cx } from "../components/ui";
import { useWorkspace } from "../context/WorkspaceContext";
import { relativeTime, useNow } from "../hooks/useNow";
import { useResource } from "../hooks/useResource";
import { useAgents, useProjects } from "../hooks/useWorkspaceData";
import { api, ApiError } from "../services/api";
import { MEMORY_CATEGORIES, type Decision, type MemoryCategory, type Project } from "../types/api";

type AgentPick = { selected: boolean; canReview: boolean };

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
  const [picks, setPicks] = useState<Record<string, AgentPick>>({});
  const [brief, setBrief] = useState("");
  const [architecture, setArchitecture] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Project | null>(null);
  const [busy, setBusy] = useState(false);

  function reset() {
    setName(""); setDescription(""); setRepo(""); setPicks({}); setBrief(""); setArchitecture(""); setError(null); setCreated(null);
  }
  function close() {
    reset();
    onClose();
  }
  function setPick(id: string, patch: Partial<AgentPick>) {
    setPicks((cur) => ({ ...cur, [id]: { ...(cur[id] ?? { selected: false, canReview: false }), ...patch } }));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    let p: Project;
    try {
      p = await api.createProject({ workspace_id: workspace.id, name, description: description || undefined, repository_url: repo || undefined });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the project");
      setBusy(false);
      return;
    }
    // The project exists from here on: follow-up failures are reported, never rolled back.
    setCreated(p);
    const failures: string[] = [];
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
  return (
    <Modal open={open} title="New project" onClose={close}>
      <form onSubmit={submit} className="space-y-4" aria-label="New project">
        <fieldset disabled={busy || created !== null} className="space-y-4">
          <Field label="Name">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required maxLength={160} />}</Field>
          <Field label="Description">{(id) => <Textarea id={id} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={5000} />}</Field>
          <Field label="Repository URL">{(id) => <Input id={id} value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="https://github.com/org/repo" />}</Field>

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

/** Propose a technical decision (POST /projects/{id}/decisions); a human approves it afterwards. */
function ProposeDecision({ project, approved, open, onClose, onSaved }: { project: Project; approved: Decision[]; open: boolean; onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [rationale, setRationale] = useState("");
  const [supersedes, setSupersedes] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.proposeDecision(project.id, { title, description, rationale: rationale.trim() || undefined, supersedes_id: supersedes || undefined });
      setTitle(""); setDescription(""); setRationale(""); setSupersedes("");
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not propose the decision");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open={open} title="Propose decision" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4" aria-label="Propose decision">
        <Field label="Title">{(id) => <Input id={id} value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={300} />}</Field>
        <Field label="Description">{(id) => <Textarea id={id} value={description} onChange={(e) => setDescription(e.target.value)} required />}</Field>
        <Field label="Rationale (optional)">{(id) => <Textarea id={id} value={rationale} onChange={(e) => setRationale(e.target.value)} />}</Field>
        {approved.length > 0 && (
          <Field label="Replaces (optional)" hint="Approving this decision will supersede the one you pick.">
            {(id) => <Select id={id} value={supersedes} onChange={(e) => setSupersedes(e.target.value)}><option value="">Nothing</option>{approved.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}</Select>}
          </Field>
        )}
        {error && <p role="alert" className="text-sm text-bad">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !title.trim() || !description.trim()}>Propose decision</Button>
        </div>
      </form>
    </Modal>
  );
}

function Participants({ project }: { project: Project }) {
  const agents = useAgents();
  const members = useResource(useCallback(() => api.projectMembers(project.id), [project.id]), [project.id], ["project.", "agent."]);
  const [pick, setPick] = useState("");
  const [error, setError] = useState<string | null>(null);
  const memberIds = new Set((members.data ?? []).map((m) => m.agent.id));
  const candidates = (agents.data ?? []).filter((a) => !memberIds.has(a.id));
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
    <Panel title="Participating agents" flush>
      {members.loading ? <div className="p-4"><LoadingRows rows={2} /></div> : members.error && !members.data ? <div className="p-4"><ErrorState error={members.error} onRetry={members.refetch} /></div> : (members.data ?? []).length === 0 ? (
        <EmptyState title="No agents on this project" hint="Add an agent so it can receive tasks and read the project's memory." />
      ) : (
        <ul className="divide-y divide-line">
          {members.data?.map((m) => (
            <li key={m.agent.id} className="flex items-center justify-between gap-3 px-4 py-3">
              <div><p className="text-sm text-ink">{m.agent.name}</p><p className="text-xs text-muted">{m.agent.role}</p></div>
              <div className="flex items-center gap-2">
                {m.permissions.can_review === true && <Tag>can review</Tag>}
                <StatusPill status={m.agent.status} />
              </div>
            </li>
          ))}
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

function ProjectTasks({ project }: { project: Project }) {
  const { workspace } = useWorkspace();
  const { nameOf } = useAgents();
  const tasks = useResource(useCallback(() => api.tasks(workspace.id, { project_id: project.id }), [workspace.id, project.id]), [workspace.id, project.id], ["task."]);
  const byId = new Map((tasks.data?.items ?? []).map((t) => [t.id, t.title]));
  return (
    <Panel title="Tasks and dependencies" action={<Link to="/tasks" className="text-xs text-muted hover:text-ink">Open board</Link>} flush>
      {tasks.loading ? <div className="p-4"><LoadingRows rows={2} /></div> : tasks.error && !tasks.data ? <div className="p-4"><ErrorState error={tasks.error} onRetry={tasks.refetch} /></div> : (tasks.data?.items ?? []).length === 0 ? (
        <EmptyState title="No tasks yet" />
      ) : (
        <ul className="divide-y divide-line">
          {tasks.data?.items.map((t) => (
            <li key={t.id} className="px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <p className="truncate text-sm text-ink">{t.title}</p>
                <StatusPill status={t.status} />
              </div>
              <p className="mt-0.5 text-xs text-muted">
                {nameOf(t.assigned_agent_id) === "—" ? "Unassigned" : nameOf(t.assigned_agent_id)}
                {t.dependencies.length > 0 && <> · waits for {t.dependencies.map((d) => byId.get(d) ?? d.slice(0, 8)).join(", ")}</>}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Panel>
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
        <div className="space-y-5">
          {sections.map(([name, entries]) => (
            <div key={name}>
              <h3 className="mb-2 text-[11px] font-medium uppercase tracking-[0.08em] text-muted">{name.replace(/_/g, " ")}</h3>
              <ul className="space-y-3">
                {entries.map((e) => (
                  <li key={e.id}>
                    <p className="text-sm font-medium text-ink">{e.title} <Mono>v{e.version}</Mono></p>
                    <p className="line-clamp-3 whitespace-pre-wrap text-sm text-muted">{e.content}</p>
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

function Decisions({ project }: { project: Project }) {
  const { nameOf } = useAgents();
  const now = useNow();
  const list = useResource(useCallback(() => api.decisions(project.id), [project.id]), [project.id], ["decision."]);
  const [error, setError] = useState<string | null>(null);
  const [proposing, setProposing] = useState(false);
  async function decide(id: string, ok: boolean) {
    setError(null);
    try {
      await (ok ? api.approveDecision(id) : api.rejectDecision(id));
      await list.refetch();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not record the decision");
    }
  }
  return (
    <Panel title="Technical decisions" flush action={<Button size="sm" onClick={() => setProposing(true)}>Propose decision</Button>}>
      <ProposeDecision project={project} approved={(list.data ?? []).filter((d) => d.status === "approved")} open={proposing} onClose={() => setProposing(false)} onSaved={() => void list.refetch()} />
      {list.loading ? <div className="p-4"><LoadingRows rows={2} /></div> : list.error && !list.data ? <div className="p-4"><ErrorState error={list.error} onRetry={list.refetch} /></div> : (list.data ?? []).length === 0 ? (
        <EmptyState title="No decisions recorded" hint="Agents propose decisions here; you approve them to make them authoritative." />
      ) : (
        <ul className="divide-y divide-line">
          {list.data?.map((d) => (
            <li key={d.id} className="space-y-2 px-4 py-3">
              <div className="flex items-start justify-between gap-3">
                <p className="text-sm font-medium text-ink">{d.title}</p>
                <StatusPill status={d.status} />
              </div>
              <p className="whitespace-pre-wrap text-sm text-muted">{d.description}</p>
              <p className="text-xs text-faint">Proposed by {nameOf(d.proposed_by_agent_id)} · <Mono>{relativeTime(d.created_at, now)}</Mono></p>
              {d.status === "proposed" && (
                <div className="flex gap-2">
                  <Button size="sm" variant="primary" onClick={() => void decide(d.id, true)}>Approve</Button>
                  <Button size="sm" variant="danger" onClick={() => void decide(d.id, false)}>Reject</Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="px-4 pb-3 text-xs text-bad">{error}</p>}
    </Panel>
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
  return (
    <Panel title="Workflows" flush>
      {list.loading ? <div className="p-4"><LoadingRows rows={2} /></div> : list.error && !list.data ? <div className="p-4"><ErrorState error={list.error} onRetry={list.refetch} /></div> : items.length === 0 ? (
        <EmptyState title="No workflows" hint="Coordinator agents create workflows to run steps in order or in parallel." />
      ) : (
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
            <div className="min-w-0 space-y-4">
              <Panel>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-ink">{current.name}</h2>
                    {current.description && <p className="mt-1 text-sm text-muted">{current.description}</p>}
                    {current.repository_url && (/^https?:\/\//i.test(current.repository_url) ? <a href={current.repository_url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-block text-xs text-accent hover:underline">{current.repository_url}</a> : <span className="mt-2 inline-block font-mono text-xs text-muted">{current.repository_url}</span>)}
                  </div>
                  <StatusPill status={current.status} />
                </div>
              </Panel>
              <div className="grid gap-4 xl:grid-cols-2">
                <Participants project={current} />
                <ProjectTasks project={current} />
              </div>
              <Workflows project={current} />
              <Decisions project={current} />
              <SharedContext project={current} />
            </div>
          ) : (
            <Panel><EmptyState title="Project not found" hint="It may have been removed, or you may not have access." /></Panel>
          )}
        </div>
      )}
      <CreateProject open={creating} onClose={() => setCreating(false)} onCreated={(p) => { void projects.refetch(); navigate(`/projects/${p.id}`); }} />
    </>
  );
}
