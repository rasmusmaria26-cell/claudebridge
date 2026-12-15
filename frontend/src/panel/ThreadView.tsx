import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Agent } from "../types/api";
import { Avatar, BotBadge, StatusDot, agentInfoMap } from "./chatParts";
import {
  GROUP_WINDOW_MS,
  TYPING_TTL_MS,
  channelTitle,
  relAge,
  sameSender,
  whenLabel,
  type Channel,
  type ChannelMessage,
  type Directory,
  type MessagesPage,
  type Reader,
  type Scheduled,
  type Snippet,
} from "./chatTypes";
import { RemindMenu, SnippetCard } from "./collab";
import { panelClient, toPanelError, type PanelError } from "./client";
import Composer, { type ReplyTarget } from "./Composer";
import MessageText from "./MessageText";
import { ErrorBox, Loading, SmallButton } from "./parts";

/** A `channel.typing` event as the panel receives it (ids and a display name only). */
export interface TypingEvent {
  seq: number;
  channelId: string;
  actor: { kind: "user" | "agent"; id: string; name: string };
  state: "typing" | "processing" | "stopped";
}

interface Props {
  channel: Channel;
  me: { id: string; displayName: string } | null;
  writable: boolean;
  agents: Agent[];
  /** Personal reminders: allowed for viewers, not in Preview as Manager. */
  canRemind: boolean;
  /** The latest live typing event (any channel); this view filters by channel. */
  typing: TypingEvent | null;
  /** Starts the draft (Ask in chat). */
  prefill?: string;
  /** Bumped by live channel events: refetch the newest page. */
  chatTick: number;
  onBack: () => void;
  /** The channel was marked read: refresh the list badges. */
  onRead: () => void;
}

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

/** Readers grouped under the newest loaded message each has seen; at most the two newest groups. */
export function receiptGroups(ordered: readonly ChannelMessage[], readers: readonly Reader[]): { messageId: string; readers: Reader[] }[] {
  const groups = new Map<string, Reader[]>();
  for (const r of readers) {
    const seen = Date.parse(r.last_read_at);
    if (!Number.isFinite(seen)) continue;
    let anchor: ChannelMessage | undefined;
    for (let i = ordered.length - 1; i >= 0; i--) {
      if (Date.parse(ordered[i].created_at) <= seen) {
        anchor = ordered[i];
        break;
      }
    }
    if (!anchor) continue;
    groups.set(anchor.id, [...(groups.get(anchor.id) ?? []), r]);
  }
  const idx = new Map(ordered.map((m, i) => [m.id, i]));
  return [...groups.entries()]
    .map(([messageId, rs]) => ({ messageId, readers: rs }))
    .sort((a, b) => (idx.get(b.messageId) ?? 0) - (idx.get(a.messageId) ?? 0))
    .slice(0, 2);
}

