import { useState } from "react";
import type { Reaction } from "./chatTypes";
import EmojiPicker from "./emoji";
import { SmallButton } from "./parts";

/** The one-tap row, like Teams / WhatsApp. "+" opens the full emoji picker. */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"] as const;

/** Mirrors the server rule so the panel can refuse early: 1-16 chars, no ASCII letters/digits/whitespace/control. */
export function validReaction(emoji: string): boolean {
  return emoji.length >= 1 && emoji.length <= 16 && !/[A-Za-z0-9\s\u0000-\u001f\u007f]/.test(emoji);
}

/** Applies one toggle to a reaction list (the optimistic update). Pure; keeps first-use order. */
export function applyReaction(list: readonly Reaction[], emoji: string, on: boolean, myName: string): Reaction[] {
  const out = list.map((r) => ({ ...r, by: [...r.by] }));
  const row = out.find((r) => r.emoji === emoji);
  if (on) {
    if (!row) return [...out, { emoji, count: 1, reacted_by_me: true, by: [myName] }];
    if (row.reacted_by_me) return out;
    row.count += 1;
    row.reacted_by_me = true;
    if (row.by.length < 10) row.by.push(myName);
    return out;
  }
  if (!row || !row.reacted_by_me) return out;
  row.count -= 1;
  row.reacted_by_me = false;
  row.by = row.by.filter((n) => n !== myName);
  return row.count <= 0 ? out.filter((r) => r !== row) : out;
}

function tooltip(r: Reaction): string {
  const names = r.by.join(", ");
  const more = r.count > r.by.length ? ` and ${r.count - r.by.length} more` : "";
  return `${r.emoji} ${names}${more}`;
}

/** Chips under a bubble: emoji + count, mine highlighted. Clickable to toggle only when `onToggle` is given. */
export function ReactionChips({ reactions, mine, onToggle }: { reactions: readonly Reaction[]; mine: boolean; onToggle?: (emoji: string, on: boolean) => void }) {
  if (reactions.length === 0) return null;
  return (
    <div data-reactions="true" role="group" aria-label="Reactions" className={`flex min-w-0 max-w-full flex-wrap gap-1 pt-0.5 ${mine ? "justify-end" : "justify-start"}`}>
      {reactions.map((r) => {
        const cls = `inline-flex h-5 min-w-0 max-w-full items-center gap-0.5 rounded-full border px-1.5 text-[11px] leading-none tabular-nums ${
          r.reacted_by_me ? "border-accent/60 bg-accent/20 text-ink" : "border-line2 bg-surface2 text-muted"
        }`;
        const label = `${r.emoji} ${r.count}${r.reacted_by_me ? ", you reacted" : ""}`;
        return onToggle ? (
          <button
            key={r.emoji}
            type="button"
            data-reacted={r.reacted_by_me ? "true" : "false"}
            aria-pressed={r.reacted_by_me}
            aria-label={label}
            title={tooltip(r)}
            onClick={() => onToggle(r.emoji, !r.reacted_by_me)}
            className={`${cls} cursor-pointer hover:border-accent/50`}
          >
            <span aria-hidden="true">{r.emoji}</span>
            <span aria-hidden="true">{r.count}</span>
          </button>
        ) : (
          <span key={r.emoji} data-reacted={r.reacted_by_me ? "true" : "false"} role="img" aria-label={label} title={tooltip(r)} className={cls}>
            <span aria-hidden="true">{r.emoji}</span>
            <span aria-hidden="true">{r.count}</span>
          </span>
        );
      })}
    </div>
  );
}

/**
 * The picker that opens from a message's "React" button. It renders in the flow of the message (not as a floating
 * layer), so the scrolling message list can never clip it.
 */
export function ReactionBar({ mine, onPick, onClose }: { mine: boolean; onPick: (emoji: string) => void; onClose: () => void }) {
  const [more, setMore] = useState(false);
  return (
    <div data-testid="reaction-bar" className={`flex w-full min-w-0 flex-col gap-1 pt-0.5 ${mine ? "items-end" : "items-start"}`}>
      <div role="group" aria-label="Pick a reaction" className="flex min-w-0 max-w-full flex-wrap items-center gap-0.5 rounded-full border border-line2 bg-surface px-1 py-0.5">
        {QUICK_REACTIONS.map((e) => (
          <button
            key={e}
            type="button"
            aria-label={`React with ${e}`}
            onClick={() => onPick(e)}
            className="h-6 w-6 min-w-0 cursor-pointer rounded-full text-[14px] leading-none hover:bg-surface2"
          >
            {e}
          </button>
        ))}
        <button
          type="button"
          aria-label="More emoji"
          aria-expanded={more}
          onClick={() => setMore((v) => !v)}
          className="h-6 w-6 min-w-0 cursor-pointer rounded-full text-[13px] font-semibold leading-none text-muted hover:bg-surface2 hover:text-ink"
        >
          +
        </button>
        <button type="button" aria-label="Close reactions" onClick={onClose} className="h-6 w-5 min-w-0 cursor-pointer rounded-full text-[12px] leading-none text-faint hover:text-ink">
          ×
        </button>
      </div>
      {more && (
        <div className="w-full min-w-0">
          <EmojiPicker onPick={onPick} />
        </div>
      )}
    </div>
  );
}

/** The hover/focus "React" button in a message's action row. */
export function ReactButton({ label, open, onClick }: { label: string; open: boolean; onClick: () => void }) {
  return (
    <SmallButton
      aria-label={`React to ${label}`}
      aria-expanded={open}
      onClick={onClick}
      className="h-auto min-w-0 border-transparent bg-transparent px-1 py-0 text-[10px] font-normal text-muted hover:bg-surface2 hover:text-ink"
    >
      React
    </SmallButton>
  );
}
