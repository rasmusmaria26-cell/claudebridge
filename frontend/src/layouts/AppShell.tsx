import { NavLink, Outlet } from "react-router-dom";
import { useCallback } from "react";
import { Dot, Select, cx } from "../components/ui";
import {
  IconActivity,
  IconAgents,
  IconApprovals,
  IconMessages,
  IconOverview,
  IconProjects,
  IconSettings,
  IconTasks,
} from "../components/icons";
import { useAuth } from "../context/AuthContext";
import { useRealtime } from "../context/RealtimeContext";
import { useWorkspace } from "../context/WorkspaceContext";
import { useResource } from "../hooks/useResource";
import { api } from "../services/api";

const NAV = [
  { to: "/", label: "Overview", icon: IconOverview, end: true },
  { to: "/agents", label: "Agents", icon: IconAgents },
  { to: "/messages", label: "Messages", icon: IconMessages },
  { to: "/tasks", label: "Tasks", icon: IconTasks },
  { to: "/projects", label: "Projects", icon: IconProjects },
  { to: "/approvals", label: "Approvals", icon: IconApprovals, badge: true },
  { to: "/activity", label: "Activity", icon: IconActivity },
  { to: "/settings", label: "Settings", icon: IconSettings },
];

export function ConnectionBadge() {
  const { state } = useRealtime();
  const live = state === "open";
  const label = live ? "Live" : state === "closed" ? "Offline" : "Reconnecting…";
  return (
    <span data-testid="connection-badge" data-state={state} className="inline-flex items-center gap-2 text-xs text-muted">
      <Dot tone={live ? "ok" : state === "closed" ? "bad" : "warn"} pulse={live} />
      {label}
    </span>
  );
}

function DisconnectedBanner() {
  const { state } = useRealtime();
  if (state === "open" || state === "idle" || state === "connecting") return null;
  return (
    <div role="status" data-testid="disconnected-banner" className="border-b border-warn/30 bg-warn/10 px-6 py-2 text-xs text-warn">
      {state === "closed"
        ? "Live updates are off for this workspace. Data may be out of date until you refresh."
        : "Live connection lost. Reconnecting — what you see may be out of date."}
    </div>
  );
}

export default function AppShell() {
  const { me, logout } = useAuth();
  const { workspace, workspaces, select } = useWorkspace();
  const overview = useResource(
    useCallback(() => api.overview(workspace.id), [workspace.id]),
    [workspace.id],
    ["approval.", "workflow."],
  );
  const pending = overview.data?.pending_approvals ?? 0;

  return (
    <div className="flex h-full flex-col md:flex-row">
      <aside className="flex shrink-0 flex-col border-b border-line bg-surface md:w-56 md:border-b-0 md:border-r">
        <div className="flex items-center justify-between gap-3 px-4 py-4 md:block">
          <div className="flex items-center gap-2.5">
            <div className="grid h-7 w-7 place-items-center rounded-md border border-accent/40 text-[13px] font-semibold text-accent">CB</div>
            <span className="text-sm font-semibold tracking-tight">ClaudeBridge</span>
          </div>
          {workspaces.length > 1 ? (
            <Select aria-label="Workspace" className="mt-0 h-8 py-1 text-xs md:mt-4" value={workspace.id} onChange={(e) => select(e.target.value)}>
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </Select>
          ) : (
            <p className="truncate text-xs text-muted md:mt-4" title={workspace.name}>
              {workspace.name}
            </p>
          )}
        </div>
        <nav aria-label="Main" className="flex gap-0.5 overflow-x-auto px-2 pb-2 md:flex-1 md:flex-col md:overflow-visible md:pb-0">
          {NAV.map(({ to, label, icon: Icon, end, badge }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                cx(
                  "relative flex shrink-0 items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors",
                  isActive ? "bg-surface2 text-ink" : "text-muted hover:bg-surface2/60 hover:text-ink",
                )
              }
            >
              {({ isActive }) => (
                <>
                  {isActive && <span className="absolute left-0 top-1.5 hidden h-5 w-0.5 rounded-full bg-accent md:block" aria-hidden />}
                  <Icon />
                  <span>{label}</span>
                  {badge && pending > 0 && (
                    <span data-testid="approvals-badge" className="ml-auto rounded-full bg-accent px-1.5 text-[11px] font-semibold text-accent-ink">
                      {pending}
                    </span>
                  )}
                </>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="hidden border-t border-line p-3 md:block">
          <p className="truncate text-xs text-ink">{me?.user.display_name}</p>
          <p className="truncate text-[11px] text-faint">{me?.user.email}</p>
          <button type="button" onClick={() => void logout()} className="mt-2 text-xs text-muted transition-colors hover:text-ink">
            Sign out
          </button>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center justify-end gap-4 border-b border-line px-6">
          <ConnectionBadge />
          <button type="button" onClick={() => void logout()} className="text-xs text-muted hover:text-ink md:hidden">
            Sign out
          </button>
        </div>
        <DisconnectedBanner />
        <main className="flex-1 overflow-y-auto px-4 py-6 md:px-8">
          <div className="mx-auto max-w-6xl">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
