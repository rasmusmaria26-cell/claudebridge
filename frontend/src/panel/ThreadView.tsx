import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Agent } from "../types/api";
import { Avatar, BotBadge, PresenceDot, StatusDot, agentInfoMap, presenceMap } from "./chatParts";
import {
  GROUP_WINDOW_MS,
  TYPING_TTL_MS,
  channelTitle,
  presenceLabel,
  relAge,
  sameSender,
  whenLabel,
  type Channel,
  type ChannelMessage,
  type Directory,
  type MessagesPage,
  type Reaction,
  type Reader,
  type Scheduled,
  type Snippet,
} from "./chatTypes";
import { RemindMenu, SnippetCard } from "./collab";
import { panelClient, toPanelError, type PanelError } from "./client";
import Composer, { type ReplyTarget } from "./Composer";
import MessageText from "./MessageText";
import { MoreEmoji, PinsList, QuickReactBar, EditBox } from "./messageActions";
import { ReactionChips, applyReaction, validReaction } from "./reactions";
import { ErrorBox, Loading, SmallButton } from "./parts";
import { Dot } from "../components/ui";
import { VIEWING_HEARTBEAT_MS } from "./inchat";

/** A `channel.typing` event as the panel receives it (ids and a display name only). */
export interface TypingEvent {
  seq: number;
  channelId: string;
  actor: { kind: "user" | "agent"; id: string; name: string };
  state: "typing" | "processing" | "stopped";
}

interface Props {
  channel: Channel;
  me: { id: string; displayName: string; avatar?: string | null } | null;
  writable: boolean;
  agents: Agent[];
  /** Personal reminders: allowed for viewers, not in Preview as Manager. */
  canRemind: boolean;
  /** The latest live typing event (any channel); this view filters by channel. */
  typing: TypingEvent | null;
  /** Ids of the other participants who have this conversation open right now (live, ephemeral). */
  viewers?: ReadonlySet<string>;
  /** Starts the draft (Ask in chat). */
  prefill?: string;
  /** Bumped by live channel events: refetch the newest page. */
  chatTick: number;
  onBack: () => void;
  /** The channel was marked read: refresh the list badges. */
  onRead: () => void;
  /** Realtime connection state; the thread hides the panel header, so it shows a warning when this drops. */
  connected?: boolean;
}

/** How often an open conversation refreshes who is online (the worker caches the directory for about a minute). */
export const PRESENCE_REFRESH_MS = 60_000;

interface Pending {
  key: string;
  text: string;
}

const byTime = (a: ChannelMessage, b: ChannelMessage) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id);

