import { useMemo } from "react";
import { StatusPill } from "../components/ui";
import type { Agent, Project, Task } from "../types/api";
import { Empty, SmallButton } from "./parts";

export default function ProjectsView({
  projects,
  tasks,
  agents = [],
  writable = false,
  onSelectProject,
  onNewProject,
  onProvisionProject,
  onOpenMemory,
}: {
  projects: Project[];
  tasks: Task[];
  agents?: Agent[];
  writable?: boolean;
  onSelectProject: (projectId: string) => void;
  onNewProject?: () => void;
  onProvisionProject?: (projectId: string) => void;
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
  const hasCommanders = agents.some((a) => a.commander_id === null);

  return (
    <div className="min-w-0 space-y-2">
      {writable && onNewProject && (
        <div className="flex items-center justify-end">
          <SmallButton variant="primary" onClick={onNewProject}>+ New project</SmallButton>
        </div>
      )}
      {projects.length === 0 ? (
        <div className="panel-card rounded-xl p-3">
          <Empty>No projects in this workspace yet.</Empty>
        </div>
      ) : (
        <ul className="min-w-0 space-y-1.5">
          {projects.map((p) => {
            const c = counts.get(p.id) ?? { total: 0, active: 0 };
            const orch = nameOf(p.orchestrator_agent_id);
            return (
              <li key={p.id} className="panel-row min-w-0 space-y-1.5 rounded-xl p-2.5">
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
                      <StatusPill status={p.status} />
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
                {(onOpenMemory || (writable && hasCommanders && onProvisionProject)) && (
                  <div className="flex flex-wrap justify-end gap-1.5 border-t border-line/70 pt-1.5">
                    {onOpenMemory && (
                      <SmallButton onClick={() => onOpenMemory(p.id)}>
                        Memory
                      </SmallButton>
                    )}
                    {writable && hasCommanders && onProvisionProject && (
                      <SmallButton onClick={() => onProvisionProject(p.id)}>
                        {orch ? "Provision sub-agents" : "Set orchestrator"}
                      </SmallButton>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
