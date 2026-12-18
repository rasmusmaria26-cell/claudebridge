import { useCallback, useMemo } from "react";
import { useWorkspace } from "../context/WorkspaceContext";
import { api } from "../services/api";
import { useResource } from "./useResource";

/** Agents of the current workspace (live) plus an id -> name lookup. */
export function useAgents() {
  const { workspace } = useWorkspace();
  const res = useResource(
    useCallback(() => api.agents(workspace.id), [workspace.id]),
    [workspace.id],
    ["agent.", "task."],
    250,
    `agents:${workspace.id}`,
  );
  const names = useMemo(() => new Map((res.data ?? []).map((a) => [a.id, a.name])), [res.data]);
  const nameOf = useCallback((id: string | null | undefined) => (id ? (names.get(id) ?? id.slice(0, 8)) : "—"), [names]);
  // Branch each agent is working on right now, keyed by the task it is executing.
  const branchByTask = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of res.data ?? []) {
      const branch = a.runner_health?.current_branch;
      if (a.current_task && typeof branch === "string" && branch) m.set(a.current_task.id, branch);
    }
    return m;
  }, [res.data]);
  return { ...res, nameOf, branchByTask };
}

export function useProjects() {
  const { workspace } = useWorkspace();
  const res = useResource(
    useCallback(() => api.projects(workspace.id), [workspace.id]),
    [workspace.id],
    ["project."],
    250,
    `projects:${workspace.id}`,
  );
  const names = useMemo(() => new Map((res.data ?? []).map((p) => [p.id, p.name])), [res.data]);
  const nameOf = useCallback((id: string | null | undefined) => (id ? (names.get(id) ?? id.slice(0, 8)) : "—"), [names]);
  return { ...res, nameOf };
}
