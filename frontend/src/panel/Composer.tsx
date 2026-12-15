import { useEffect, useId, useMemo, useRef, useState } from "react";
import { COUNTER_FROM, MAX_MESSAGE, newIdempotencyKey, type Directory } from "./chatTypes";
import { toPanelError } from "./client";
import { SmallButton } from "./parts";

export interface ReplyTarget {
  id: string;
  senderName: string;
  preview: string;
}

interface Option {
  handle: string;
  label: string;
  hint: string;
}

const MENTION_RE = /(^|\s)@([A-Za-z0-9._-]*)$/;
const MAX_OPTIONS = 6;

export default function Composer({
  writable,
  directory,
  meId,
  replyTo,
  onClearReply,
  onSend,
}: {
  writable: boolean;
  directory: Directory | null;
  meId: string | null;
  replyTo: ReplyTarget | null;
  onClearReply: () => void;
  /** Resolves when the message is stored; rejects to keep the draft and show a retry. */
  onSend: (text: string, inReplyToId: string | undefined, idempotencyKey: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [closed, setClosed] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  // One key per compose attempt: a retry of the same text reuses it, so a lost answer cannot double-post.
  const attempt = useRef<{ key: string; text: string } | null>(null);
  const listId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
  }, [text]);

  const before = text.slice(0, caret);
  const match = MENTION_RE.exec(before);
  const query = match ? match[2].toLowerCase() : null;

  const options = useMemo<Option[]>(() => {
    if (query === null) return [];
    const all: Option[] = [{ handle: "channel", label: "@channel", hint: "Notify everyone here" }];
    for (const u of directory?.users ?? []) if (u.id !== meId) all.push({ handle: u.handle, label: u.display_name, hint: "teammate" });
    for (const a of directory?.agents ?? []) all.push({ handle: a.handle, label: a.name, hint: "bot" });
    return all.filter((o) => o.handle.toLowerCase().startsWith(query) || o.label.toLowerCase().includes(query)).slice(0, MAX_OPTIONS);
  }, [directory, meId, query]);

  const pickerOpen = writable && !closed && options.length > 0;

  function insert(o: Option) {
    if (!match) return;
    const start = before.length - (match[2].length + 1);
    const inserted = `@${o.handle} `;
    const next = text.slice(0, start) + inserted + text.slice(caret);
    const pos = start + inserted.length;
    setText(next);
    setCaret(pos);
    setActive(0);
    setClosed(true);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  }

  async function submit() {
    const body = text.trim();
    if (!body || sending || !writable) return;
    if (!attempt.current || attempt.current.text !== body) attempt.current = { key: newIdempotencyKey(), text: body };
    const { key } = attempt.current;
    setSending(true);
    setError(null);
    try {
      await onSend(body, replyTo?.id, key);
      setText("");
      setCaret(0);
      attempt.current = null;
      onClearReply();
    } catch (e) {
      setError(toPanelError(e).message); // the draft stays exactly as typed
    } finally {
      setSending(false);
    }
  }

  if (!writable) {
    return (
      <p role="note" className="panel-card rounded-xl px-2.5 py-2 text-center text-[11px] text-muted">
        Read-only view
      </p>
    );
  }

  return (
    <div className="relative min-w-0 space-y-1">
      {pickerOpen && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Mention someone"
          className="panel-card absolute inset-x-0 bottom-full z-10 mb-1 max-h-40 min-w-0 overflow-y-auto rounded-xl p-1"
        >
          {options.map((o, i) => (
            <li
              key={o.handle}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault(); // keep focus in the textarea
                insert(o);
              }}
              className={`flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-[11.5px] ${i === active ? "bg-accent/20 text-ink" : "text-ink hover:bg-surface2"}`}
            >
              <span className="min-w-0 flex-1 truncate">{o.label}</span>
              <span className="shrink-0 text-[10px] text-faint">@{o.handle}</span>
            </li>
          ))}
        </ul>
      )}
      {replyTo && (
        <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-line2 bg-surface/60 px-2 py-1 text-[10.5px] text-muted">
          <span className="min-w-0 flex-1 truncate">
            Replying to <span className="font-medium text-ink">{replyTo.senderName}</span>: {replyTo.preview}
          </span>
          <button type="button" aria-label="Cancel reply" onClick={onClearReply} className="shrink-0 cursor-pointer rounded px-1 text-faint hover:text-ink">
            ×
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="min-w-0 rounded-lg border border-bad/35 bg-bad/10 p-2">
          <p className="break-words text-[11px] text-bad">{error}</p>
          <SmallButton className="mt-1.5" onClick={() => void submit()} disabled={sending}>
            Retry
          </SmallButton>
        </div>
      )}
      <div className="flex min-w-0 items-end gap-1.5">
        <textarea
          ref={ref}
          value={text}
          rows={1}
          maxLength={MAX_MESSAGE}
          aria-label="Message"
          aria-autocomplete="list"
          aria-controls={pickerOpen ? listId : undefined}
          aria-activedescendant={pickerOpen ? `${listId}-${active}` : undefined}
          placeholder="Write a message"
          disabled={sending}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setActive(0);
            setClosed(false);
          }}
          onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onKeyDown={(e) => {
            if (pickerOpen) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((i) => (i + 1) % options.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((i) => (i - 1 + options.length) % options.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                insert(options[Math.min(active, options.length - 1)]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setClosed(true);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          className="max-h-24 min-h-[30px] min-w-0 flex-1 resize-none rounded-lg border border-line2 bg-canvas/70 px-2 py-1.5 text-[11.5px] leading-snug text-ink placeholder:text-faint disabled:opacity-60"
        />
        <SmallButton variant="primary" aria-label="Send message" disabled={sending || !text.trim()} onClick={() => void submit()} className="h-[30px] shrink-0">
          {sending ? "…" : "Send"}
        </SmallButton>
      </div>
      {text.length >= COUNTER_FROM && (
        <p aria-live="polite" className={`text-right text-[10px] tabular-nums ${text.length >= MAX_MESSAGE ? "text-bad" : "text-muted"}`}>
          {text.length}/{MAX_MESSAGE}
        </p>
      )}
    </div>
  );
}
