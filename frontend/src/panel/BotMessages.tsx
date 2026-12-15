import { useMemo, useState } from "react";
import { Pill, toneFor } from "../components/ui";
import type { Agent, Message } from "../types/api";
import { Empty, SmallButton } from "./parts";

const INITIAL_VISIBLE = 3;

function messageBody(m: Message): string {
  const c = m.content;
  if (c && typeof c.text === "string" && c.text.trim()) return c.text.trim();
  if (c && typeof c.message === "string" && c.message.trim()) return c.message.trim();
  if (c && Object.keys(c).length > 0) {
    try {
      return JSON.stringify(c);
    } catch {
      return m.message_type;
    }
  }
  return m.message_type;
}

function shortAge(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

const MsgIcon = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </svg>
);

export default function BotMessages({
  messages,
  agents,
  selectedBotId,
  onSelectBot,
}: {
  messages: Message[];
  agents: Agent[];
  selectedBotId: string;
  onSelectBot: (agentId: string) => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const names = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);
  const sortedAgents = useMemo(() => [...agents].sort((a, b) => a.name.localeCompare(b.name)), [agents]);

  const filtered = useMemo(() => {
    if (!selectedBotId) return messages;
    return messages.filter((m) => m.receiver_agent_id === selectedBotId || m.receiver_agent_id === null);
  }, [messages, selectedBotId]);

  const visible = showAll ? filtered : filtered.slice(0, INITIAL_VISIBLE);
  const selectedName = selectedBotId ? names.get(selectedBotId) ?? "bot" : null;

  return (
    <div className="min-w-0 space-y-2">
      {sortedAgents.length > 0 && (
        <div className="flex min-w-0 items-center gap-1.5">
          <label htmlFor="cb-bot-filter" className="shrink-0 text-[10.5px] text-muted">
            To bot
          </label>
          <select
            id="cb-bot-filter"
            aria-label="Filter messages by bot"
            value={selectedBotId}
            onChange={(e) => {
              onSelectBot(e.target.value);
              setShowAll(false);
            }}
            className="h-7 min-w-0 flex-1 rounded-lg border border-line2 bg-canvas/70 px-2 text-[11px] text-ink"
          >
            <option value="">All bots</option>
            {sortedAgents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {visible.length === 0 ? (
        <Empty icon={MsgIcon}>
          {selectedName ? `No messages to ${selectedName} yet.` : "No messages to bots yet."}
        </Empty>
      ) : (
        <>
          <ul className="min-w-0 space-y-1.5">
            {visible.map((m) => {
              const sender = names.get(m.sender_agent_id) ?? "Agent";
              const receiver = m.receiver_agent_id ? (names.get(m.receiver_agent_id) ?? "Bot") : "All bots";
              const body = messageBody(m);
              const isOpen = expanded === m.id;
              const age = shortAge(m.created_at);
              const urgent = m.priority === "high" || m.priority === "urgent";
              return (
                <li key={m.id} className="panel-row min-w-0 rounded-lg p-2">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setExpanded(isOpen ? null : m.id)}
                    className="w-full min-w-0 cursor-pointer text-left"
                  >
                    <div className="flex min-w-0 items-center justify-between gap-1.5">
                      <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-ink" title={`${sender} -> ${receiver}`}>
                        <span className="text-muted">{sender}</span>
                        <span aria-hidden className="mx-1 text-faint">→</span>
                        <span>{receiver}</span>
                      </span>
                      {age && <span className="shrink-0 text-[10px] tabular-nums text-faint">{age}</span>}
                    </div>
                    {m.subject && (
                      <p className="mt-0.5 min-w-0 truncate text-[11.5px] font-medium text-ink" title={m.subject}>
                        {m.subject}
                      </p>
                    )}
                    <p
                      className={`mt-0.5 min-w-0 text-[11px] text-muted ${isOpen ? "whitespace-pre-wrap break-words" : "truncate"}`}
                      title={isOpen ? undefined : body}
                    >
                      {body}
                    </p>
                    <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1">
                      <Pill tone={toneFor(m.delivery_status)}>{m.delivery_status}</Pill>
                      {urgent && <Pill tone={toneFor(m.priority)}>{m.priority}</Pill>}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
          {filtered.length > INITIAL_VISIBLE && (
            <SmallButton variant="ghost" className="w-full" onClick={() => setShowAll((s) => !s)}>
              {showAll ? "Show fewer" : `Show all (${filtered.length})`}
            </SmallButton>
          )}
        </>
      )}
    </div>
  );
}