function uniq(list: ChannelMessage[]): ChannelMessage[] {
  const seen = new Set<string>();
  const out: ChannelMessage[] = [];
  for (const m of list) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

/** Who has seen a message: every other participant whose read cursor is at or after it. */
export function seenBy(message: ChannelMessage, readers: readonly Reader[]): Reader[] {
  const sent = Date.parse(message.created_at);
  if (!Number.isFinite(sent)) return [];
  return readers.filter((r) => {
    const at = Date.parse(r.last_read_at);
    return Number.isFinite(at) && at >= sent;
  });
}

/**
 * Delivery state of one of my messages, Teams style: a tick once it has reached the conversation, and an
 * eye (which blinks when it first turns up) once someone has seen it. The names are only in the tooltip.
 */
export function MessageStatus({ readers }: { readers: Reader[] }) {
  const seen = readers.length > 0;
  const was = useRef(seen); // already seen when first shown: no blink
  const [blink, setBlink] = useState(false);
  useEffect(() => {
    if (seen && !was.current) {
      setBlink(true);
      const t = setTimeout(() => setBlink(false), 1600);
      was.current = true;
      return () => clearTimeout(t);
    }
    was.current = seen;
  }, [seen]);
  const label = seen ? `Seen by ${readers.map((r) => r.name).join(", ")}` : "Sent";
  return (
    <span
      data-status={seen ? "seen" : "sent"}
      data-blink={blink ? "true" : undefined}
      role="img"
      aria-label={label}
      title={label}
      className={`inline-flex h-3 w-3 shrink-0 items-center justify-center ${seen ? "text-accent" : "text-muted"}`}
    >
      {seen ? (
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={blink ? "cb-eye-blink" : undefined}>
          <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
          <circle cx="12" cy="12" r="3" fill="currentColor" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5 13l4 4L19 7" />
        </svg>
      )}
    </span>
  );
}

function typingLine(list: { name: string; state: string }[]): string {
  const verb = list.every((t) => t.state === "processing") ? "processing" : "typing";
  if (list.length === 1) return `${list[0].name} is ${verb}…`;
  if (list.length === 2) return `${list[0].name} and ${list[1].name} are ${verb}…`;
  return `${list[0].name} and ${list.length - 1} others are ${verb}…`;
}

function snippetPreview(s: Snippet): string {
  return `\u{1F4CE} ${s.file_path}`;
}

export default function ThreadView({ channel, me, writable, agents, canRemind, typing, viewers, prefill, chatTick, onBack, onRead, connected = true }: Props) {
  const channelId = channel.id;
  const [latest, setLatest] = useState<ChannelMessage[]>([]); // newest first, as the API returns it
  const [older, setOlder] = useState<ChannelMessage[]>([]); // newest first, pages appended
  const [cursor, setCursor] = useState<string | null>(null);
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<PanelError | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);
  const [visTick, setVisTick] = useState(0);
  const [readers, setReaders] = useState<Reader[]>([]);
  const [typers, setTypers] = useState<Record<string, { name: string; state: string; until: number }>>({});
  const [scheduled, setScheduled] = useState<Scheduled[]>([]);
  const [schedOpen, setSchedOpen] = useState(false);
  const [schedError, setSchedError] = useState<string | null>(null);
  const [reactOpen, setReactOpen] = useState<string | null>(null);
  const [reactError, setReactError] = useState<string | null>(null);
  // Optimistic reaction lists by message id; the server's list replaces them once it answers or the thread refetches.
  const [localReactions, setLocalReactions] = useState<Record<string, Reaction[]>>({});
  const reactInflight = useRef(0);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [pins, setPins] = useState<ChannelMessage[]>([]);
  const [pinsOpen, setPinsOpen] = useState(false);

  const feed = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const seq = useRef(0);
  const marked = useRef<string | null>(null);
  const olderLoaded = useRef(false);

  const meId = me?.id ?? null;

  // A different conversation: start clean.
  useEffect(() => {
    seq.current++;
    setLatest([]);
    setOlder([]);
    setCursor(null);
    setDirectory(null);
    setLoaded(false);
    setError(null);
    setPending(null);
    setReplyTo(null);
    setReaders([]);
    setTypers({});
    setScheduled([]);
    setSchedOpen(false);
    setReactOpen(null);
    setReactError(null);
    setLocalReactions({});
    setEditing(null);
    setConfirmDel(null);
    setPins([]);
    setPinsOpen(false);
    setAtBottom(true);
    stick.current = true;
    marked.current = null;
    olderLoaded.current = false;
  }, [channelId]);

  const loadLatest = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const page = await panelClient.request<MessagesPage>("cb.channelMessages", { channelId });
      if (mine !== seq.current) return;
      setLatest(Array.isArray(page?.items) ? page.items : []);
      if (!olderLoaded.current) setCursor(page?.next_cursor ?? null);
      if (page?.directory) setDirectory(page.directory);
      setReaders(Array.isArray(page?.readers) ? page.readers : []);
      if (reactInflight.current === 0) setLocalReactions({}); // the refetch is authoritative unless a toggle is in flight
      setError(null);
      setLoaded(true);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(toPanelError(e));
    }
  }, [channelId]);

  useEffect(() => {
    void loadLatest();
  }, [loadLatest, chatTick]);

  async function loadOlder() {
    if (!cursor || loadingOlder) return;
    setLoadingOlder(true);
    const keepTop = feed.current ? feed.current.scrollHeight - feed.current.scrollTop : 0;
    try {
      const page = await panelClient.request<MessagesPage>("cb.channelMessages", { channelId, cursor });
      olderLoaded.current = true;
      setOlder((prev) => [...prev, ...(page?.items ?? [])]);
      setCursor(page?.next_cursor ?? null);
      stick.current = false;
      requestAnimationFrame(() => {
        if (feed.current) feed.current.scrollTop = feed.current.scrollHeight - keepTop;
      });
    } catch (e) {
      setError(toPanelError(e));
    } finally {
      setLoadingOlder(false);
    }
  }

  // Who is typing: ignore ourselves, expire each entry after the TTL, and clear on "stopped".
  useEffect(() => {
    if (!typing || typing.channelId !== channelId || typing.actor.id === meId) return;
    const key = `${typing.actor.kind}:${typing.actor.id}`;
    setTypers((prev) => {
      const { [key]: _drop, ...rest } = prev;
      return typing.state === "stopped" ? rest : { ...rest, [key]: { name: typing.actor.name, state: typing.state, until: Date.now() + TYPING_TTL_MS } };
    });
  }, [typing, channelId, meId]);
  useEffect(() => {
    const untils = Object.values(typers).map((t) => t.until);
    if (untils.length === 0) return;
    const wait = Math.max(50, Math.min(...untils) - Date.now());
    const timer = setTimeout(() => {
      const now = Date.now();
      setTypers((prev) => Object.fromEntries(Object.entries(prev).filter(([, t]) => t.until > now)));
    }, wait);
    return () => clearTimeout(timer);
  }, [typers]);
  const typingList = Object.values(typers);

  const loadScheduled = useCallback(async () => {
    if (!writable) return;
    try {
      const rows = await panelClient.request<Scheduled[]>("cb.scheduledMessages", { channelId });
      setScheduled(Array.isArray(rows) ? rows : []);
    } catch {
      // The pill is optional; a failure just leaves it hidden.
    }
  }, [channelId, writable]);
  useEffect(() => {
    void loadScheduled();
  }, [loadScheduled, chatTick]);

  // "In chat": tell the others we have this conversation open (on open, every 20 s while visible), and say "left" on
  // back / unmount / hidden. Read-level, so viewers and Preview as Manager send it too. Best effort.
  useEffect(() => {
    const send = (state: "viewing" | "left") => {
      panelClient.request("cb.setViewing", { channelId, state }).catch(() => {});
    };
    if (document.visibilityState !== "hidden") send("viewing");
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") send("viewing");
    }, VIEWING_HEARTBEAT_MS);
    const onVis = () => send(document.visibilityState === "hidden" ? "left" : "viewing");
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
      send("left");
    };
  }, [channelId]);

  // Presence: one timer while the thread is open, skipped while the panel is hidden.
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      panelClient.request<Directory>("cb.directory").then(
        (d) => {
          if (d && Array.isArray(d.users)) setDirectory(d);
        },
        () => {}, // stale presence is better than an error banner
      );
    }, PRESENCE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [channelId]);

  const loadPins = useCallback(async () => {
    try {
      const rows = await panelClient.request<ChannelMessage[]>("cb.pinnedMessages", { channelId });
      setPins(Array.isArray(rows) ? rows : []);
    } catch {
      // The pins bar is optional; a failure just leaves it hidden.
    }
  }, [channelId]);
  useEffect(() => {
    void loadPins();
  }, [loadPins, chatTick]);

  async function cancelScheduled(id: string) {
    setSchedError(null);
    try {
      await panelClient.request("cb.cancelScheduledMessage", { id });
      setScheduled((prev) => prev.filter((x) => x.id !== id));
    } catch (e) {
      setSchedError(toPanelError(e).message);
    }
  }

  // Oldest first for display.
  const ordered = useMemo(() => uniq([...older, ...latest]).sort(byTime), [older, latest]);
  const newestId = latest[0]?.id ?? null;

  // Mark read once per change of the newest message, only while the panel is visible.
  useEffect(() => {
    const onVis = () => setVisTick((n) => n + 1);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  useEffect(() => {
    if (!newestId || marked.current === newestId) return;
    if (document.visibilityState === "hidden") return;
    marked.current = newestId;
    panelClient.request("cb.markChannelRead", { channelId }).then(
      () => onRead(),
      () => {
        if (marked.current === newestId) marked.current = null; // may try again on the next change
      },
    );
  }, [newestId, channelId, visTick, onRead]);

  // Stay at the bottom while the reader is there; otherwise offer a jump.
  const lastKey = ordered.length ? ordered[ordered.length - 1].id : "";
  useEffect(() => {
    const el = feed.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
  }, [lastKey, pending, loaded]);

  function onScroll() {
    const el = feed.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    stick.current = near;
    setAtBottom(near);
  }

  function jump() {
    const el = feed.current;
    if (!el) return;
    stick.current = true;
    el.scrollTop = el.scrollHeight;
    setAtBottom(true);
  }

  const send = useCallback(
    async (text: string, inReplyToId: string | undefined, idempotencyKey: string, snippet?: Snippet) => {
      setPending({ key: idempotencyKey, text: text || (snippet ? snippetPreview(snippet) : "") });
      stick.current = true;
      try {
        const msg = await panelClient.request<ChannelMessage>("cb.sendChannelMessage", {
          channelId,
          text,
          ...(inReplyToId ? { inReplyToId } : {}),
          ...(snippet ? { snippet } : {}),
          idempotencyKey,
        });
        if (msg?.id) setLatest((prev) => (prev.some((m) => m.id === msg.id) ? prev : [msg, ...prev]));
        setPending(null);
        void loadLatest();
      } catch (e) {
        setPending(null);
        throw toPanelError(e);
      }
    },
    [channelId, loadLatest],
  );

  const schedule = useCallback(
    async (text: string, snippet: Snippet | undefined, inReplyToId: string | undefined, sendAt: string) => {
      try {
        await panelClient.request("cb.scheduleMessage", {
          channelId,
          text,
          ...(snippet ? { snippet } : {}),
          ...(inReplyToId ? { inReplyToId } : {}),
          sendAt,
        });
      } catch (e) {
        throw toPanelError(e);
      }
      setSchedOpen(true);
      void loadScheduled();
    },
    [channelId, loadScheduled],
  );

  const sendTyping = useCallback(
    (state: "typing" | "stopped") => {
      panelClient.request("cb.setTyping", { channelId, state }).catch(() => {}); // best effort
    },
    [channelId],
  );

  async function copy(m: ChannelMessage) {
    try {
      await navigator.clipboard?.writeText(m.text);
      setCopied(m.id);
      setTimeout(() => setCopied((c) => (c === m.id ? null : c)), 1200);
    } catch {
      // Clipboard can be blocked in the frame; nothing to do.
    }
  }

  /** Applies a change to one loaded message (optimistic edits, tombstones, pin marks). */
  function patchMessage(id: string, patch: (m: ChannelMessage) => ChannelMessage) {
    const apply = (list: ChannelMessage[]) => list.map((m) => (m.id === id ? patch(m) : m));
    setLatest(apply);
    setOlder(apply);
  }

  async function saveEdit(m: ChannelMessage, text: string) {
    setEditing(null);
    if (!writable || text === m.text) return;
    setReactError(null);
    const before = m;
    patchMessage(m.id, (x) => ({ ...x, text, edited_at: new Date().toISOString() }));
    try {
      const fresh = await panelClient.request<ChannelMessage>("cb.editMessage", { channelId, messageId: m.id, text });
      if (fresh && typeof fresh === "object" && fresh.id === m.id) patchMessage(m.id, (x) => ({ ...x, ...fresh, reactions: fresh.reactions ?? x.reactions }));
    } catch (e) {
      patchMessage(m.id, () => before); // roll back
      setReactError(toPanelError(e).message);
    }
  }

  async function removeMessage(m: ChannelMessage) {
    setConfirmDel(null);
    if (!writable) return;
    setReactError(null);
    const before = m;
    patchMessage(m.id, (x) => ({ ...x, text: "", snippet: null, mentions: [], reactions: [], pinned: null, deleted: true }));
    try {
      await panelClient.request("cb.deleteMessage", { channelId, messageId: m.id });
      void loadPins();
    } catch (e) {
      patchMessage(m.id, () => before);
      setReactError(toPanelError(e).message);
    }
  }

  async function togglePin(m: ChannelMessage) {
    if (!writable) return;
    const on = !m.pinned;
    setReactError(null);
    const before = m;
    patchMessage(m.id, (x) => ({ ...x, pinned: on ? { at: new Date().toISOString(), by: me?.displayName ?? "You" } : null }));
    try {
      const fresh = await panelClient.request<ChannelMessage>("cb.pinMessage", { channelId, messageId: m.id, on });
      if (fresh && typeof fresh === "object" && fresh.id === m.id) patchMessage(m.id, (x) => ({ ...x, pinned: fresh.pinned ?? null }));
      void loadPins();
    } catch (e) {
      patchMessage(m.id, () => before);
      setReactError(toPanelError(e).message);
    }
  }

  function jumpTo(id: string) {
    const el = feed.current?.querySelector(`[data-message-id="${id}"]`) as HTMLElement | null;
    el?.scrollIntoView?.({ block: "center" });
  }

  const reactionsOf = (m: ChannelMessage): Reaction[] => localReactions[m.id] ?? m.reactions ?? [];

  async function react(m: ChannelMessage, emoji: string) {
    setReactOpen(null);
    if (!writable || !validReaction(emoji)) return;
    const before = reactionsOf(m);
    const on = !before.some((r) => r.emoji === emoji && r.reacted_by_me);
    setReactError(null);
    setLocalReactions((prev) => ({ ...prev, [m.id]: applyReaction(before, emoji, on, me?.displayName ?? "You") }));
    reactInflight.current++;
    try {
      const fresh = await panelClient.request<Reaction[]>("cb.reactToMessage", { channelId, messageId: m.id, emoji, on });
      if (Array.isArray(fresh)) setLocalReactions((prev) => ({ ...prev, [m.id]: fresh }));
    } catch (e) {
      setLocalReactions((prev) => ({ ...prev, [m.id]: before })); // roll back
      setReactError(toPanelError(e).message);
    } finally {
      reactInflight.current--;
    }
  }

  const infos = useMemo(() => agentInfoMap(agents, directory), [agents, directory]);
  const peer = channel.kind === "dm" ? channel.dm_peer : null;
  const peerInfo = peer?.kind === "agent" ? infos.get(peer.id) : undefined;
  const presence = useMemo(() => presenceMap(directory), [directory]);
  const peerPresence = peer ? presence.get(peer.id) : undefined;
  // "N online": people in a group, or everyone in the workspace for a public channel; nothing when the server sends no presence.
  const onlineCount = useMemo(() => {
    if (peer || presence.size === 0) return null;
    if (channel.kind === "group") return channel.members.filter((m) => presence.get(m.id)?.online).length;
    let n = 0;
    for (const p of presence.values()) if (p.online) n++;
    return n;
  }, [peer, presence, channel.kind, channel.members]);
  const othersInChat = viewers ? [...viewers].filter((id) => id !== meId).length : 0;
  const peerInChat = !!peer && !!viewers?.has(peer.id);
  const inChat = peer ? peerInChat : othersInChat > 0;
  const presenceText = peerInChat
    ? "In chat"
    : peer
      ? peerPresence
        ? presenceLabel(peerPresence.online, peerPresence.lastSeen)
        : null
      : othersInChat > 0
        ? `${othersInChat} in chat`
        : onlineCount === null
          ? null
          : `${onlineCount} online`;
  const title = channelTitle(channel);
  const headerTitle = channel.kind === "channel" ? `#${title}` : title;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-1.5">
      <div className="panel-card flex min-w-0 shrink-0 items-center gap-2 rounded-xl px-2 py-1.5">
        <button
          type="button"
          onClick={onBack}
          aria-label={`Back from ${headerTitle}`}
          className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted transition-colors hover:bg-surface2 hover:text-ink"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m15 18-6-6 6-6" />
          </svg>
          Back
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="flex min-w-0 items-center gap-1.5 text-[12px] font-semibold text-ink">
            <span className="min-w-0 truncate" title={headerTitle}>
              {headerTitle}
            </span>
            {peer && (peerPresence || peerInChat) ? <PresenceDot presence={peerPresence} inChat={peerInChat} /> : peer?.kind === "agent" && <StatusDot status={peerInfo?.status} />}
            {!connected && (
              <span role="status" title="Reconnecting…" className="inline-flex shrink-0 items-center gap-1 text-[9.5px] font-normal text-warn">
                <Dot tone="warn" pulse />
                <span className="sr-only">Reconnecting…</span>
              </span>
            )}
          </h2>
          {presenceText && (
            <p data-testid="presence" className={`min-w-0 truncate text-[10px] leading-tight ${inChat ? "cb-inchat-text font-medium" : peerPresence?.online ? "text-ok" : "text-muted"}`} data-inchat={inChat ? "true" : undefined} title={presenceText}>
              {presenceText}
            </p>
          )}
        </div>
        <span className="shrink-0 rounded-full border border-line2 bg-surface2 px-1.5 py-0.5 text-[10px] tabular-nums leading-none text-muted" title="Members">
          {channel.member_count}
          <span className="sr-only"> {channel.member_count === 1 ? "member" : "members"}</span>
        </span>
      </div>

      {pins.length > 0 && (
        <div data-testid="pins" className="panel-card min-w-0 shrink-0 rounded-xl px-2 py-1.5">
          <button
            type="button"
            aria-expanded={pinsOpen}
            onClick={() => setPinsOpen((v) => !v)}
            className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left text-[11px] font-medium text-ink"
          >
            <span className="min-w-0 flex-1 truncate">{`\u{1F4CC} ${pins.length} pinned`}</span>
            <span aria-hidden="true" className="shrink-0 text-faint">
              {pinsOpen ? "▾" : "▸"}
            </span>
          </button>
          {pinsOpen && <PinsList pins={pins} canUnpin={writable} onJump={jumpTo} onUnpin={(m) => void togglePin(m)} />}
        </div>
      )}

      <div className="relative min-h-0 min-w-0 flex-1">
        <div
          ref={feed}
          onScroll={onScroll}
          role="log"
          aria-label={`Messages in ${headerTitle}`}
          className="panel-card h-full min-h-0 min-w-0 overflow-y-auto overflow-x-hidden rounded-xl px-2 pb-2 pt-4"
        >
          {error && !loaded ? (
            <ErrorBox error={error} onRetry={() => void loadLatest()} />
          ) : !loaded ? (
            <Loading label="Loading messages" />
          ) : (
            <>
              {cursor && (
                <div className="flex justify-center pb-1">
                  <SmallButton variant="ghost" disabled={loadingOlder} onClick={() => void loadOlder()}>
                    {loadingOlder ? "Loading…" : "Load older"}
                  </SmallButton>
                </div>
              )}
              {ordered.length === 0 && !pending && <p className="px-1 py-3 text-center text-[11px] text-muted">No messages yet. Say hello.</p>}
              {ordered.map((m, i) => {
                const prev = ordered[i - 1];
                const grouped = !!prev && sameSender(prev.sender, m.sender) && Date.parse(m.created_at) - Date.parse(prev.created_at) <= GROUP_WINDOW_MS;
                const bot = m.sender.kind === "agent";
                const mine = m.sender.kind === "user" && m.sender.id === meId;
                const mentionsMe = m.mentions.some((x) => x.kind === "all" || (x.id !== null && x.id === meId));
                return (
                  <div
                    key={m.id}
                    data-message-id={m.id}
                    data-grouped={grouped ? "true" : "false"}
                    data-mine={mine ? "true" : "false"}
                    className={`group flex min-w-0 flex-col ${mine ? "items-end" : "items-start"} ${grouped ? "mt-1" : "mt-3"}`}
                  >
                    {!grouped && (
                      <div className={`flex min-w-0 max-w-full items-center gap-1.5 px-0.5 pb-0.5 ${mine ? "flex-row-reverse" : ""}`}>
                        <Avatar
                          kind={m.sender.kind}
                          name={m.sender.name}
                          avatar={m.sender.avatar ?? (mine ? me?.avatar : undefined)}
                          tool={bot ? infos.get(m.sender.id)?.tool : null}
                          size={16}
                        />
                        <span className="min-w-0 truncate text-[10.5px] font-semibold text-ink" title={m.sender.name}>
                          {mine ? "You" : m.sender.name}
                        </span>
                        {bot && <BotBadge />}
                        <span className="shrink-0 text-[9.5px] tabular-nums text-faint">{relAge(m.created_at)}</span>
                      </div>
                    )}
                    {m.deleted ? (
                      <div className="flex w-full min-w-0 max-w-full">
                        <p data-deleted="true" data-bubble-wrap="true" className={`min-w-0 max-w-[88%] break-words rounded-2xl border border-line2 px-2.5 py-1.5 text-[11px] italic text-muted ${mine ? "ml-auto" : ""}`}>
                        This message was deleted
                        </p>
                      </div>
                    ) : (
                      <>
                        {m.pinned && (
                          <span data-pinned="true" className="px-0.5 pb-0.5 text-[9.5px] text-muted" title={`Pinned by ${m.pinned.by}`}>
                            {"\u{1F4CC}"} Pinned
                          </span>
                        )}
                        <div data-bubble-wrap="true" className={`relative flex w-full min-w-0 max-w-full flex-col ${mine ? "items-end" : "items-start"}`}>
                          {writable && <QuickReactBar mine={mine} moreOpen={reactOpen === m.id} onPick={(emoji) => void react(m, emoji)} onMore={() => setReactOpen((v) => (v === m.id ? null : m.id))} />}
                          <div
                            className={`min-w-0 break-words rounded-2xl border px-2.5 py-1.5 ${m.snippet || editing === m.id ? "w-full max-w-full" : "max-w-[88%]"} ${
                              mine ? "rounded-br-md border-accent/30 bg-accent/20" : "rounded-bl-md border-line2 bg-surface2"
                            } ${mentionsMe && !mine ? "ring-1 ring-warn/40" : ""}`}
                          >
                            {m.reply_to && (
                              <p className="mb-0.5 min-w-0 truncate border-l-2 border-line2 pl-1.5 text-[10.5px] text-muted">
                                <span className="font-medium">{m.reply_to.sender_name}</span>: {m.reply_to.preview}
                              </p>
                            )}
                            {editing === m.id ? (
                              <EditBox initial={m.text} allowEmpty={!!m.snippet} onSave={(t) => void saveEdit(m, t)} onCancel={() => setEditing(null)} />
                            ) : (
                              m.text && (
                                <p className="min-w-0 text-[11.5px] leading-snug text-ink">
                                  <MessageText text={m.text} mentions={m.mentions} meId={meId} />
                                  {m.edited_at && <span className="text-[9.5px] text-faint"> (edited)</span>}
                                </p>
                              )
                            )}
                            {m.snippet && <SnippetCard snippet={m.snippet} />}
                          </div>
                        </div>
                        <ReactionChips reactions={reactionsOf(m)} mine={mine} onToggle={writable ? (emoji) => void react(m, emoji) : undefined} />
                        <div className={`flex min-w-0 max-w-full flex-wrap items-start gap-x-1.5 gap-y-0.5 px-0.5 pt-0.5 transition-opacity focus-within:opacity-100 group-hover:opacity-100 ${reactOpen === m.id || confirmDel === m.id ? "opacity-100" : "opacity-0"} ${mine ? "justify-end" : "justify-start"}`}>
                          {writable && (
                            <button
                              type="button"
                              aria-label={`Reply to ${m.sender.name}`}
                              onClick={() => setReplyTo({ id: m.id, senderName: m.sender.name, preview: m.text.slice(0, 80) })}
                              className="cursor-pointer rounded px-1 text-[10px] text-muted hover:bg-surface2 hover:text-ink"
                            >
                              Reply
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label={`Copy message from ${m.sender.name}`}
                            onClick={() => void copy(m)}
                            className="cursor-pointer rounded px-1 text-[10px] text-muted hover:bg-surface2 hover:text-ink"
                          >
                            {copied === m.id ? "Copied" : "Copy"}
                          </button>
                          <RemindMenu
                            resourceType="channel_message"
                            resourceId={m.id}
                            channelId={channelId}
                            note={m.text ? m.text.slice(0, 80) : m.snippet ? snippetPreview(m.snippet) : undefined}
                            label={`message from ${m.sender.name}`}
                            allowed={canRemind}
                          />
                          {writable && (
                            <button
                              type="button"
                              aria-label={`${m.pinned ? "Unpin" : "Pin"} message from ${m.sender.name}`}
                              onClick={() => void togglePin(m)}
                              className="cursor-pointer rounded px-1 text-[10px] text-muted hover:bg-surface2 hover:text-ink"
                            >
                              {m.pinned ? "Unpin" : "Pin"}
                            </button>
                          )}
                          {writable && mine && (
                            <>
                              <button
                                type="button"
                                aria-label="Edit your message"
                                onClick={() => {
                                  setConfirmDel(null);
                                  setEditing(m.id);
                                }}
                                className="cursor-pointer rounded px-1 text-[10px] text-muted hover:bg-surface2 hover:text-ink"
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                aria-label="Delete your message"
                                onClick={() => {
                                  setEditing(null);
                                  setConfirmDel(m.id);
                                }}
                                className="cursor-pointer rounded px-1 text-[10px] text-muted hover:bg-surface2 hover:text-bad"
                              >
                                Delete
                              </button>
                            </>
                          )}
                        </div>
                        {confirmDel === m.id && (
                          <div role="alertdialog" aria-label="Confirm delete" className="flex min-w-0 max-w-full flex-wrap items-center gap-1 pt-0.5">
                            <span className="min-w-0 text-[10.5px] text-ink">Delete this message?</span>
                            <SmallButton variant="danger" className="h-6 px-2 text-[10.5px]" onClick={() => void removeMessage(m)}>
                              Delete
                            </SmallButton>
                            <SmallButton variant="ghost" className="h-6 px-2 text-[10.5px]" onClick={() => setConfirmDel(null)}>
                              Cancel
                            </SmallButton>
                          </div>
                        )}
                        {writable && reactOpen === m.id && <MoreEmoji mine={mine} onPick={(emoji) => void react(m, emoji)} onClose={() => setReactOpen(null)} />}
                      </>
                    )}
                    {mine && !m.deleted && (
                      <div className="flex w-full min-w-0 justify-end pr-0.5">
                        <MessageStatus readers={seenBy(m, readers)} />
                      </div>
                    )}
                  </div>
                );
              })}
              {pending && (
                <div data-pending="true" data-mine="true" className="mt-3 flex w-full min-w-0 flex-col items-end opacity-70">
                  <div className="flex min-w-0 flex-row-reverse items-center gap-1.5 px-0.5 pb-0.5">
                    <span className="min-w-0 truncate text-[10.5px] font-semibold text-ink">You</span>
                    <span className="shrink-0 text-[9.5px] text-faint">sending…</span>
                  </div>
                  <p data-bubble-wrap="true" className="min-w-0 max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md border border-accent/30 bg-accent/20 px-2.5 py-1.5 text-[11.5px] leading-snug text-ink">
                    {pending.text}
                  </p>
                </div>
              )}
              {error && <ErrorBox error={error} onRetry={() => void loadLatest()} />}
            </>
          )}
        </div>
        {!atBottom && loaded && (
          <button
            type="button"
            onClick={jump}
            className="absolute bottom-2 left-1/2 -translate-x-1/2 cursor-pointer rounded-full border border-accent/40 bg-surface2 px-2.5 py-1 text-[10.5px] font-medium text-ink shadow-lg hover:bg-accent/25"
          >
            Jump to latest
          </button>
        )}
      </div>

      <p
        role="status"
        aria-live="polite"
        data-testid="typing-indicator"
        className={`min-w-0 shrink-0 truncate px-1 text-[10.5px] italic text-muted ${typingList.length ? "" : "hidden"}`}
        title={typingList.length ? typingLine(typingList) : undefined}
      >
        {typingList.length ? typingLine(typingList) : ""}
      </p>

      {writable && scheduled.length > 0 && (
        <div className="panel-card min-w-0 shrink-0 rounded-xl px-2 py-1.5">
          <button
            type="button"
            aria-expanded={schedOpen}
            onClick={() => setSchedOpen((v) => !v)}
            className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left text-[11px] font-medium text-ink"
          >
            <span className="min-w-0 flex-1 truncate">{scheduled.length} scheduled</span>
            <span aria-hidden="true" className="shrink-0 text-faint">
              {schedOpen ? "▾" : "▸"}
            </span>
          </button>
          {schedOpen && (
            <ul className="mt-1.5 max-h-28 min-w-0 space-y-1 overflow-y-auto">
              {scheduled.map((x) => (
                <li key={x.id} className="min-w-0 rounded-lg border border-line2 bg-surface/60 px-2 py-1">
                  <p className="min-w-0 truncate text-[11px] text-ink" title={x.text}>
                    {x.text || (x.snippet ? snippetPreview(x.snippet) : "")}
                  </p>
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className={`min-w-0 flex-1 truncate text-[10px] ${x.status === "failed" ? "text-bad" : "text-muted"}`}>
                      {x.status === "failed" ? `Failed${x.error ? `: ${x.error}` : ""}` : whenLabel(x.send_at)}
                    </span>
                    <SmallButton variant="ghost" aria-label={`Cancel scheduled message: ${x.text.slice(0, 30)}`} className="h-6 px-1.5 text-[10.5px]" onClick={() => void cancelScheduled(x.id)}>
                      Cancel
                    </SmallButton>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {schedError && (
            <p role="alert" className="mt-1 break-words text-[10.5px] text-bad">
              {schedError}
            </p>
          )}
        </div>
      )}

      {reactError && (
        <p role="alert" className="min-w-0 break-words px-1 text-[10.5px] text-bad">
          {reactError}
        </p>
      )}

      <Composer
        key={channelId}
        writable={writable}
        directory={directory}
        meId={meId}
        replyTo={replyTo}
        prefill={prefill}
        onClearReply={() => setReplyTo(null)}
        onSend={send}
        onTyping={writable ? sendTyping : undefined}
        onSchedule={writable ? schedule : undefined}
      />
    </div>
  );
}
