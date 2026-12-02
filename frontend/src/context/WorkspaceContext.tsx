import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import type { Workspace } from "../types/api";
import { useAuth } from "./AuthContext";

const KEY = "claudebridge.workspace";

interface WorkspaceValue {
  workspace: Workspace;
  workspaces: Workspace[];
  select: (id: string) => void;
}

const WorkspaceContext = createContext<WorkspaceValue | null>(null);

function readSaved(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const { me } = useAuth();
  const [selected, setSelected] = useState<string | null>(readSaved);
  const workspaces = me?.workspaces ?? [];
  const workspace = workspaces.find((w) => w.id === selected) ?? workspaces[0];

  const value = useMemo(
    () =>
      workspace
        ? {
            workspace,
            workspaces,
            select: (id: string) => {
              setSelected(id);
              try {
                localStorage.setItem(KEY, id);
              } catch {
                /* ignore */
              }
            },
          }
        : null,
    [workspace, workspaces],
  );
  if (!value) return null;
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return ctx;
}
