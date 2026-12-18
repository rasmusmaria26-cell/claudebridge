import { useEffect, useRef, useState } from "react";
import type { Channel } from "./chatTypes";
import { Avatar } from "./chatParts";

export const TOAST_MS = 5000;

export interface IncomingToastData {
  /** Changes for every new message, so the auto-dismiss timer restarts. */
  key: string;
  channelId: string;
  kind: Channel["kind"];
  sender: { kind: "user" | "agent"; name: string; avatar?: string | null };
  where: string;
  mention: boolean;
  preview: string;
}

/**
 * Watches the live channel list and returns the latest newly arrived message from someone else in a conversation
 * that is not currently open. The first list of a workspace only seeds the state, so nothing pops on load.
 */
export function useIncomingToast(
  channels: Channel[] | null,
  workspaceId: string | null,
  meId: string | null,
  openChannelId: string | null,
): { toast: IncomingToastData | null; dismiss: () => void } {
  const seen = useRef<{ ws: string | null; last: Map<string, string>; mentions: Map<string, number> } | null>(null);
  const [toast, setToast] = useState<IncomingToastData | null>(null);

  useEffect(() => {
    if (!channels || !workspaceId) return;
    const state = seen.current;
    const nextLast = new Map<string, string>();
    const nextMentions = new Map<string, number>();
    for (const c of channels) {
      if (c.last_message) nextLast.set(c.id, c.last_message.id);
      nextMentions.set(c.id, c.unread_mentions);
    }
    if (!state || state.ws !== workspaceId) {
      seen.current = { ws: workspaceId, last: nextLast, mentions: nextMentions };
      setToast(null);
      return;
    }
    let pick: Channel | null = null;
    for (const c of channels) {
      const lm = c.last_message;
      if (!lm || state.last.get(c.id) === lm.id) continue;
      if (lm.sender.kind === "user" && lm.sender.id === meId) continue; // my own message
      if (c.id === openChannelId) continue; // I am looking at it
      if (c.unread_count <= 0) continue; // already read elsewhere
      if (!pick || Date.parse(lm.created_at) > Date.parse(pick.last_message!.created_at)) pick = c;
    }
    const prev = state;
    seen.current = { ws: workspaceId, last: nextLast, mentions: nextMentions };
    if (!pick) return;
    const lm = pick.last_message!;
    setToast({
      key: lm.id,
      channelId: pick.id,
      kind: pick.kind,
      sender: { kind: lm.sender.kind, name: lm.sender.name, avatar: lm.sender.avatar },
      where: pick.kind === "dm" ? "" : pick.kind === "channel" ? `#${pick.name ?? "channel"}` : (pick.name ?? "group"),
      mention: pick.kind !== "dm" && pick.unread_mentions > (prev.mentions.get(pick.id) ?? 0),
      preview: lm.preview,
    });
  }, [channels, workspaceId, meId, openChannelId]);

  // Auto-dismiss; a newer popup replaces this one and restarts the timer.
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), TOAST_MS);
    return () => clearTimeout(t);
  }, [toast]);

  // Opening that conversation clears it.
  useEffect(() => {
    if (toast && toast.channelId === openChannelId) setToast(null);
  }, [openChannelId, toast]);

  return { toast, dismiss: () => setToast(null) };
}

export function IncomingToast({ toast, onOpen, onDismiss }: { toast: IncomingToastData; onOpen: () => void; onDismiss: () => void }) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="incoming-toast"
      className="fixed inset-x-2 top-2 z-50 min-w-0 max-w-full overflow-hidden rounded-xl border border-accent/40 bg-surface shadow-lg"
    >
      <button
        type="button"
        aria-label={`Open message from ${toast.sender.name}`}
        onClick={onOpen}
        className="flex w-full min-w-0 cursor-pointer items-start gap-2 p-2 pr-7 text-left hover:bg-surface2"
      >
        <Avatar kind={toast.sender.kind} name={toast.sender.name} avatar={toast.sender.avatar} size={24} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="min-w-0 truncate text-[11.5px] font-semibold text-ink">{toast.sender.name}</span>
            {toast.where && <span className="min-w-0 truncate text-[10px] text-muted">{toast.where}</span>}
            {toast.mention && <span className="shrink-0 text-[10px] font-semibold text-warn">@ you</span>}
            <span className="ml-auto shrink-0 text-[9.5px] text-faint">now</span>
          </span>
          <span data-testid="incoming-toast-text" className="line-clamp-2 min-w-0 break-words text-[11px] leading-snug text-muted">
            {toast.preview}
          </span>
        </span>
      </button>
      <button
        type="button"
        aria-label="Dismiss notification"
        onClick={(e) => {
          e.stopPropagation();
          onDismiss();
        }}
        className="absolute right-1 top-1 inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[12px] leading-none text-faint hover:bg-surface2 hover:text-ink"
      >
        ×
      </button>
    </div>
  );
}
