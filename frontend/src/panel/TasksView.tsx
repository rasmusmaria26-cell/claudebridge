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

const KANBAN_COLUMNS: {
  key: string;
  title: string;
  statuses: TaskStatus[];
  accent: string;
  terminal?: boolean;
  tint?: string;
}[] = [
  { key: "review", title: "Review", statuses: ["submitted", "reviewing"], accent: "bg-review", tint: "bg-review/5" },
  { key: "running", title: "Running", statuses: ["running"], accent: "bg-info" },
  { key: "assigned", title: "Assigned", statuses: ["assigned", "accepted"], accent: "bg-info/70" },
  { key: "pending", title: "Pending", statuses: ["pending", "blocked"], accent: "bg-faint" },
  { key: "completed", title: "Completed", statuses: ["completed"], accent: "bg-ok", terminal: true },
  { key: "failed", title: "Failed", statuses: ["failed", "cancelled"], accent: "bg-bad", terminal: true, tint: "bg-bad/5" },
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
  const [focusedCol, setFocusedCol] = useState<string | null>(null);
  const [collapsedCols, setCollapsedCols] = useState<Record<string, boolean>>({});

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

  const hasActiveWork = useMemo(
    () => byColumn.some((col) => !col.terminal && col.items.length > 0),
    [byColumn],
  );

  const isColumnOpen = (col: (typeof byColumn)[number]) => {
    if (focusedCol === col.key) return true;
    const override = collapsedCols[col.key];
    if (override !== undefined) return !override;
    return col.terminal ? !hasActiveWork : true;
  };

  const toggleColumn = (col: (typeof byColumn)[number]) => {
    const open = isColumnOpen(col);
    setCollapsedCols((prev) => ({ ...prev, [col.key]: open }));
  };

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

  const visibleColumns = focusedCol
    ? byColumn.filter((c) => c.key === focusedCol)
    : byColumn.filter((c) => c.items.length > 0);

  const taskRow = (t: Task, wrapTitle = false) => (
    <li key={t.id} className="min-w-0">
      <button
        type="button"
        onClick={() => onOpenTask(t.id)}
        className="panel-row flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-2 text-left"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <p
            className={
              wrapTitle
                ? "line-clamp-2 min-w-0 break-words text-[12px] font-medium leading-snug text-ink"
                : "min-w-0 truncate text-[12px] font-medium text-ink"
            }
            title={t.title}
          >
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
          <div className="grid min-w-0 grid-cols-3 gap-0.5 rounded-lg bg-surface p-0.5" role="group" aria-label="Kanban stages">
            {byColumn.map((col) => {
              const selected = focusedCol === col.key;
              const empty = col.items.length === 0;
              return (
                <button
                  key={col.key}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setFocusedCol((cur) => (cur === col.key ? null : col.key))}
                  className={`inline-flex min-w-0 cursor-pointer items-center justify-between gap-1 rounded-md px-1.5 py-1 text-[10.5px] font-medium transition-colors ${
                    selected ? "bg-surface2 text-ink shadow-sm" : empty ? "text-faint opacity-60 hover:opacity-90" : "text-muted hover:text-ink"
                  }`}
                >
                  <span className="inline-flex min-w-0 items-center gap-1">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${col.accent}`} aria-hidden />
                    <span className="truncate">{col.title}</span>
                  </span>
                  <span className="shrink-0 tabular-nums text-faint">{col.items.length}</span>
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
          <ul className={`panel-surface p-1 ${LIST}`}>{visible.map((t) => taskRow(t))}</ul>
        )
      ) : (
        <div data-testid="panel-kanban" className="min-w-0 space-y-2">
          {focusedCol && (
            <div className="flex items-center justify-between px-0.5 text-[10.5px] text-muted">
              <span>Showing {visibleColumns[0]?.title ?? focusedCol} only</span>
              <button
                type="button"
                onClick={() => setFocusedCol(null)}
                className="cursor-pointer font-medium text-ink underline-offset-2 hover:underline"
              >
                Show all stages
              </button>
            </div>
          )}
          {visibleColumns.length === 0 ? (
            <Empty>No tasks match this filter.</Empty>
          ) : (
            visibleColumns.map((col) => {
              const open = isColumnOpen(col);
              return (
                <section
                  key={col.key}
                  aria-label={`Column ${col.title}`}
                  className="panel-surface min-w-0 overflow-hidden"
                >
                  <div className={`h-0.5 w-full ${col.accent}`} aria-hidden />
                  {focusedCol ? (
                    <div className={`flex items-center justify-between gap-2 px-2.5 py-1.5 ${col.tint ?? ""}`}>
                      <span className="inline-flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-ink">
                        <span className={`h-1.5 w-1.5 rounded-full ${col.accent}`} aria-hidden />
                        {col.title}
                      </span>
                      <span className="text-[10.5px] font-medium tabular-nums text-muted">{col.items.length}</span>
                    </div>
                  ) : (
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => toggleColumn(col)}
                      className={`panel-row flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left ${col.tint ?? ""}`}
                    >
                      <span className="inline-flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-ink">
                        <span className={`h-1.5 w-1.5 rounded-full ${col.accent}`} aria-hidden />
                        {col.title}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[10.5px] font-medium tabular-nums text-muted">
                        <span>{col.items.length}</span>
                        <svg
                          width="11"
                          height="11"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                          className={`text-faint transition-transform ${open ? "rotate-90" : ""}`}
                        >
                          <path d="m9 18 6-6-6-6" />
                        </svg>
                      </span>
                    </button>
                  )}
                  {open &&
                    (col.items.length === 0 ? (
                      <div className="px-2.5 py-3 text-center text-[11px] text-faint">
                        No {col.title.toLowerCase()} tasks.
                      </div>
                    ) : (
                      <ul className={`px-1 pb-1 pt-0.5 ${LIST}`}>{col.items.map((t) => taskRow(t, true))}</ul>
                    ))}
                </section>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
