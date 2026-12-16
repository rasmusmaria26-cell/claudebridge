import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActivityItem, Agent, Page } from "../types/api";
import { relAge } from "./chatTypes";
import { panelClient, toPanelError } from "./client";
import { Empty, ErrorBox, Loading, SmallButton, SubHeader } from "./parts";

const FILTERS: { key: string; label: string; query: { resourceType?: string; actionPrefix?: string } }[] = [
  { key: "all", label: "All", query: {} },
  { key: "tasks", label: "Tasks", query: { resourceType: "task" } },
  { key: "messages", label: "Messages", query: { resourceType: "message" } },
  { key: "agents", label: "Agents", query: { resourceType: "agent" } },
  { key: "workflows", label: "Workflows", query: { resourceType: "workflow" } },
  { key: "approvals", label: "Approvals", query: { resourceType: "approval" } },
  { key: "errors", label: "Errors", query: { actionPrefix: "task.failed" } },
];

function describe(a: ActivityItem): string {
  const base = a.action.replace(/\./g, " · ").replace(/_/g, " ");
  const reason = typeof a.metadata?.reason === "string" && a.metadata.reason ? ` — ${a.metadata.reason}` : "";
  return `${base}${reason}`;
}

/** Workspace audit timeline inside the ORCA sidebar with resource filters and cursor pagination. */
export default function ActivityView({
  agents,
  refreshKey,
  onBack,
}: {
  agents: Agent[];
  refreshKey: number;
  onBack: () => void;
}) {
  const [filterKey, setFilterKey] = useState("all");
  const [items, setItems] = useState<ActivityItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const reqSeq = useRef(0);
  const agentNames = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);
  const filter = FILTERS.find((f) => f.key === filterKey) ?? FILTERS[0];

  const loadFirst = useCallback(async () => {
    const mine = ++reqSeq.current;
    try {
      const page = await panelClient.request<Page<ActivityItem>>("cb.activity", { ...filter.query, limit: 30 });
      if (mine !== reqSeq.current) return;
      setItems(Array.isArray(page?.items) ? page.items : []);
      setCursor(page?.next_cursor ?? null);
      setError(null);
    } catch (e) {
      if (mine !== reqSeq.current) return;
      setError(toPanelError(e));
    }
  }, [filter]);

  useEffect(() => {
    void loadFirst();
  }, [loadFirst, refreshKey]);

  async function loadMore() {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await panelClient.request<Page<ActivityItem>>("cb.activity", { ...filter.query, cursor, limit: 30 });
      const more = Array.isArray(page?.items) ? page.items : [];
      setItems((prev) => {
        const seen = new Set((prev ?? []).map((x) => x.id));
        return [...(prev ?? []), ...more.filter((x) => !seen.has(x.id))];
      });
      setCursor(page?.next_cursor ?? null);
      setError(null);
    } catch (e) {
      setError(toPanelError(e));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="Activity log" onBack={onBack} />

      <div role="tablist" aria-label="Filter activity" className="flex min-w-0 flex-wrap gap-1">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            role="tab"
            aria-selected={f.key === filterKey}
            onClick={() => setFilterKey(f.key)}
            className={`cursor-pointer rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
              f.key === filterKey ? "border-accent/45 bg-accent/18 text-ink" : "border-line2 bg-surface/60 text-muted hover:text-ink"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {error && items === null ? (
        <ErrorBox error={error} onRetry={() => void loadFirst()} />
      ) : items === null ? (
        <Loading label="Loading activity" />
      ) : items.length === 0 ? (
        <div className="panel-card rounded-xl p-3">
          <Empty>No matching activity recorded yet.</Empty>
        </div>
      ) : (
        <div className="panel-card min-w-0 space-y-2 rounded-xl p-2">
          <ol className="min-w-0 divide-y divide-line" aria-label="Activity timeline">
            {items.map((a) => {
              const actor = a.actor_type === "agent" ? (a.actor_id ? (agentNames.get(a.actor_id) ?? "agent") : "agent") : a.actor_type === "user" ? "teammate" : "system";
              const bad = a.action.includes("failed") || a.action.includes("rejected");
              return (
                <li key={a.id} className="flex min-w-0 items-start gap-2 py-2 first:pt-0.5 last:pb-0.5">
                  <span
                    aria-hidden="true"
                    className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${bad ? "bg-bad" : a.actor_type === "agent" ? "bg-info" : "bg-faint"}`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-[11.5px] leading-snug text-ink">{describe(a)}</p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-faint">
                      <span>{actor}</span>
                      {a.resource_type && <span className="rounded border border-line2 px-1 font-mono text-[9.5px] text-muted">{a.resource_type}</span>}
                    </p>
                  </div>
                  <span className="shrink-0 text-[10px] tabular-nums text-faint">{relAge(a.created_at)}</span>
                </li>
              );
            })}
          </ol>
          {error && <ErrorBox error={error} />}
          {cursor && (
            <SmallButton className="w-full" disabled={loadingMore} onClick={() => void loadMore()}>
              {loadingMore ? "Loading…" : "Load more"}
            </SmallButton>
          )}
        </div>
      )}
    </div>
  );
}
