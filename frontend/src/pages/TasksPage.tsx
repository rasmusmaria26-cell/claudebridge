import { motion } from "framer-motion";
import { useCallback, useMemo, useState, type FormEvent } from "react";
import { CiChecksList, CiPill, PrBadge, blockReason, isBlocking } from "../components/ci";
import { Button, Drawer, EmptyState, ErrorState, Field, Input, Json, KeyValue, LoadingRows, Modal, Mono, PageHeader, Panel, Pill, Select, StatusPill, Tag, Textarea, cx } from "../components/ui";
import { useAuth } from "../context/AuthContext";
import { useWorkspace } from "../context/WorkspaceContext";
import { agentOptionLabel } from "../lib/agent";
import { relativeTime, useNow } from "../hooks/useNow";
import { useResource } from "../hooks/useResource";
import { useAgents, useProjects } from "../hooks/useWorkspaceData";
import { api, ApiError } from "../services/api";
import type { Task, TaskDetail, TaskStatus } from "../types/api";

export const COLUMNS: { key: string; title: string; statuses: TaskStatus[]; accent: string }[] = [
  { key: "pending", title: "Pending", statuses: ["pending", "blocked"], accent: "bg-faint" },
  { key: "assigned", title: "Assigned", statuses: ["assigned", "accepted"], accent: "bg-info/70" },
  { key: "running", title: "Running", statuses: ["running"], accent: "bg-info" },
  { key: "review", title: "Review", statuses: ["submitted", "reviewing"], accent: "bg-review" },
  { key: "completed", title: "Completed", statuses: ["completed"], accent: "bg-ok" },
  { key: "failed", title: "Failed", statuses: ["failed", "cancelled"], accent: "bg-bad" },
];

function TaskCard({ task, assignee, project, branch, onOpen }: { task: Task; assignee: string; project: string; branch?: string; onOpen: () => void }) {
  return (
    <motion.li initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.16 }}>
      <button
        type="button"
        onClick={onOpen}
        data-testid={`task-${task.title}`}
        className="liquid-glass-soft liquid-hover w-full rounded-xl p-3.5 text-left"
      >
        <p className="font-display text-sm font-medium leading-snug text-ink">{task.title}</p>
        <p className="mt-1 truncate font-mono text-[11px] text-faint">{project}</p>
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <StatusPill status={task.status} />
          {task.priority !== "normal" && <StatusPill status={task.priority} />}
          {task.dependencies.length > 0 && <Tag>{task.dependencies.length} dep{task.dependencies.length > 1 ? "s" : ""}</Tag>}
        </div>
        {task.pull_request && <div className="mt-2"><PrBadge pr={task.pull_request} status={task.ci_status} inert /></div>}
        <p className="mt-2.5 truncate border-t border-line/60 pt-2 text-xs text-muted">{assignee === "—" ? "Unassigned" : assignee}</p>
        {branch && <p className="mt-1 truncate font-mono text-[11px] text-accent" title="Branch being worked on right now">⎇ {branch}</p>}
      </button>
    </motion.li>
  );
}

