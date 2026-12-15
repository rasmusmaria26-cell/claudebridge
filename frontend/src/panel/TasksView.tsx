import { useMemo, useRef, useState } from "react";
import { CiPill, PrBadge } from "../components/ci";
import { StatusPill, Tag } from "../components/ui";
import type { Agent, Project, Task, TaskStatus } from "../types/api";
import { canReview } from "./NeedsReview";
import { Empty, SmallButton } from "./parts";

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
  role,
  previewManager,
  projectFilter,
  onProjectFilter,
  onOpenTask,
  onNewTask,
}: {
  tasks: Task[];
  projects: Project[];
  agents: Agent[];
  role?: "owner" | "admin" | "member" | "viewer" | null;
  previewManager?: boolean;
  projectFilter: string;
  onProjectFilter: (projectId: string) => void;
  onOpenTask: (taskId: string) => void;
  onNewTask: () => void;
}) {
  const [mode, setMode] = useState<Mode>("list");
  const [filter, setFilter] = useState<Filter>("all");
  const [activeCol, setActiveCol] = useState<string>("pending");
  const colRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const agentNames = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);
  const projectNames = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const writable = canReview(role, previewManager);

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

  const jumpToColumn = (key: string) => {
    setActiveCol(key);
    const el = colRefs.current[key];
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" });
    }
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
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <StatusPill status={t.status} />
          {t.priority !== "normal" && <StatusPill status={t.priority} />}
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

  return (
    <div className="min-w-0 space-y-2.5">
      <div className="panel-card min-w-0 space-y-2 rounded-xl p-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {projects.length > 0 ? (
            <select
              aria-label="Filter tasks by project"
              value={projectFilter}
              onChange={(e) => onProjectFilter(e.target.value)}
              className="h-7 min-w-0 flex-1 rounded-lg border border-line2 bg-canvas/70 px-2 text-[11px] text-ink"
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
          <div
            role="group"
            aria-label="Tasks layout"
            className="inline-flex h-7 shrink-0 items-center rounded-lg border border-line bg-surface p-0.5"
          >
            {(["list", "board"] as Mode[]).map((m) => {
              const active = mode === m;
              return (
                <button
                  key={m}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setMode(m)}
                  className={`cursor-pointer rounded-md px-2 py-0.5 text-[10.5px] font-medium capitalize transition-colors ${
                    active ? "bg-surface2 text-ink shadow-sm" : "text-muted hover:text-ink"
                  }`}
                >
                  {m}
                </button>
              );
            })}
          </div>
          {writable && (
            <SmallButton variant="primary" onClick={onNewTask}>
              + New task
            </SmallButton>
          )}
        </div>

        {mode === "list" ? (
          <div className="grid min-w-0 grid-cols-4 gap-1 rounded-lg bg-surface p-0.5" role="tablist" aria-label="Task status filter">
            {chips.map(([id, label]) => {
              const active = filter === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(id)}
                  className={`min-w-0 cursor-pointer truncate rounded-md px-1.5 py-1 text-[10.5px] font-medium transition-colors ${
                    active ? "bg-surface2 text-ink shadow-sm" : "text-muted hover:text-ink"
                  }`}
                >
                  {label} <span className="text-faint">{counts[id]}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="panel-scroll flex min-w-0 gap-1 overflow-x-auto pb-0.5" aria-label="Kanban columns">
            {byColumn.map((col) => {
              const active = activeCol === col.key;
              return (
                <button
                  key={col.key}
                  type="button"
                  onClick={() => jumpToColumn(col.key)}
                  className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-[10.5px] font-medium transition-colors ${
                    active
                      ? "border-accent/40 bg-accent/15 text-ink"
                      : "border-line bg-surface text-muted hover:text-ink"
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
          <ul className="min-w-0 space-y-1.5">
            {visible.map((t) => (
              <li key={t.id} className="min-w-0">
                <button
                  type="button"
                  onClick={() => onOpenTask(t.id)}
                  className="panel-row flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl p-2.5 text-left"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="min-w-0 truncate text-[12px] font-medium text-ink" title={t.title}>
                      {t.title}
                    </p>
                    {renderCardMeta(t)}
                  </div>
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="shrink-0 text-faint"
                  >
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : (
        <div
          data-testid="panel-kanban"
          className="panel-scroll flex min-w-0 snap-x snap-mandatory gap-2 overflow-x-auto pb-2"
        >
          {byColumn.map((col) => (
            <section
              key={col.key}
              ref={(el) => {
                colRefs.current[col.key] = el as HTMLDivElement | null;
              }}
              aria-label={`Column ${col.title}`}
              className="panel-card flex w-[248px] shrink-0 snap-start flex-col rounded-xl p-2.5"
            >
              <div className={`mb-2 h-1 w-full rounded-full ${col.accent}`} aria-hidden />
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-ink">{col.title}</h3>
                <span className="rounded-full border border-line bg-surface2 px-1.5 py-0.5 text-[10px] font-medium tabular-nums leading-none text-muted">
                  {col.items.length}
                </span>
              </div>
              {col.items.length === 0 ? (
                <div className="rounded-lg border border-dashed border-line2/70 bg-surface/40 px-2 py-4 text-center text-[11px] text-faint">
                  No tasks
                </div>
              ) : (
                <ul className="min-w-0 space-y-1.5">
                  {col.items.map((t) => (
                    <li key={t.id} className="min-w-0">
                      <button
                        type="button"
                        onClick={() => onOpenTask(t.id)}
                        className="panel-row w-full min-w-0 cursor-pointer space-y-1.5 rounded-lg p-2 text-left"
                      >
                        <p className="min-w-0 break-words text-[12px] font-medium leading-snug text-ink" title={t.title}>
                          {t.title}
                        </p>
                        {renderCardMeta(t)}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
