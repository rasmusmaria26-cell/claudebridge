import { useCallback } from "react";
import { Link } from "react-router-dom";
import { EmptyState, ErrorState, LoadingRows, Mono, PageHeader, Panel, StatusPill, Tag, cx } from "../components/ui";
import { useWorkspace } from "../context/WorkspaceContext";
import { relativeTime, useNow } from "../hooks/useNow";
import { useResource } from "../hooks/useResource";
import { useAgents } from "../hooks/useWorkspaceData";
import { api } from "../services/api";
import type { ActivityItem, Message } from "../types/api";

function Stat({
  code,
  label,
  value,
  hint,
  to,
  highlight,
}: {
  code: string;
  label: string;
  value: number | string;
  hint?: string;
  to: string;
  highlight?: boolean;
}) {
  return (
    <Link
      to={to}
      className={cx(
        "panel-surface group relative overflow-hidden rounded-lg border p-4 transition-all hover:border-line2",
        highlight ? "border-accent/50" : "border-line",
      )}
    >
      {highlight && <span className="absolute inset-x-0 top-0 h-0.5 bg-accent" aria-hidden />}
      <div className="flex items-center justify-between gap-2">
        <p className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-muted">{label}</p>
        <span className="font-mono text-[10px] text-faint transition-colors group-hover:text-accent">{code} ↗</span>
      </div>
      <p className={cx("font-display mt-2.5 text-3xl font-semibold tracking-tight tabular-nums", highlight ? "text-accent" : "text-ink")}>
        {value}
      </p>
      {hint && <p className="mt-1 text-xs text-faint">{hint}</p>}
    </Link>
  );
}

const PIPELINE_COLORS: Record<string, string> = {
  running: "bg-info",
  submitted: "bg-review",
  reviewing: "bg-review",
  assigned: "bg-info/60",
  accepted: "bg-info/70",
  pending: "bg-faint",
  blocked: "bg-warn",
  completed: "bg-ok",
  failed: "bg-bad",
  cancelled: "bg-line2",
};

function TaskDistribution({ byStatus }: { byStatus: Record<string, number> }) {
  const entries = Object.entries(byStatus).filter(([, count]) => count > 0);
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  if (total === 0) return null;
  return (
    <div className="panel-surface mt-4 rounded-lg border border-line px-4 py-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-muted">Task distribution</span>
        <span className="font-mono text-[11px] text-faint">{total} total</span>
      </div>
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-canvas" aria-hidden>
        {entries.map(([status, count]) => (
          <div
            key={status}
            style={{ width: `${(count / total) * 100}%` }}
            className={cx("h-full transition-all", PIPELINE_COLORS[status] ?? "bg-muted")}
            title={`${status}: ${count}`}
          />
        ))}
      </div>
      <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1">
        {entries.map(([status, count]) => (
          <span key={status} className="inline-flex items-center gap-1.5 text-xs text-muted">
            <span className={cx("h-2 w-2 rounded-full", PIPELINE_COLORS[status] ?? "bg-muted")} aria-hidden />
            <span className="capitalize">{status.replace(/_/g, " ")}</span>
            <span className="font-mono text-[11px] text-ink">{count}</span>
          </span>
        ))}
      </div>
    </div>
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
            <div key={i} className="skeleton h-28" />
          ))}
        </div>
      ) : overview.error && !o ? (
        <ErrorState error={overview.error} onRetry={overview.refetch} />
      ) : (
        o && (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat
                code="AG"
                label="Connected agents"
                value={o.agents.total - o.agents.offline}
                hint={`${o.agents.total} registered · ${o.agents.busy} busy`}
                to="/agents"
              />
              <Stat
                code="PR"
                label="Active projects"
                value={o.active_projects}
                hint={`${o.running_workflows} workflows running`}
                to="/projects"
              />
              <Stat
                code="TK"
                label="Running tasks"
                value={o.running_tasks}
                hint={`${Object.values(o.tasks_by_status).reduce((a, b) => a + b, 0)} total`}
                to="/tasks"
              />
              <Stat
                code="AP"
                label="Pending approvals"
                value={o.pending_approvals}
                hint={o.pending_approvals ? "Waiting for you" : "All clear"}
                to="/approvals"
                highlight={o.pending_approvals > 0}
              />
            </div>
            <TaskDistribution byStatus={o.tasks_by_status} />
          </>
        )
      )}

      <div className="mt-6 grid gap-4 lg:grid-cols-[1.1fr_0.9fr]">
        <Panel title="Recent messages" action={<Link to="/messages" className="font-mono text-[11px] text-muted hover:text-accent">View all ↗</Link>} flush>
          {messages.loading ? (
            <div className="p-4"><LoadingRows rows={3} /></div>
          ) : messages.error && !messages.data ? (
            <div className="p-4"><ErrorState error={messages.error} onRetry={messages.refetch} /></div>
          ) : messages.data && messages.data.items.length === 0 ? (
            <EmptyState title="No messages yet" hint="Messages between your agents will appear here as they talk." />
          ) : (
            <ul className="divide-y divide-line">
              {messages.data?.items.map((m: Message) => (
                <li key={m.id} className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-surface2/40">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-ink">
                      {nameOf(m.sender_agent_id)} <span className="text-accent/70">→</span> {nameOf(m.receiver_agent_id)}
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted">{m.subject ?? (typeof m.content.text === "string" ? m.content.text : m.message_type)}</p>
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

        <Panel title="Recent activity" action={<Link to="/activity" className="font-mono text-[11px] text-muted hover:text-accent">View all ↗</Link>} flush>
          {activity.loading ? (
            <div className="p-4"><LoadingRows rows={3} /></div>
          ) : activity.error && !activity.data ? (
            <div className="p-4"><ErrorState error={activity.error} onRetry={activity.refetch} /></div>
          ) : activity.data && activity.data.items.length === 0 ? (
            <EmptyState title="Nothing has happened yet" hint="Register an agent in Settings to get started." />
          ) : (
            <ul className="divide-y divide-line">
              {activity.data?.items.map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-surface2/40">
                  <div className="min-w-0">
                    <p className="truncate text-sm text-ink">{describeActivity(a)}</p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-faint">
                      <span>{a.actor_type === "agent" ? nameOf(a.actor_id) : a.actor_type}</span>
                      {a.resource_type && <Tag>{a.resource_type}</Tag>}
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
