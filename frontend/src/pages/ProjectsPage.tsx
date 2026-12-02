import { useCallback, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Button, EmptyState, ErrorState, Field, Input, LoadingRows, Modal, Mono, PageHeader, Panel, Select, StatusPill, Tag, Textarea, cx } from "../components/ui";
import { useWorkspace } from "../context/WorkspaceContext";
import { relativeTime, useNow } from "../hooks/useNow";
import { useResource } from "../hooks/useResource";
import { useAgents, useProjects } from "../hooks/useWorkspaceData";
import { api, ApiError } from "../services/api";
import type { Project } from "../types/api";

function CreateProject({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (p: Project) => void }) {
  const { workspace } = useWorkspace();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [repo, setRepo] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const p = await api.createProject({ workspace_id: workspace.id, name, description: description || undefined, repository_url: repo || undefined });
      setName(""); setDescription(""); setRepo("");
      onCreated(p);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the project");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open={open} title="New project" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4" aria-label="New project">
        <Field label="Name">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required />}</Field>
        <Field label="Description">{(id) => <Textarea id={id} value={description} onChange={(e) => setDescription(e.target.value)} />}</Field>
        <Field label="Repository URL">{(id) => <Input id={id} value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="https://github.com/org/repo" />}</Field>
        {error && <p role="alert" className="text-sm text-bad">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !name.trim()}>Create project</Button>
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
  return (
    <Panel title="Shared context">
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
    <Panel title="Technical decisions" flush>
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
