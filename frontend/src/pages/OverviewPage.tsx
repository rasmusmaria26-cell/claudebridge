import { useCallback } from "react";
import { Link } from "react-router-dom";
import { EmptyState, ErrorState, LoadingRows, Mono, PageHeader, Panel, StatusPill, Tag } from "../components/ui";
import { useWorkspace } from "../context/WorkspaceContext";
import { relativeTime, useNow } from "../hooks/useNow";
import { useResource } from "../hooks/useResource";
import { useAgents } from "../hooks/useWorkspaceData";
import { api } from "../services/api";
import type { ActivityItem, Message } from "../types/api";

function Stat({ label, value, hint, to }: { label: string; value: number | string; hint?: string; to: string }) {
  return (
    <Link to={to} className="group rounded-lg border border-line bg-surface p-4 transition-colors hover:border-line2">
      <p className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted">{label}</p>
      <p className="mt-2 text-3xl font-semibold tracking-tight text-ink tabular-nums">{value}</p>
      {hint && <p className="mt-1 text-xs text-faint">{hint}</p>}
    </Link>
  );
}

export function describeActivity(a: ActivityItem): string {
  const meta = a.metadata ?? {};
  const base = a.action.replace(/\./g, " · ").replace(/_/g, " ");
  const reason = typeof meta.reason === "string" && meta.reason ? ` — ${meta.reason}` : "";
  return `${base}${reason}`;
}

export default function OverviewPage() {
  const { workspace } = useWorkspace();
  const now = useNow();
  const { nameOf } = useAgents();
  const overview = useResource(useCallback(() => api.overview(workspace.id), [workspace.id]), [workspace.id], [""]);
  const messages = useResource(
    useCallback(() => api.messages(workspace.id, { limit: 6 }), [workspace.id]),
    [workspace.id],
    ["message."],
  );
  const activity = useResource(
    useCallback(() => api.activity(workspace.id, { limit: 8 }), [workspace.id]),
    [workspace.id],
    [""],
  );

  const o = overview.data;
  return (
    <>
      <PageHeader title="Overview" subtitle={`Everything happening in ${workspace.name}`} />
      {overview.loading ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" role="status" aria-label="Loading overview">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skeleton h-24" />
          ))}
        </div>
      ) : overview.error && !o ? (
        <ErrorState error={overview.error} onRetry={overview.refetch} />
      ) : (
        o && (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Connected agents" value={o.agents.total - o.agents.offline} hint={`${o.agents.total} registered · ${o.agents.busy} busy`} to="/agents" />
            <Stat label="Active projects" value={o.active_projects} hint={`${o.running_workflows} workflows running`} to="/projects" />
            <Stat label="Running tasks" value={o.running_tasks} hint={`${Object.values(o.tasks_by_status).reduce((a, b) => a + b, 0)} total`} to="/tasks" />
            <Stat label="Pending approvals" value={o.pending_approvals} hint={o.pending_approvals ? "Waiting for you" : "All clear"} to="/approvals" />
          </div>
        )
      )}

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Panel title="Recent messages" action={<Link to="/messages" className="text-xs text-muted hover:text-ink">View all</Link>} flush>
          {messages.loading ? (
            <div className="p-4"><LoadingRows rows={3} /></div>
          ) : messages.error && !messages.data ? (
            <div className="p-4"><ErrorState error={messages.error} onRetry={messages.refetch} /></div>
          ) : messages.data && messages.data.items.length === 0 ? (
            <EmptyState title="No messages yet" hint="Messages between your agents will appear here as they talk." />
          ) : (
            <ul className="divide-y divide-line">
              {messages.data?.items.map((m: Message) => (
                <li key={m.id} className="flex items-start gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-ink">
                      {nameOf(m.sender_agent_id)} <span className="text-faint">→</span> {nameOf(m.receiver_agent_id)}
                    </p>
                    <p className="truncate text-xs text-muted">{m.subject ?? (typeof m.content.text === "string" ? m.content.text : m.message_type)}</p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <StatusPill status={m.delivery_status} />
                    <Mono>{relativeTime(m.created_at, now)}</Mono>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Recent activity" action={<Link to="/activity" className="text-xs text-muted hover:text-ink">View all</Link>} flush>
          {activity.loading ? (
            <div className="p-4"><LoadingRows rows={3} /></div>
          ) : activity.error && !activity.data ? (
            <div className="p-4"><ErrorState error={activity.error} onRetry={activity.refetch} /></div>
          ) : activity.data && activity.data.items.length === 0 ? (
            <EmptyState title="Nothing has happened yet" hint="Register an agent in Settings to get started." />
          ) : (
            <ul className="divide-y divide-line">
              {activity.data?.items.map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-sm text-ink">{describeActivity(a)}</p>
                    <p className="text-xs text-faint">
                      {a.actor_type === "agent" ? nameOf(a.actor_id) : a.actor_type}
                      {a.resource_type && <> · <Tag>{a.resource_type}</Tag></>}
                    </p>
                  </div>
                  <Mono>{relativeTime(a.created_at, now)}</Mono>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </>
  );
}
