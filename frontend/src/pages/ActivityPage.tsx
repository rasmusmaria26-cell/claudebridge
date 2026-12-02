import { useCallback, useMemo, useState } from "react";
import { Button, EmptyState, ErrorState, LoadingRows, Mono, PageHeader, Panel, Tag, cx } from "../components/ui";
import { useWorkspace } from "../context/WorkspaceContext";
import { relativeTime, useNow } from "../hooks/useNow";
import { useResource } from "../hooks/useResource";
import { useAgents } from "../hooks/useWorkspaceData";
import { api, ApiError } from "../services/api";
import type { ActivityItem } from "../types/api";
import { describeActivity } from "./OverviewPage";

const FILTERS: { key: string; label: string; query: { resource_type?: string; action_prefix?: string } }[] = [
  { key: "all", label: "All", query: {} },
  { key: "tasks", label: "Tasks", query: { resource_type: "task" } },
  { key: "messages", label: "Messages", query: { resource_type: "message" } },
  { key: "agents", label: "Agents", query: { resource_type: "agent" } },
  { key: "workflows", label: "Workflows", query: { resource_type: "workflow" } },
  { key: "approvals", label: "Approvals", query: { resource_type: "approval" } },
  { key: "errors", label: "Errors", query: { action_prefix: "task.failed" } },
];

export default function ActivityPage() {
  const { workspace } = useWorkspace();
  const { nameOf } = useAgents();
  const now = useNow();
  const [filterKey, setFilterKey] = useState("all");
  const filter = FILTERS.find((f) => f.key === filterKey)!;
  const first = useResource(
    useCallback(() => api.activity(workspace.id, { ...filter.query, limit: 50 }), [workspace.id, filter]),
    [workspace.id, filterKey],
    [""],
  );
  const [older, setOlder] = useState<{ key: string; items: ActivityItem[]; cursor: string | null } | null>(null);
  const [moreError, setMoreError] = useState<ApiError | null>(null);

  const olderForFilter = older?.key === `${workspace.id}:${filterKey}` ? older : null;
  const items = useMemo(() => {
    const seen = new Map<string, ActivityItem>();
    for (const i of [...(first.data?.items ?? []), ...(olderForFilter?.items ?? [])]) seen.set(i.id, i);
    return [...seen.values()];
  }, [first.data, olderForFilter]);
  const cursor = olderForFilter ? olderForFilter.cursor : (first.data?.next_cursor ?? null);

  async function loadMore() {
    if (!cursor) return;
    setMoreError(null);
    try {
      const page = await api.activity(workspace.id, { ...filter.query, limit: 50, cursor });
      setOlder({ key: `${workspace.id}:${filterKey}`, items: [...(olderForFilter?.items ?? []), ...page.items], cursor: page.next_cursor });
    } catch (e) {
      setMoreError(e as ApiError);
    }
  }

  return (
    <>
      <PageHeader title="Activity" subtitle="A complete audit trail of what your agents and teammates did" />
      <div className="mb-4 flex flex-wrap gap-1.5" role="tablist" aria-label="Filter activity">
        {FILTERS.map((f) => (
          <button key={f.key} role="tab" aria-selected={f.key === filterKey} type="button" onClick={() => setFilterKey(f.key)} className={cx("rounded-full border px-3 py-1 text-xs transition-colors", f.key === filterKey ? "border-accent/50 bg-accent/10 text-accent" : "border-line2 text-muted hover:text-ink")}>
            {f.label}
          </button>
        ))}
      </div>
      <Panel flush>
        {first.loading ? (
          <div className="p-4"><LoadingRows rows={6} label="Loading activity" /></div>
        ) : first.error && !first.data ? (
          <div className="p-4"><ErrorState error={first.error} onRetry={first.refetch} /></div>
        ) : items.length === 0 ? (
          <EmptyState title="No activity matches" hint="Try a different filter, or come back once your agents are running." />
        ) : (
          <ol className="divide-y divide-line" aria-label="Activity timeline">
            {items.map((a) => (
              <li key={a.id} className="flex items-start gap-3 px-4 py-3">
                <span className={cx("mt-1.5 h-2 w-2 shrink-0 rounded-full", a.action.includes("failed") || a.action.includes("rejected") ? "bg-bad" : a.actor_type === "agent" ? "bg-info" : "bg-faint")} aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-ink">{describeActivity(a)}</p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-faint">
                    <span>{a.actor_type === "agent" ? nameOf(a.actor_id) : a.actor_type === "user" ? "a teammate" : "system"}</span>
                    {a.resource_type && <Tag>{a.resource_type}</Tag>}
                  </p>
                </div>
                <Mono title={new Date(a.created_at).toLocaleString()}>{relativeTime(a.created_at, now)}</Mono>
              </li>
            ))}
          </ol>
        )}
        {cursor && (
          <div className="border-t border-line p-3 text-center">
            <Button size="sm" onClick={() => void loadMore()}>Load more</Button>
            {moreError && <p role="alert" className="mt-2 text-xs text-bad">{moreError.message}</p>}
          </div>
        )}
      </Panel>
    </>
  );
}
