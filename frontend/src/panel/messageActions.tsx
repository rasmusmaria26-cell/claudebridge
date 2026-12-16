import { useState } from "react";
import type { ChannelMessage } from "./chatTypes";
import { MAX_MESSAGE } from "./chatTypes";
import EmojiPicker from "./emoji";
import { QUICK_REACTIONS } from "./reactions";
import { SmallButton } from "./parts";

/**
 * The floating row above a hovered/focused message: the quick emoji are one tap each (no separate "React" button), and
 * "+" opens the full picker (rendered in the message flow by the caller, so the scrolling list never clips it).
 */
export function QuickReactBar({ mine, moreOpen, onPick, onMore }: { mine: boolean; moreOpen: boolean; onPick: (emoji: string) => void; onMore: () => void }) {
  return (
    <div
      data-testid="reaction-bar"
      role="group"
      aria-label="React"
      className={`absolute bottom-full z-10 mb-1 flex max-w-full min-w-0 flex-wrap items-center justify-center gap-1 rounded-2xl border border-line2 bg-surface px-1.5 py-0.5 opacity-0 shadow-md transition-opacity focus-within:opacity-100 group-hover:opacity-100 ${
        moreOpen ? "opacity-100" : ""
      } ${mine ? "right-0" : "left-0"}`}
    >
      {QUICK_REACTIONS.map((e) => (
        <button
          key={e}
          type="button"
          aria-label={`React with ${e}`}
          onClick={() => onPick(e)}
          className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[13px] leading-none hover:bg-surface2"
        >
          {e}
        </button>
      ))}
      <button
        type="button"
        aria-label="More emoji"
        aria-expanded={moreOpen}
        onClick={onMore}
        className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[13px] font-semibold leading-none text-muted hover:bg-surface2 hover:text-ink"
      >
        +
      </button>
    </div>
  );
}

/** The full emoji picker, shown in the flow under the bubble after "+". */
export function MoreEmoji({ mine, onPick, onClose }: { mine: boolean; onPick: (emoji: string) => void; onClose: () => void }) {
  return (
    <div data-testid="more-emoji" className={`flex w-full min-w-0 flex-col gap-1 pt-0.5 ${mine ? "items-end" : "items-start"}`}>
      <div className="w-full min-w-0">
        <EmojiPicker onPick={onPick} />
      </div>
      <button type="button" aria-label="Close emoji" onClick={onClose} className="cursor-pointer rounded px-1 text-[10px] text-faint hover:text-ink">
        Close
      </button>
    </div>
  );
}

/** Inline editor that replaces the bubble text. Enter saves, Shift+Enter is a newline, Esc cancels. */
export function EditBox({ initial, allowEmpty, onSave, onCancel }: { initial: string; allowEmpty: boolean; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(initial);
  const trimmed = text.trim();
  const ok = (trimmed.length > 0 || allowEmpty) && trimmed.length <= MAX_MESSAGE && trimmed !== initial.trim();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <textarea
        aria-label="Edit message"
        autoFocus
        rows={2}
        value={text}
        maxLength={MAX_MESSAGE}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (ok) onSave(trimmed);
          }
        }}
        className="block w-full min-w-0 resize-none rounded-lg border border-line2 bg-surface px-1.5 py-1 text-[11.5px] leading-snug text-ink outline-none focus:border-accent/60"
      />
      <div className="flex min-w-0 flex-wrap justify-end gap-1">
        <SmallButton variant="ghost" className="h-6 px-2 text-[10.5px]" onClick={onCancel}>
          Cancel
        </SmallButton>
        <SmallButton variant="primary" className="h-6 px-2 text-[10.5px]" disabled={!ok} onClick={() => onSave(trimmed)}>
          Save
        </SmallButton>
      </div>
    </div>
  );
}

/** A pin entry in the pinned list. */
export function PinsList({
  pins,
  canUnpin,
  onJump,
  onUnpin,
}: {
  pins: ChannelMessage[];
  canUnpin: boolean;
  onJump: (id: string) => void;
  onUnpin: (m: ChannelMessage) => void;
}) {
  return (
    <ul aria-label="Pinned messages" className="mt-1.5 max-h-28 min-w-0 space-y-1 overflow-y-auto">
      {pins.map((m) => (
        <li key={m.id} className="flex min-w-0 items-center gap-1 rounded-lg border border-line2 bg-surface/60 px-2 py-1">
          <button type="button" aria-label={`Go to pinned message from ${m.sender.name}`} onClick={() => onJump(m.id)} className="min-w-0 flex-1 cursor-pointer text-left">
            <span className="block min-w-0 truncate text-[10px] font-semibold text-ink">{m.sender.name}</span>
            <span className="block min-w-0 truncate text-[10.5px] text-muted" title={m.text}>
              {m.text || (m.snippet ? `\u{1F4CE} ${m.snippet.file_path}` : "")}
            </span>
          </button>
          {canUnpin && (
            <SmallButton variant="ghost" aria-label={`Unpin message from ${m.sender.name}`} className="h-6 shrink-0 px-1.5 text-[10.5px]" onClick={() => onUnpin(m)}>
              Unpin
            </SmallButton>
          )}
        </li>
      ))}
    </ul>
  );
}
