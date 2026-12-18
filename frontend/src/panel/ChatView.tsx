import { useMemo, useState } from "react";
import { channelTitle, relAge, type Channel } from "./chatTypes";
import { Avatar, BotBadge, PresenceDot, StatusDot, UnreadPill, type AgentInfo, type Presence } from "./chatParts";
import { Empty, ErrorBox, Loading, Section, SmallButton } from "./parts";
import type { PanelError } from "./client";
import { NO_VIEWERS, type ViewersByChannel } from "./inchat";

export const FILTER_FROM = 8;

const HashIcon = (
  <span aria-hidden="true" className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md border border-line bg-surface2 text-[12px] font-semibold text-muted">
    #
  </span>
);
const GroupIcon = (
  <span aria-hidden="true" className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md border border-line bg-surface2 text-muted">
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  </span>
);

function snippet(c: Channel): string {
  const m = c.last_message;
  if (!m) return c.kind === "dm" ? "No messages yet" : (c.description ?? "No messages yet");
  return c.kind === "dm" ? m.preview : `${m.sender.name}: ${m.preview}`;
}

function Row({ c, agents, presence, viewers, onOpen }: { c: Channel; agents: Map<string, AgentInfo>; presence: Map<string, Presence>; viewers: ViewersByChannel; onOpen: (id: string) => void }) {
  const unread = c.unread_count > 0;
  const peer = c.kind === "dm" ? c.dm_peer : null;
  // Purple only when the peer has this very conversation open.
  const peerInChat = !!peer && !!viewers.get(c.id)?.has(peer.id);
  const info = peer?.kind === "agent" ? agents.get(peer.id) : undefined;
  const title = channelTitle(c);
  const age = relAge(c.last_message?.created_at ?? c.last_activity_at);
  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={() => onOpen(c.id)}
        aria-label={`${c.kind === "channel" ? "#" : ""}${title}${unread ? `, ${c.unread_count} unread` : ""}`}
        className="panel-row flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl px-2 py-1.5 text-left"
      >
        {c.kind === "channel" ? HashIcon : c.kind === "group" ? GroupIcon : <Avatar kind={peer?.kind ?? "user"} name={title} avatar={peer?.avatar} tool={info?.tool} />}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={`min-w-0 truncate text-[12px] text-ink ${unread ? "font-semibold" : "font-medium"}`} title={title}>
              {c.kind === "channel" ? `#${title}` : title}
            </span>
            {peer?.kind === "agent" && <BotBadge />}
            {peer?.kind === "agent" && !presence.has(peer.id) && !peerInChat && <StatusDot status={info?.status} />}
            {peer && (peerInChat || presence.has(peer.id)) && <PresenceDot presence={presence.get(peer.id)} inChat={peerInChat} />}
          </div>
          <p className={`truncate text-[10.5px] ${unread ? "text-ink/80" : "text-muted"}`}>{snippet(c)}</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          {age && <span className="text-[9.5px] tabular-nums text-faint">{age}</span>}
          <div className="flex items-center gap-1">
            {c.unread_mentions > 0 && (
              <span aria-label={`${c.unread_mentions} mention${c.unread_mentions > 1 ? "s" : ""}`} className="rounded-full border border-warn/40 bg-warn/15 px-1 py-0.5 text-[10px] font-semibold leading-none text-warn">
                @
              </span>
            )}
            <UnreadPill count={c.unread_count} />
          </div>
        </div>
      </button>
    </li>
  );
}

function Group({ title, items, agents, presence, viewers, onOpen }: { title: string; items: Channel[]; agents: Map<string, AgentInfo>; presence: Map<string, Presence>; viewers: ViewersByChannel; onOpen: (id: string) => void }) {
  if (items.length === 0) return null;
  return (
    <Section title={title} aside={items.length}>
      <ul className="min-w-0 space-y-1">
        {items.map((c) => (
          <Row key={c.id} c={c} agents={agents} presence={presence} viewers={viewers} onOpen={onOpen} />
        ))}
      </ul>
    </Section>
  );
}

export default function ChatView({
  channels,
  error,
  loaded,
  agents,
  presence,
  viewers = NO_VIEWERS,
  writable,
  onOpen,
  onNewChannel,
  onNewDm,
  onRetry,
}: {
  channels: Channel[];
  error: PanelError | null;
  loaded: boolean;
  agents: Map<string, AgentInfo>;
  /** Presence by participant id (empty when the server sends none). */
  presence: Map<string, Presence>;
  /** Who else has each conversation open right now (live, ephemeral). */
  viewers?: ViewersByChannel;
  writable: boolean;
  onOpen: (channelId: string) => void;
  onNewChannel: () => void;
  onNewDm: () => void;
  onRetry: () => void;
}) {
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState(false);

  const q = query.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!q) return channels;
    return channels.filter((c) => `${channelTitle(c)} ${c.last_message?.preview ?? ""}`.toLowerCase().includes(q));
  }, [channels, q]);

  const chans = visible.filter((c) => c.kind === "channel");
  const groups = visible.filter((c) => c.kind === "group");
  const dms = visible.filter((c) => c.kind === "dm");

  return (
    <div className="min-w-0 space-y-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <h2 className="min-w-0 flex-1 truncate text-[12px] font-semibold text-ink">Chat</h2>
        {writable && (
          <SmallButton variant="primary" aria-expanded={menu} aria-haspopup="menu" onClick={() => setMenu((v) => !v)}>
            + New
          </SmallButton>
        )}
      </div>
      {writable && menu && (
        <div role="menu" aria-label="New conversation" className="panel-card min-w-0 space-y-1 rounded-xl p-1.5">
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenu(false);
              onNewChannel();
            }}
            className="panel-row block w-full min-w-0 cursor-pointer truncate rounded-lg px-2 py-1.5 text-left text-[11.5px] font-medium text-ink"
          >
            Channel or group
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenu(false);
              onNewDm();
            }}
            className="panel-row block w-full min-w-0 cursor-pointer truncate rounded-lg px-2 py-1.5 text-left text-[11.5px] font-medium text-ink"
          >
            Direct message
          </button>
        </div>
      )}
      {channels.length > FILTER_FROM && (
        <input
          type="search"
          aria-label="Filter conversations"
          placeholder="Filter conversations"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="h-7 w-full min-w-0 rounded-lg border border-line2 bg-canvas/70 px-2 text-[11px] text-ink placeholder:text-faint"
        />
      )}
      {error && !loaded ? (
        <ErrorBox error={error} onRetry={onRetry} />
      ) : !loaded ? (
        <div className="panel-card rounded-xl p-3">
          <Loading label="Loading chat" />
        </div>
      ) : channels.length === 0 ? (
        <div className="panel-card rounded-xl p-3">
          <Empty>No conversations yet.</Empty>
        </div>
      ) : visible.length === 0 ? (
        <Empty>Nothing matches “{query.trim()}”.</Empty>
      ) : (
        <>
          <Group title="Channels" items={chans} agents={agents} presence={presence} viewers={viewers} onOpen={onOpen} />
          <Group title="Team groups" items={groups} agents={agents} presence={presence} viewers={viewers} onOpen={onOpen} />
          <Group title="Direct messages" items={dms} agents={agents} presence={presence} viewers={viewers} onOpen={onOpen} />
        </>
      )}
      {error && loaded && <ErrorBox error={error} onRetry={onRetry} />}
    </div>
  );
}