function TaskDrawerBody({ taskId, onChanged }: { taskId: string; onChanged: () => void }) {
  const { nameOf } = useAgents();
  const now = useNow();
  const detail = useResource(useCallback(() => api.task(taskId), [taskId]), [taskId], ["task."]);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const t: TaskDetail | null = detail.data;

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setReason("");
      await detail.refetch();
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  }

  if (detail.loading) return <LoadingRows rows={4} label="Loading task" />;
  if (detail.error && !t) return <ErrorState error={detail.error} onRetry={detail.refetch} />;
  if (!t) return null;
  const terminal = t.status === "completed" || t.status === "cancelled";
  const inReview = t.status === "submitted" || t.status === "reviewing";
  const latest = t.results[0];
  const pr = latest?.pull_request ?? null;
  const gated = pr && isBlocking(latest?.ci_status) ? latest.ci_status : null;
  const refreshing = !!latest?.ci_refresh_requested_at;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill status={t.status} />
        <StatusPill status={t.priority} />
        <Mono>{t.id.slice(0, 8)}</Mono>
      </div>
      {t.description && <p className="whitespace-pre-wrap text-sm text-muted">{t.description}</p>}
      <KeyValue items={[
        ["Assignee", nameOf(t.assigned_agent_id)],
        ["Created", relativeTime(t.created_at, now)],
        ["Limits", `${t.max_turns} turns · ${Math.round(t.timeout_seconds / 60)} min${t.max_budget_usd ? ` · $${t.max_budget_usd}` : ""}`],
        ["Retries", `${t.retry_count} / ${t.max_retries}`],
        ["Depends on", t.dependencies.length ? t.dependencies.map((d) => d.slice(0, 8)).join(", ") : "—"],
      ]} />
      {t.acceptance_criteria.length > 0 && (
        <div>
          <h3 className="mb-2 text-[11px] font-medium uppercase tracking-[0.08em] text-muted">Acceptance criteria</h3>
          <ul className="list-disc space-y-1 pl-5 text-sm text-ink">
            {t.acceptance_criteria.map((c, i) => <li key={i}>{typeof c === "string" ? c : JSON.stringify(c)}</li>)}
          </ul>
        </div>
      )}
      {latest && (
        <div>
          <h3 className="mb-2 text-[11px] font-medium uppercase tracking-[0.08em] text-muted">Latest result</h3>
          <div className="space-y-2 rounded-md border border-line bg-canvas p-3">
            <p className="text-sm text-ink">{latest.result_summary}</p>
            <div className="flex flex-wrap gap-1.5">
              {latest.git_branch && <Tag>{latest.git_branch}</Tag>}
              {latest.git_commit && <Tag>{latest.git_commit.slice(0, 10)}</Tag>}
            </div>
            {pr && (
              <div className="flex flex-wrap items-center gap-2" data-testid="pull-request">
                <PrBadge pr={pr} status={latest.ci_status} />
                <StatusPill status={pr.state === "merged" ? "completed" : pr.state === "closed" ? "cancelled" : "running"} label={`PR ${pr.state}`} />
                {pr.review_decision && <StatusPill status={pr.review_decision === "approved" ? "approved" : pr.review_decision === "changes_requested" ? "rejected" : "waiting"} label={`GitHub review: ${pr.review_decision.replace(/_/g, " ")}`} />}
              </div>
            )}
            {Object.keys(latest.test_results).length > 0 && (
              <div>
                <p className="mb-1 text-[11px] text-faint">Agent's own test report (self-reported, not verified)</p>
                <Json value={latest.test_results} />
              </div>
            )}
          </div>
        </div>
      )}
      {pr && latest && (
        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted">CI checks (reported by GitHub)</h3>
            <div className="flex items-center gap-2">
              {latest.ci_checked_at && <Mono>read {relativeTime(latest.ci_checked_at, now)}</Mono>}
              {inReview && (
                <Button size="sm" disabled={busy || refreshing} onClick={() => void act(() => api.refreshCi(t.id))}>
                  {refreshing ? "Refresh requested…" : "Refresh checks"}
                </Button>
              )}
            </div>
          </div>
          <CiChecksList checks={latest.ci_checks ?? []} />
          {!latest.ci_checked_at && <p className="mt-2 text-xs text-muted">The runner has not read this pull request's checks yet. They appear here within about a minute.</p>}
        </div>
      )}
      <div>
        <h3 className="mb-2 text-[11px] font-medium uppercase tracking-[0.08em] text-muted">History</h3>
        <ol className="space-y-2 border-l border-line pl-4" aria-label="Task history">
          {t.events.map((e) => (
            <li key={e.id} className="relative text-sm">
              <span className="absolute -left-[21px] top-1.5 h-2 w-2 rounded-full bg-line2" aria-hidden />
              <span className="text-ink">{e.event_type === "status_changed" ? `${String(e.event_data.from ?? "")} → ${String(e.event_data.to ?? "")}` : e.event_type.replace(/_/g, " ")}</span>
              {typeof e.event_data.reason === "string" && e.event_data.reason && <span className="text-muted"> — {e.event_data.reason}</span>}
              <Mono className="ml-2">{relativeTime(e.created_at, now)}</Mono>
            </li>
          ))}
        </ol>
      </div>
      {!terminal && (
        <div className="space-y-3 border-t border-line pt-4">
          {error && <p role="alert" className="text-sm text-bad">{error}</p>}
          {inReview && (
            <>
              {gated && (
                <p role="status" data-testid="ci-gate" className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn">
                  Approval is blocked: {blockReason(gated)}. <CiPill status={gated} />
                  {" "}A human reviewer can still approve by writing a reason and using “Approve anyway”; that override is recorded.
                </p>
              )}
              <Field label={gated ? "Reason (required to reject or to approve anyway)" : "Reason (required to reject)"}>{(id) => <Textarea id={id} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What needs to change?" />}</Field>
              <div className="flex flex-wrap gap-2">
                {t.status === "submitted" && <Button disabled={busy} onClick={() => void act(() => api.reviewTask(t.id, "request_review"))}>Request review</Button>}
                <Button variant="primary" disabled={busy || !!gated} title={gated ? `Blocked: ${blockReason(gated)}` : undefined} onClick={() => void act(() => api.reviewTask(t.id, "approve", reason || undefined))}>Approve</Button>
                {gated && <Button variant="danger" disabled={busy || !reason.trim()} onClick={() => void act(() => api.reviewTask(t.id, "approve", reason, true))}>Approve anyway</Button>}
                <Button variant="danger" disabled={busy || !reason.trim()} onClick={() => void act(() => api.reviewTask(t.id, "reject", reason))}>Reject</Button>
              </div>
            </>
          )}
          <div className="flex flex-wrap gap-2">
            {t.status === "failed" && t.retry_count < t.max_retries && <Button disabled={busy} onClick={() => void act(() => api.retryTask(t.id))}>Retry</Button>}
            <Button variant="danger" disabled={busy} onClick={() => void act(() => api.setTaskStatus(t.id, "cancelled", "cancelled from dashboard"))}>Cancel task</Button>
          </div>
        </div>
      )}
    </>
  );
}

