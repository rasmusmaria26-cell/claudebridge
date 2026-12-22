import { useMemo, useState } from "react";
import { CiPill, PrBadge } from "../components/ci";
import { Tag } from "../components/ui";
import type { Agent, Project, Task, TaskStatus } from "../types/api";
import { Empty, LIST, StatusLabel } from "./parts";

type Filter = "all" | "active" | "review" | "done";
type Mode = "list" | "board";

const ACTIVE_STATUSES = new Set(["pending", "assigned", "accepted", "running", "blocked"]);
const REVIEW_STATUSES = new Set(["submitted", "reviewing"]);
const DONE_STATUSES = new Set(["completed", "failed", "cancelled"]);

const KANBAN_COLUMNS: { key: string; title: string; statuses: TaskStatus[]; accent: string }[] = [
  { key: "pending", title: "Pending", statuses: ["pending", "blocked"], accent: "bg-faint" },
  { key: "assigned", title: "Assigned", statuses: ["assigned", "accepted"], accent: "bg-info/70" },
  { key: "running", title: "Running", statuses: ["running"], accent: "bg-info" },
  { key: "review", title: "Review", statuses: ["submitted", "reviewing"], accent: "bg-review" },
  { key: "completed", title: "Completed", statuses: ["completed"], accent: "bg-ok" },
  { key: "failed", title: "Failed", statuses: ["failed", "cancelled"], accent: "bg-bad" },
];

export default function TasksView({
  tasks,
  projects,
  agents,
  projectFilter,
  onProjectFilter,
  onOpenTask,
}: {
  tasks: Task[];
  projects: Project[];
  agents: Agent[];
  projectFilter: string;
  onProjectFilter: (projectId: string) => void;
  onOpenTask: (taskId: string) => void;
}) {
  const [mode, setMode] = useState<Mode>("list");
  const [filter, setFilter] = useState<Filter>("all");
  const [activeCol, setActiveCol] = useState<string>("pending");

  const agentNames = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);
  const projectNames = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);

  const scoped = useMemo(
    () => (projectFilter ? tasks.filter((t) => t.project_id === projectFilter) : tasks),
    [tasks, projectFilter],
  );

  const visible = useMemo(() => {
    if (filter === "active") return scoped.filter((t) => ACTIVE_STATUSES.has(t.status));
    if (filter === "review") return scoped.filter((t) => REVIEW_STATUSES.has(t.status));
    if (filter === "done") return scoped.filter((t) => DONE_STATUSES.has(t.status));
    return scoped;
  }, [scoped, filter]);

  const counts: Record<Filter, number> = useMemo(
    () => ({
      all: scoped.length,
      active: scoped.filter((t) => ACTIVE_STATUSES.has(t.status)).length,
      review: scoped.filter((t) => REVIEW_STATUSES.has(t.status)).length,
      done: scoped.filter((t) => DONE_STATUSES.has(t.status)).length,
    }),
    [scoped],
  );

  const byColumn = useMemo(
    () =>
      KANBAN_COLUMNS.map((col) => ({
        ...col,
        items: scoped.filter((t) => col.statuses.includes(t.status)),
      })),
    [scoped],
  );

  const chips: [Filter, string][] = [
    ["all", "All"],
    ["active", "Active"],
    ["review", "Review"],
    ["done", "Done"],
  ];

  const renderCardMeta = (t: Task) => {
    const project = (t as Task & { project_name?: string | null }).project_name ?? projectNames.get(t.project_id);
    const assignee = t.assigned_agent_id ? agentNames.get(t.assigned_agent_id) : undefined;
    return (
      <>
        {(project || assignee) && (
          <p className="min-w-0 truncate text-[10.5px] text-muted">
            {[project, assignee].filter(Boolean).join(" · ")}
          </p>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <StatusLabel status={t.status} />
          {t.priority !== "normal" && <StatusLabel status={t.priority} />}
          {(t.dependencies?.length ?? 0) > 0 && (
            <Tag>
              {t.dependencies.length} dep{t.dependencies.length > 1 ? "s" : ""}
            </Tag>
          )}
          {t.pull_request && <PrBadge pr={t.pull_request} status={t.ci_status} inert />}
          {!t.pull_request && t.ci_status && <CiPill status={t.ci_status} />}
        </div>
      </>
    );
  };

  const column = byColumn.find((c) => c.key === activeCol) ?? byColumn[0];

  const taskRow = (t: Task) => (
    <li key={t.id} className="min-w-0">
      <button
        type="button"
        onClick={() => onOpenTask(t.id)}
        className="panel-row flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-2 text-left"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <p className="min-w-0 truncate text-[12px] font-medium text-ink" title={t.title}>
            {t.title}
          </p>
          {renderCardMeta(t)}
        </div>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 text-faint">
          <path d="m9 18 6-6-6-6" />
        </svg>
      </button>
    </li>
  );

  return (
    <div className="min-w-0 space-y-2">
      <div className="min-w-0 space-y-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {projects.length > 0 ? (
            <select
              aria-label="Filter tasks by project"
              value={projectFilter}
              onChange={(e) => onProjectFilter(e.target.value)}
              className="h-7 min-w-0 flex-1 rounded-md border border-line bg-transparent px-1.5 text-[11px] text-ink"
            >
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="min-w-0 flex-1 text-[11px] font-medium text-muted">Tasks</span>
          )}
          <div role="group" aria-label="Tasks layout" className="inline-flex h-7 shrink-0 items-center gap-0.5">
            {(["list", "board"] as Mode[]).map((m) => {
              const active = mode === m;
              return (
                <button
                  key={m}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setMode(m)}
                  className={`cursor-pointer rounded-md px-2 py-1 text-[10.5px] font-medium capitalize transition-colors ${
                    active ? "bg-surface2 text-ink" : "text-muted hover:text-ink"
                  }`}
                >
                  {m}
                </button>
              );
            })}
          </div>
        </div>

        {mode === "list" ? (
          <div className="grid min-w-0 grid-cols-4 gap-0.5 rounded-lg bg-surface p-0.5" role="tablist" aria-label="Task status filter">
            {chips.map(([id, label]) => {
              const active = filter === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(id)}
                  className={`min-w-0 cursor-pointer truncate rounded-md px-1 py-1 text-[10.5px] font-medium transition-colors ${
                    active ? "bg-surface2 text-ink shadow-sm" : "text-muted hover:text-ink"
                  }`}
                >
                  {label} <span className="text-faint">{counts[id]}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="flex min-w-0 flex-wrap gap-x-0.5 gap-y-0.5" role="tablist" aria-label="Kanban columns">
            {byColumn.map((col) => {
              const active = column.key === col.key;
              return (
                <button
                  key={col.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveCol(col.key)}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[10.5px] font-medium transition-colors ${
                    active ? "bg-surface2 text-ink" : "text-muted hover:text-ink"
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${col.accent}`} aria-hidden />
                  <span>{col.title}</span>
                  <span className="tabular-nums text-faint">{col.items.length}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {mode === "list" ? (
        visible.length === 0 ? (
          <Empty>No tasks match this filter.</Empty>
        ) : (
          <ul className={`panel-surface p-1 ${LIST}`}>{visible.map(taskRow)}</ul>
        )
      ) : (
        <section data-testid="panel-kanban" aria-label={`Column ${column.title}`} className="min-w-0">
          {column.items.length === 0 ? (
            <Empty>No {column.title.toLowerCase()} tasks.</Empty>
          ) : (
            <ul className={`panel-surface p-1 ${LIST}`}>{column.items.map(taskRow)}</ul>
          )}
        </section>
      )}
    </div>
  );
}
