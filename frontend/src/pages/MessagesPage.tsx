import { useCallback, useMemo, useState } from "react";
import { Button, EmptyState, ErrorState, Json, KeyValue, LoadingRows, Mono, PageHeader, Panel, StatusPill, Tag, cx } from "../components/ui";
import { useWorkspace } from "../context/WorkspaceContext";
import { relativeTime, useNow } from "../hooks/useNow";
import { useResource } from "../hooks/useResource";
import { useAgents } from "../hooks/useWorkspaceData";
import { api, ApiError } from "../services/api";
import type { Message } from "../types/api";

const pairKey = (m: Message) => [m.sender_agent_id, m.receiver_agent_id ?? "broadcast"].sort().join("|");

function preview(m: Message): string {
  if (m.subject) return m.subject;
  const t = m.content?.text;
  return typeof t === "string" ? t : m.message_type;
}

export default function MessagesPage() {
  const { workspace } = useWorkspace();
  const { nameOf } = useAgents();
  const now = useNow();
  const first = useResource(useCallback(() => api.messages(workspace.id, { limit: 100 }), [workspace.id]), [workspace.id], ["message."]);
  const [older, setOlder] = useState<Message[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [moreError, setMoreError] = useState<ApiError | null>(null);
  const [selectedPair, setSelectedPair] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const all = useMemo(() => {
    const seen = new Map<string, Message>();
    for (const m of [...(first.data?.items ?? []), ...older]) seen.set(m.id, m);
    return [...seen.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }, [first.data, older]);

  const conversations = useMemo(() => {
    const map = new Map<string, Message[]>();
    for (const m of all) map.set(pairKey(m), [...(map.get(pairKey(m)) ?? []), m]);
    return [...map.entries()].map(([key, msgs]) => ({ key, msgs, last: msgs[0] }));
  }, [all]);

  const activeKey = selectedPair ?? conversations[0]?.key ?? null;
  const thread = useMemo(() => (conversations.find((c) => c.key === activeKey)?.msgs ?? []).slice().reverse(), [conversations, activeKey]);
  const selected = all.find((m) => m.id === selectedId) ?? null;
  const nextCursor = cursor === undefined ? (first.data?.next_cursor ?? null) : cursor;

  async function loadOlder() {
    if (!nextCursor) return;
    setMoreError(null);
    try {
      const page = await api.messages(workspace.id, { limit: 100, cursor: nextCursor });
      setOlder((o) => [...o, ...page.items]);
      setCursor(page.next_cursor);
    } catch (e) {
      setMoreError(e as ApiError);
    }
  }

  return (
    <>
      <PageHeader title="Messages" subtitle="Every message between your agents, with delivery state" />
      {first.loading ? (
        <LoadingRows rows={5} label="Loading messages" />
      ) : first.error && !first.data ? (
        <ErrorState error={first.error} onRetry={first.refetch} />
      ) : conversations.length === 0 ? (
        <Panel><EmptyState title="No messages yet" hint="When one agent messages another, the conversation shows up here." /></Panel>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[280px_1fr]">
          <Panel title="Conversations" flush className="self-start">
            <ul className="max-h-[70vh] divide-y divide-line overflow-y-auto" aria-label="Conversations">
              {conversations.map(({ key, msgs, last }) => (
                <li key={key}>
                  <button type="button" onClick={() => { setSelectedPair(key); setSelectedId(null); }} aria-current={key === activeKey} className={cx("block w-full px-4 py-3 text-left transition-colors hover:bg-surface2/60", key === activeKey && "bg-surface2")}>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-sm font-medium text-ink">{nameOf(last.sender_agent_id)} ↔ {nameOf(last.receiver_agent_id)}</span>
                      <Mono>{relativeTime(last.created_at, now)}</Mono>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted">{preview(last)}</p>
                    <p className="mt-1 text-[11px] text-faint">{msgs.length} message{msgs.length === 1 ? "" : "s"}</p>
                  </button>
                </li>
              ))}
            </ul>
            {nextCursor && (
              <div className="border-t border-line p-3">
                <Button size="sm" className="w-full" onClick={() => void loadOlder()}>Load older messages</Button>
                {moreError && <p role="alert" className="mt-2 text-xs text-bad">{moreError.message}</p>}
              </div>
            )}
          </Panel>

          <div className="space-y-4">
            <Panel title="Thread" flush>
              <ul className="divide-y divide-line" aria-label="Message history">
                {thread.map((m) => (
                  <li key={m.id}>
                    <button type="button" onClick={() => setSelectedId(m.id)} aria-pressed={m.id === selectedId} className={cx("block w-full px-4 py-3 text-left transition-colors hover:bg-surface2/60", m.id === selectedId && "bg-surface2")}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-ink">{nameOf(m.sender_agent_id)}</span>
                        <span className="text-faint">→</span>
                        <span className="text-sm text-ink">{nameOf(m.receiver_agent_id)}</span>
                        <Tag>{m.message_type}</Tag>
                        <StatusPill status={m.delivery_status} />
                        <Mono className="ml-auto">{new Date(m.created_at).toLocaleString()}</Mono>
                      </div>
                      <p className="mt-1.5 text-sm text-muted">{preview(m)}</p>
                    </button>
                  </li>
                ))}
              </ul>
            </Panel>
            {selected && (
              <Panel title="Message details">
                <KeyValue items={[
                  ["From", nameOf(selected.sender_agent_id)],
                  ["To", nameOf(selected.receiver_agent_id)],
                  ["Type", selected.message_type],
                  ["Priority", selected.priority],
                  ["Delivery", <StatusPill key="s" status={selected.delivery_status} />],
                  ["Sent", new Date(selected.created_at).toLocaleString()],
                  ["Delivered", selected.delivered_at ? new Date(selected.delivered_at).toLocaleString() : "—"],
                  ["Read", selected.read_at ? new Date(selected.read_at).toLocaleString() : "—"],
                  ["Correlation", selected.correlation_id ?? "—"],
                ]} />
                <div className="mt-4"><Json value={selected.content} /></div>
              </Panel>
            )}
          </div>
        </div>
      )}
    </>
  );
}