function Receipt({ readers }: { readers: Reader[] }) {
  const [open, setOpen] = useState(false);
  const names = readers.map((r) => r.name);
  const compact = readers.length <= 2 ? names.join(", ") : String(readers.length);
  return (
    <div data-receipt="true" className="min-w-0 text-right">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Seen by ${names.join(", ")}`}
        title={`Seen by ${names.join(", ")}`}
        onClick={() => setOpen((v) => !v)}
        className="max-w-full cursor-pointer truncate text-[9.5px] text-faint hover:text-muted"
      >
        Seen by {compact}
      </button>
      {open && readers.length > 2 && (
        <p className="min-w-0 break-words text-[9.5px] text-faint [overflow-wrap:anywhere]">{names.join(", ")}</p>
      )}
    </div>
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

export default function ThreadView({ channel, me, writable, agents, canRemind, typing, prefill, chatTick, onBack, onRead }: Props) {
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

  const receipts = useMemo(() => {
    const map = new Map<string, Reader[]>();
    for (const g of receiptGroups(ordered, readers)) map.set(g.messageId, g.readers);
    return map;
  }, [ordered, readers]);
  const infos = useMemo(() => agentInfoMap(agents, directory), [agents, directory]);
  const peer = channel.kind === "dm" ? channel.dm_peer : null;
  const peerInfo = peer?.kind === "agent" ? infos.get(peer.id) : undefined;
  const title = channelTitle(channel);
  const headerTitle = channel.kind === "channel" ? `#${title}` : title;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="panel-card sticky top-0 z-10 flex min-w-0 items-center gap-2 rounded-xl px-2 py-1.5">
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
        <h2 className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px] font-semibold text-ink">
          <span className="min-w-0 truncate" title={headerTitle}>
            {headerTitle}
          </span>
          {peer?.kind === "agent" && <StatusDot status={peerInfo?.status} />}
        </h2>
        <span className="shrink-0 rounded-full border border-line2 bg-surface2 px-1.5 py-0.5 text-[10px] tabular-nums leading-none text-muted" title="Members">
          {channel.member_count} {channel.member_count === 1 ? "member" : "members"}
        </span>
      </div>

      <div className="relative min-w-0">
        <div
          ref={feed}
          onScroll={onScroll}
          role="log"
          aria-label={`Messages in ${headerTitle}`}
          className="panel-card h-[calc(100vh-13rem)] min-h-[14rem] min-w-0 space-y-0.5 overflow-y-auto overflow-x-hidden rounded-xl p-2"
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
                    className={`group relative min-w-0 rounded-lg px-1.5 py-0.5 ${grouped ? "" : "mt-1.5"} ${mentionsMe && !mine ? "bg-warn/8 ring-1 ring-warn/25" : "hover:bg-surface/60"}`}
                  >
                    {!grouped && (
                      <div className="flex min-w-0 items-center gap-1.5">
                        <Avatar kind={m.sender.kind} name={m.sender.name} tool={bot ? infos.get(m.sender.id)?.tool : null} size={18} />
                        <span className="min-w-0 truncate text-[11.5px] font-semibold text-ink" title={m.sender.name}>
                          {mine ? "You" : m.sender.name}
                        </span>
                        {bot && <BotBadge />}
                        <span className="ml-auto shrink-0 text-[9.5px] tabular-nums text-faint">{relAge(m.created_at)}</span>
                      </div>
                    )}
                    {m.reply_to && (
                      <p className="mt-0.5 min-w-0 truncate border-l-2 border-line2 pl-1.5 text-[10.5px] text-muted">
                        <span className="font-medium">{m.reply_to.sender_name}</span>: {m.reply_to.preview}
                      </p>
                    )}
                    {m.text && (
                      <p className={`min-w-0 text-[11.5px] leading-snug text-ink ${grouped ? "" : "mt-0.5"}`}>
                        <MessageText text={m.text} mentions={m.mentions} meId={meId} />
                      </p>
                    )}
                    {m.snippet && <SnippetCard snippet={m.snippet} />}
                    <div className="flex min-w-0 flex-wrap items-start justify-end gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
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
                    </div>
                    {receipts.get(m.id) && <Receipt readers={receipts.get(m.id) ?? []} />}
                  </div>
                );
              })}
              {pending && (
                <div data-pending="true" className="mt-1.5 min-w-0 rounded-lg px-1.5 py-0.5 opacity-70">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Avatar kind="user" name={me?.displayName ?? "You"} size={18} />
                    <span className="min-w-0 truncate text-[11.5px] font-semibold text-ink">You</span>
                    <span className="ml-auto shrink-0 text-[9.5px] text-faint">sending…</span>
                  </div>
                  <p className="mt-0.5 min-w-0 whitespace-pre-wrap break-words text-[11.5px] leading-snug text-ink [overflow-wrap:anywhere]">{pending.text}</p>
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
        className={`min-w-0 truncate px-1 text-[10.5px] italic text-muted ${typingList.length ? "" : "hidden"}`}
        title={typingList.length ? typingLine(typingList) : undefined}
      >
        {typingList.length ? typingLine(typingList) : ""}
      </p>

      {writable && scheduled.length > 0 && (
        <div className="panel-card min-w-0 rounded-xl px-2 py-1.5">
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
            <ul className="mt-1.5 min-w-0 space-y-1">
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
