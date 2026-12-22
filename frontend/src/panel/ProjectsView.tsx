import { useMemo } from "react";
import type { Agent, Project, Task } from "../types/api";
import { DashboardLink, Empty, SmallButton, StatusLabel } from "./parts";

export default function ProjectsView({
  projects,
  tasks,
  agents = [],
  dashboardHref = null,
  onSelectProject,
  onOpenMemory,
}: {
  projects: Project[];
  tasks: Task[];
  agents?: Agent[];
  /** Web dashboard origin (already validated) for creating and provisioning projects. */
  dashboardHref?: string | null;
  onSelectProject: (projectId: string) => void;
  onOpenMemory?: (projectId: string) => void;
}) {
  const counts = useMemo(() => {
    const m = new Map<string, { total: number; active: number }>();
    for (const t of tasks) {
      const prev = m.get(t.project_id) ?? { total: 0, active: 0 };
      prev.total += 1;
      if (t.status !== "completed" && t.status !== "cancelled") prev.active += 1;
      m.set(t.project_id, prev);
    }
    return m;
  }, [tasks]);

  const nameOf = (id: string | null | undefined) => agents.find((a) => a.id === id)?.name;

  return (
    <div className="min-w-0 space-y-2">
      {projects.length === 0 ? (
        <Empty>No projects in this workspace yet.</Empty>
      ) : (
        <ul className="panel-surface min-w-0 space-y-0.5 p-1">
          {projects.map((p) => {
            const c = counts.get(p.id) ?? { total: 0, active: 0 };
            const orch = nameOf(p.orchestrator_agent_id);
            return (
              <li key={p.id} className="panel-row min-w-0 space-y-1 rounded-md px-2 py-1.5">
                <button
                  type="button"
                  onClick={() => onSelectProject(p.id)}
                  className="flex w-full min-w-0 cursor-pointer items-center gap-2 text-left"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-ink" title={p.name}>
                        {p.name}
                      </span>
                      <StatusLabel status={p.status} />
                    </div>
                    {p.description && (
                      <p className="min-w-0 truncate text-[11px] text-muted" title={p.description}>
                        {p.description}
                      </p>
                    )}
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-faint">
                      <span className="tabular-nums">{c.active} open · {c.total} total</span>
                      {orch && <span className="text-accent">orchestrator: {orch}</span>}
                      {p.repository_url && (
                        <span className="min-w-0 truncate font-mono" title={p.repository_url}>
                          {p.repository_url.replace(/^https?:\/\/(www\.)?/i, "")}
                        </span>
                      )}
                    </div>
                  </div>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 text-faint">
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                </button>
                {onOpenMemory && (
                  <div className="flex justify-end">
                    <SmallButton variant="ghost" onClick={() => onOpenMemory(p.id)}>
                      Memory
                    </SmallButton>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <DashboardLink href={dashboardHref} label="New project & provisioning" />
    </div>
  );
}