const LIMIT_DEFAULTS = { minutes: "30", turns: "20", retries: "0" };

/** Validates the guardrail inputs against the backend ranges (TaskCreateRequest). */
function parseLimits(v: { minutes: string; turns: string; budget: string; retries: string }) {
  const out: { timeout_seconds?: number; max_turns?: number; max_budget_usd?: number; max_retries?: number } = {};
  const int = (raw: string, label: string, min: number, max: number) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
    return n;
  };
  if (v.minutes !== LIMIT_DEFAULTS.minutes) out.timeout_seconds = int(v.minutes, "Timeout (minutes)", 1, 1440) * 60;
  if (v.turns !== LIMIT_DEFAULTS.turns) out.max_turns = int(v.turns, "Max turns", 1, 200);
  if (v.retries !== LIMIT_DEFAULTS.retries) out.max_retries = int(v.retries, "Max retries", 0, 10);
  if (v.budget.trim() !== "") {
    const n = Number(v.budget);
    if (!Number.isFinite(n) || n < 0 || n > 10000 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
      throw new Error("Max budget must be an amount from 0 to 10000 with at most 2 decimals.");
    }
    out.max_budget_usd = Math.round(n * 100) / 100;
  }
  return out;
}

function CreateTask({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const { workspace } = useWorkspace();
  const { me } = useAuth();
  const projects = useProjects();
  const agents = useAgents();
  const [project, setProject] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assignee, setAssignee] = useState("");
  const [priority, setPriority] = useState("normal");
  const [criteria, setCriteria] = useState("");
  const [deps, setDeps] = useState<string[]>([]);
  const [parent, setParent] = useState("");
  const [minutes, setMinutes] = useState(LIMIT_DEFAULTS.minutes);
  const [turns, setTurns] = useState(LIMIT_DEFAULTS.turns);
  const [budget, setBudget] = useState("");
  const [retries, setRetries] = useState(LIMIT_DEFAULTS.retries);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const projectId = project || projects.data?.[0]?.id || "";
  // Existing tasks of the chosen project: candidates for dependencies and a parent task.
  const siblings = useResource(
    useCallback(() => (open && projectId ? api.tasks(workspace.id, { project_id: projectId }) : Promise.resolve({ items: [], next_cursor: null })), [open, workspace.id, projectId]),
    [open, workspace.id, projectId],
    ["task."],
  );
  const existing = siblings.data?.items ?? [];

  function chooseProject(id: string) {
    setProject(id);
    setDeps([]);
    setParent("");
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    let limits: ReturnType<typeof parseLimits>;
    try {
      limits = parseLimits({ minutes, turns, budget, retries });
    } catch (err) {
      setError((err as Error).message);
      return;
    }
    const lines = criteria.split("\n").map((l) => l.trim()).filter(Boolean);
    setBusy(true);
    try {
      await api.createTask({
        project_id: projectId,
        title,
        description,
        priority,
        assigned_agent_id: assignee || undefined,
        ...(lines.length ? { acceptance_criteria: lines } : {}),
        ...(deps.length ? { dependencies: deps } : {}),
        ...(parent ? { parent_task_id: parent } : {}),
        ...limits,
      });
      setTitle(""); setDescription(""); setAssignee(""); setCriteria(""); setDeps([]); setParent("");
      setMinutes(LIMIT_DEFAULTS.minutes); setTurns(LIMIT_DEFAULTS.turns); setBudget(""); setRetries(LIMIT_DEFAULTS.retries);
      onCreated();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the task");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open={open} title="New task" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4" aria-label="New task">
        <Field label="Project">{(id) => <Select id={id} value={projectId} onChange={(e) => chooseProject(e.target.value)} required>{(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>}</Field>
        <Field label="Title">{(id) => <Input id={id} value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={300} />}</Field>
        <Field label="Description">{(id) => <Textarea id={id} value={description} onChange={(e) => setDescription(e.target.value)} />}</Field>
        <Field label="Acceptance criteria" hint="One criterion per line. The reviewer checks the result against these.">
          {(id) => <Textarea id={id} value={criteria} onChange={(e) => setCriteria(e.target.value)} placeholder={"pytest passes\nREADME updated"} />}
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Assign to" hint="Must be a member of the project.">{(id) => <Select id={id} value={assignee} onChange={(e) => setAssignee(e.target.value)}><option value="">Unassigned</option>{(agents.data ?? []).map((a) => <option key={a.id} value={a.id}>{agentOptionLabel(a, me?.user.id)}</option>)}</Select>}</Field>
          <Field label="Priority">{(id) => <Select id={id} value={priority} onChange={(e) => setPriority(e.target.value)}>{["low", "normal", "high", "urgent"].map((p) => <option key={p}>{p}</option>)}</Select>}</Field>
        </div>

        {existing.length > 0 && (
          <div className="space-y-4 border-t border-white/10 pt-4">
            <fieldset className="space-y-1.5">
              <legend className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-muted">Depends on</legend>
              <p className="text-xs text-faint">This task waits until the ones you tick are completed.</p>
              <ul className="max-h-32 space-y-1 overflow-y-auto" aria-label="Dependencies">
                {existing.map((t) => (
                  <li key={t.id}>
                    <label className="flex items-center gap-2 text-sm text-ink">
                      <input type="checkbox" checked={deps.includes(t.id)} onChange={(e) => setDeps((cur) => (e.target.checked ? [...cur, t.id] : cur.filter((x) => x !== t.id)))} aria-label={`Depends on ${t.title}`} />
                      <span className="truncate">{t.title}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
            <Field label="Parent task (optional)" hint="Makes this a subtask.">
              {(id) => <Select id={id} value={parent} onChange={(e) => setParent(e.target.value)}><option value="">None</option>{existing.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}</Select>}
            </Field>
          </div>
        )}

        <details className="rounded-xl border border-white/10 p-3">
          <summary className="cursor-pointer font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-muted">Limits &amp; guardrails</summary>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Field label="Timeout (minutes)" hint="Default 30.">{(id) => <Input id={id} type="number" inputMode="numeric" min={1} max={1440} step={1} value={minutes} onChange={(e) => setMinutes(e.target.value)} />}</Field>
            <Field label="Max turns" hint="1 to 200. Default 20.">{(id) => <Input id={id} type="number" inputMode="numeric" min={1} max={200} step={1} value={turns} onChange={(e) => setTurns(e.target.value)} />}</Field>
            <Field label="Max budget (USD)" hint="Optional spending cap.">{(id) => <Input id={id} type="number" inputMode="decimal" min={0} max={10000} step={0.01} value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="no cap" />}</Field>
            <Field label="Max retries" hint="0 to 10. Default 0.">{(id) => <Input id={id} type="number" inputMode="numeric" min={0} max={10} step={1} value={retries} onChange={(e) => setRetries(e.target.value)} />}</Field>
          </div>
        </details>

        {error && <p role="alert" className="text-sm text-bad">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !projectId || !title.trim()}>Create task</Button>
        </div>
      </form>
    </Modal>
  );
}

export default function TasksPage() {
  const { workspace } = useWorkspace();
  const agents = useAgents();
  const projects = useProjects();
  const [projectFilter, setProjectFilter] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const tasks = useResource(
    useCallback(() => api.tasks(workspace.id, { project_id: projectFilter || undefined }), [workspace.id, projectFilter]),
    [workspace.id, projectFilter],
    ["task."],
    250,
    `tasks:${workspace.id}:${projectFilter || "all"}`,
  );
  const grouped = useMemo(() => {
    const items = tasks.data?.items ?? [];
    return COLUMNS.map((c) => ({ ...c, tasks: items.filter((t) => c.statuses.includes(t.status)) }));
  }, [tasks.data]);
  const total = tasks.data?.items.length ?? 0;

  return (
    <>
      <PageHeader
        title="Tasks"
        subtitle={tasks.data ? `${total} task${total === 1 ? "" : "s"}` : undefined}
        actions={
          <>
            <Select aria-label="Filter by project" className="h-9 w-48 py-1" value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)}>
              <option value="">All projects</option>
              {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
            <Button variant="primary" onClick={() => setCreating(true)}>New task</Button>
          </>
        }
      />
      {tasks.loading ? (
        <LoadingRows rows={4} label="Loading tasks" />
      ) : tasks.error && !tasks.data ? (
        <ErrorState error={tasks.error} onRetry={tasks.refetch} />
      ) : total === 0 ? (
        <div className="space-y-5">
          <Panel>
            <EmptyState title="No tasks yet" hint="Create one here, or let an agent delegate work through ClaudeBridge." action={<Button variant="primary" onClick={() => setCreating(true)}>New task</Button>} />
          </Panel>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[
              ["01 · Delegate", "Assign & Dependencies", "Scope tasks with acceptance criteria, turn/budget limits, and prerequisite dependencies."],
              ["02 · Execute", "Isolated Worktrees", "Runners claim tasks atomically and work on dedicated branches without touching local state."],
              ["03 · Verify", "Independent Review", "Reviewers inspect git commits and test results before approving or sending back feedback."],
              ["04 · Complete", "Release Dependents", "Approved tasks automatically unblock downstream workflow steps and record audit logs."],
            ].map(([step, heading, body]) => (
              <div key={step} className="liquid-glass liquid-hover rounded-2xl p-4">
                <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-accent">{step}</p>
                <h3 className="font-display mt-1.5 text-sm font-medium text-ink">{heading}</h3>
                <p className="mt-1 text-xs leading-relaxed text-muted">{body}</p>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="flex gap-3.5 overflow-x-auto pb-3" data-testid="task-board">
          {grouped.map((col) => (
            <section key={col.key} aria-label={`${col.title} tasks`} className="liquid-glass relative w-[230px] min-w-[230px] flex-1 overflow-hidden rounded-2xl">
              <span className={cx("absolute inset-x-0 top-0 h-0.5", col.accent)} aria-hidden />
              <header className="flex items-center justify-between border-b border-white/10 px-3.5 py-3">
                <h2 className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-muted">{col.title}</h2>
                <Pill className={cx("font-mono tabular-nums", col.tasks.length === 0 && "opacity-50")}>{col.tasks.length}</Pill>
              </header>
              <ul className="space-y-2 p-2.5">
                {col.tasks.length === 0 && <li className="px-2 py-6 text-center text-xs text-faint">Nothing here</li>}
                {col.tasks.map((t) => (
                  <TaskCard key={t.id} task={t} assignee={agents.nameOf(t.assigned_agent_id)} branch={agents.branchByTask.get(t.id)} project={projects.nameOf(t.project_id)} onOpen={() => setOpenId(t.id)} />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      <Drawer open={!!openId} title="Task" onClose={() => setOpenId(null)}>
        {openId && <TaskDrawerBody taskId={openId} onChanged={() => void tasks.refetch()} />}
      </Drawer>
      <CreateTask open={creating} onClose={() => setCreating(false)} onCreated={() => void tasks.refetch()} />
    </>
  );
}
