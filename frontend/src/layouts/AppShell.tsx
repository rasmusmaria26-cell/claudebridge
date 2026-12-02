import { NavLink, Outlet } from "react-router-dom";
import { useCallback } from "react";
import { Dot, Mono, Select, cx } from "../components/ui";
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
    <span
      data-testid="connection-badge"
      data-state={state}
      className={cx(
        "inline-flex items-center gap-2 rounded-full border px-2.5 py-0.5 font-mono text-[11px]",
        live ? "border-ok/25 bg-ok/5 text-ink" : state === "closed" ? "border-bad/30 bg-bad/10 text-bad" : "border-warn/30 bg-warn/10 text-warn",
      )}
    >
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
  const connectedAgents = overview.data ? overview.data.agents.total - overview.data.agents.offline : null;

  return (
    <div className="flex h-full flex-col bg-canvas md:flex-row">
      <aside className="flex shrink-0 flex-col border-b border-line bg-surface md:w-60 md:border-b-0 md:border-r">
        <div className="flex items-center justify-between gap-3 px-4 py-4 md:block md:border-b md:border-line/70">
          <div className="flex items-center gap-2.5">
            <div className="grid h-8 w-8 place-items-center rounded-md border border-accent/50 bg-accent/10 font-display text-[13px] font-bold tracking-tight text-accent shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]">
              CB
            </div>
            <div>
              <span className="font-display block text-sm font-semibold leading-none tracking-tight text-ink">ClaudeBridge</span>
              <span className="mt-1 hidden font-mono text-[9px] uppercase tracking-[0.18em] text-faint md:block">Agent Control</span>
            </div>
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
            <div className="flex items-center gap-2 md:mt-4 md:rounded-md md:border md:border-line md:bg-canvas/70 md:px-2.5 md:py-1.5">
              <span className="hidden h-1.5 w-1.5 shrink-0 rounded-full bg-accent/80 md:inline-block" aria-hidden />
              <p className="truncate text-xs text-muted" title={workspace.name}>
                {workspace.name}
              </p>
            </div>
          )}
        </div>
        <nav aria-label="Main" className="flex gap-0.5 overflow-x-auto px-2 pb-2 md:flex-1 md:flex-col md:overflow-visible md:py-3">
          {NAV.map(({ to, label, icon: Icon, end, badge }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                cx(
                  "relative flex shrink-0 items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors",
                  isActive ? "bg-surface2 text-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]" : "text-muted hover:bg-surface2/60 hover:text-ink",
                )
              }
            >
              {({ isActive }) => (
                <>
                  {isActive && (
                    <span
                      className="absolute left-0 top-1.5 hidden h-5 w-0.5 rounded-full bg-accent shadow-[0_0_8px_var(--color-accent)] md:block"
                      aria-hidden
                    />
                  )}
                  <span className={cx("transition-colors", isActive ? "text-accent" : "")}>
                    <Icon />
                  </span>
                  <span className={isActive ? "font-medium" : ""}>{label}</span>
                  {badge && pending > 0 && (
                    <span
                      data-testid="approvals-badge"
                      className="ml-auto rounded-full bg-accent px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none text-accent-ink"
                    >
                      {pending}
                    </span>
                  )}
                </>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="hidden border-t border-line bg-canvas/40 p-3.5 md:block">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-xs font-medium text-ink">{me?.user.display_name}</p>
              <p className="truncate text-[11px] text-faint">{me?.user.email}</p>
            </div>
            <button
              type="button"
              onClick={() => void logout()}
              className="shrink-0 rounded border border-line2 px-2 py-1 text-[11px] text-muted transition-colors hover:border-faint hover:text-ink"
            >
              Sign out
            </button>
          </div>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center justify-between gap-4 border-b border-line bg-surface/50 px-4 md:px-8">
          <div className="hidden items-center gap-3 md:flex">
            <Mono className="text-[11px] uppercase tracking-[0.12em] text-faint">WS // {workspace.name}</Mono>
            {connectedAgents !== null && (
              <span className="font-mono text-[11px] text-muted">
                · {connectedAgents} online
              </span>
            )}
          </div>
          <div className="ml-auto flex items-center gap-4">
            <ConnectionBadge />
            <button type="button" onClick={() => void logout()} className="text-xs text-muted hover:text-ink md:hidden">
              Sign out
            </button>
          </div>
        </div>
        <DisconnectedBanner />
        <main className="bg-telemetry-grid flex-1 overflow-y-auto px-4 py-6 md:px-8">
          <div className="mx-auto max-w-6xl">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
