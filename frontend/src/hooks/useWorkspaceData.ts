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
  );
  const names = useMemo(() => new Map((res.data ?? []).map((a) => [a.id, a.name])), [res.data]);
  const nameOf = useCallback((id: string | null | undefined) => (id ? (names.get(id) ?? id.slice(0, 8)) : "—"), [names]);
  return { ...res, nameOf };
}

export function useProjects() {
  const { workspace } = useWorkspace();
  const res = useResource(
    useCallback(() => api.projects(workspace.id), [workspace.id]),
    [workspace.id],
    ["project."],
  );
  const names = useMemo(() => new Map((res.data ?? []).map((p) => [p.id, p.name])), [res.data]);
  const nameOf = useCallback((id: string | null | undefined) => (id ? (names.get(id) ?? id.slice(0, 8)) : "—"), [names]);
  return { ...res, nameOf };
}
