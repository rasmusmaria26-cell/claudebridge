import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  COUNTER_FROM,
  MAX_MESSAGE,
  MAX_SNIPPET_CODE,
  MAX_SNIPPET_PATH,
  TYPING_THROTTLE_MS,
  inMinutes,
  languageOf,
  localInputToIso,
  looksLikeCode,
  newIdempotencyKey,
  parseFileRef,
  snippetRef,
  tomorrowNine,
  whenLabel,
  type Directory,
  type Snippet,
} from "./chatTypes";
import { toPanelError } from "./client";
import EmojiPicker from "./emoji";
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

interface SnipDraft {
  path: string;
  start: string;
  end: string;
  code: string;
}
const EMPTY_SNIP: SnipDraft = { path: "", start: "", end: "", code: "" };

/** The draft as the API's snippet, or why it is not valid yet. */
function buildSnippet(d: SnipDraft): { snippet?: Snippet; error?: string } {
  // "src/auth.ts:10-28" typed into the path box counts as path + lines.
  const ref = parseFileRef(d.path);
  if (ref) d = { ...d, path: ref.path, start: d.start || (ref.start ? String(ref.start) : ""), end: d.end || (ref.end ? String(ref.end) : "") };
  const path = d.path.trim();
  if (!path && !d.code.trim()) return {};
  if (!path) return { error: "Add the file path" };
  if (path.length > MAX_SNIPPET_PATH) return { error: `Keep the path under ${MAX_SNIPPET_PATH} characters` };
  if (!d.code.trim()) return { error: "Paste the code" };
  if (d.code.length > MAX_SNIPPET_CODE) return { error: `Keep the code under ${MAX_SNIPPET_CODE} characters` };
  const start = d.start.trim() ? Number(d.start) : undefined;
  const end = d.end.trim() ? Number(d.end) : undefined;
  if (start !== undefined && (!Number.isInteger(start) || start < 1)) return { error: "Start line must be 1 or more" };
  if (end !== undefined && start === undefined) return { error: "Add a start line too" };
  if (end !== undefined && (!Number.isInteger(end) || end < (start ?? 1))) return { error: "End line must not be before the start" };
  const language = languageOf(path);
  return { snippet: { file_path: path, ...(start !== undefined ? { start_line: start } : {}), ...(end !== undefined ? { end_line: end } : {}), ...(language ? { language } : {}), code: d.code } };
}

export default function Composer({
  writable,
  directory,
  meId,
  replyTo,
  prefill,
  onClearReply,
  onSend,
  onTyping,
  onSchedule,
}: {
  writable: boolean;
  directory: Directory | null;
  meId: string | null;
  replyTo: ReplyTarget | null;
  /** Starts the draft with this text (for "Ask in chat"). */
  prefill?: string;
  onClearReply: () => void;
  /** Resolves when the message is stored; rejects to keep the draft and show a retry. */
  onSend: (text: string, inReplyToId: string | undefined, idempotencyKey: string, snippet?: Snippet) => Promise<void>;
  /** Best-effort typing signal; throttled here. Omit to send none. */
  onTyping?: (state: "typing" | "stopped") => void;
  /** Queues the draft for later (ISO UTC). Omit to hide "Later". */
  onSchedule?: (text: string, snippet: Snippet | undefined, inReplyToId: string | undefined, sendAtIso: string) => Promise<void>;
}) {
  const [text, setText] = useState(prefill ?? "");
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [snip, setSnip] = useState<SnipDraft>(EMPTY_SNIP);
  const [schedOpen, setSchedOpen] = useState(false);
  const [customAt, setCustomAt] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const lastTyping = useRef(0);
  const typingOn = useRef(false);
  const typingCb = useRef(onTyping);
  typingCb.current = onTyping;
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [closed, setClosed] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  // One key per compose attempt: a retry of the same text reuses it, so a lost answer cannot double-post.
  const attempt = useRef<{ key: string; text: string } | null>(null);
  const listId = useId();

  function notifyTyping() {
    if (!typingCb.current || !writable) return;
    const now = Date.now();
    if (now - lastTyping.current >= TYPING_THROTTLE_MS) {
      lastTyping.current = now;
      typingOn.current = true;
      typingCb.current("typing");
    }
  }
  function stopTyping() {
    if (!typingOn.current) return;
    typingOn.current = false;
    lastTyping.current = 0;
    typingCb.current?.("stopped");
  }
  useEffect(() => () => stopTyping(), []); // eslint-disable-line react-hooks/exhaustive-deps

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

  // One row to start with; grows with the text up to about three lines, then scrolls.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 66)}px`;
  }, [text]);

  /** Puts an emoji at the cursor (replacing any selection) and keeps typing where it was. */
  function insertEmoji(emoji: string) {
    const el = ref.current;
    const start = el?.selectionStart ?? caret ?? text.length;
    const end = el?.selectionEnd ?? start;
    const next = text.slice(0, start) + emoji + text.slice(end);
    if (next.length > MAX_MESSAGE) return;
    const pos = start + emoji.length;
    setText(next);
    setCaret(pos);
    notifyTyping();
    requestAnimationFrame(() => {
      const t = ref.current;
      if (!t) return;
      t.focus();
      t.setSelectionRange(pos, pos);
    });
  }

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

  const built = buildSnippet(snip);
  const hasSnippet = !!built.snippet;

  function clearDraft() {
    setText("");
    setCaret(0);
    setSnip(EMPTY_SNIP);
    setAttachOpen(false);
    setSchedOpen(false);
    setCustomAt("");
    attempt.current = null;
    stopTyping();
  }

  async function submit() {
    const body = text.trim();
    if ((!body && !hasSnippet) || sending || !writable) return;
    if (built.error) {
      setAttachOpen(true);
      return setError(built.error);
    }
    const sig = `${body}\u0000${built.snippet ? JSON.stringify(built.snippet) : ""}`;
    if (!attempt.current || attempt.current.text !== sig) attempt.current = { key: newIdempotencyKey(), text: sig };
    const { key } = attempt.current;
    setSending(true);
    setError(null);
    setNotice(null);
    try {
      await onSend(body, replyTo?.id, key, built.snippet);
      clearDraft();
      onClearReply();
    } catch (e) {
      setError(toPanelError(e).message); // the draft stays exactly as typed
    } finally {
      setSending(false);
    }
  }

  async function schedule(iso: string | null) {
    const body = text.trim();
    if (!onSchedule || sending || !writable) return;
    if (!body && !hasSnippet) return setError("Write a message to schedule");
    if (built.error) {
      setAttachOpen(true);
      return setError(built.error);
    }
    if (!iso) return setError("Pick a date and time");
    if (Date.parse(iso) <= Date.now() + 30_000) return setError("Pick a time in the future");
    setSending(true);
    setError(null);
    try {
      await onSchedule(body, built.snippet, replyTo?.id, iso);
      clearDraft();
      onClearReply();
      setNotice(`Scheduled for ${whenLabel(iso)}`);
    } catch (e) {
      setError(toPanelError(e).message);
    } finally {
      setSending(false);
    }
  }

  function onPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = e.clipboardData.getData("text");
    if (!pasted) return;
    const ref = parseFileRef(pasted);
    if (ref) {
      e.preventDefault();
      setSnip((d) => ({ ...d, path: ref.path, start: ref.start ? String(ref.start) : d.start, end: ref.end ? String(ref.end) : d.end }));
      setAttachOpen(true);
      return;
    }
    if (!hasSnippet && !snip.code && looksLikeCode(pasted)) {
      e.preventDefault();
      setSnip((d) => ({ ...d, code: pasted.replace(/\s+$/, "") }));
      setAttachOpen(true);
    }
  }

  /** Splits "src/auth.ts:10-28" into the path and line boxes (on blur, so typing is never interrupted). */
  function normalizePath() {
    setSnip((d) => {
      const ref = parseFileRef(d.path);
      return ref ? { ...d, path: ref.path, start: ref.start ? String(ref.start) : d.start, end: ref.end ? String(ref.end) : d.end } : d;
    });
  }

  if (!writable) {
    return (
      <p role="note" className="panel-card rounded-xl px-2.5 py-2 text-center text-[11px] text-muted">
        Read-only view
      </p>
    );
  }

  return (
    <div className="relative min-w-0 shrink-0 space-y-1">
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
      {notice && (
        <p role="status" className="min-w-0 break-words text-[10.5px] text-ok">
          {notice}
        </p>
      )}
      {attachOpen && (
        <div role="group" aria-label="Attach code" className="absolute inset-x-0 bottom-full z-20 mb-1 max-h-[55dvh] min-w-0 space-y-1 overflow-y-auto overflow-x-hidden rounded-lg border border-line2 bg-canvas p-1.5 shadow-xl">
          <input
            aria-label="File path"
            value={snip.path}
            placeholder="src/auth.ts or src/auth.ts:10-28"
            maxLength={MAX_SNIPPET_PATH + 20}
            onChange={(e) => setSnip((d) => ({ ...d, path: e.target.value }))}
            onBlur={normalizePath}
            className="w-full min-w-0 rounded-md border border-line2 bg-canvas/70 px-1.5 py-1 font-mono text-[10.5px] text-ink placeholder:text-faint"
          />
          <div className="flex min-w-0 items-center gap-1">
            <input
              aria-label="Start line"
              inputMode="numeric"
              value={snip.start}
              placeholder="From"
              onChange={(e) => setSnip((d) => ({ ...d, start: e.target.value.replace(/\D/g, "").slice(0, 7) }))}
              className="min-w-0 flex-1 rounded-md border border-line2 bg-canvas/70 px-1.5 py-1 text-[10.5px] text-ink placeholder:text-faint"
            />
            <span aria-hidden="true" className="shrink-0 text-[10px] text-faint">
              –
            </span>
            <input
              aria-label="End line"
              inputMode="numeric"
              value={snip.end}
              placeholder="To"
              onChange={(e) => setSnip((d) => ({ ...d, end: e.target.value.replace(/\D/g, "").slice(0, 7) }))}
              className="min-w-0 flex-1 rounded-md border border-line2 bg-canvas/70 px-1.5 py-1 text-[10.5px] text-ink placeholder:text-faint"
            />
          </div>
          <textarea
            aria-label="Code"
            value={snip.code}
            rows={4}
            wrap="off"
            placeholder="Paste the code"
            onChange={(e) => setSnip((d) => ({ ...d, code: e.target.value }))}
            className="max-h-32 w-full min-w-0 resize-y overflow-auto whitespace-pre rounded-md border border-line2 bg-canvas/70 px-1.5 py-1 font-mono text-[10.5px] leading-snug text-ink placeholder:text-faint"
          />
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={`min-w-0 flex-1 truncate text-[10px] tabular-nums ${snip.code.length > MAX_SNIPPET_CODE ? "text-bad" : "text-faint"}`}>
              {hasSnippet && built.snippet ? snippetRef({ file_path: built.snippet.file_path, start_line: built.snippet.start_line, end_line: built.snippet.end_line }) : `${snip.code.length}/${MAX_SNIPPET_CODE}`}
            </span>
            <SmallButton
              variant="ghost"
              className="h-6 px-1.5 text-[10.5px]"
              onClick={() => {
                setSnip(EMPTY_SNIP);
                setAttachOpen(false);
              }}
            >
              Remove
            </SmallButton>
          </div>
        </div>
      )}
      {!attachOpen && hasSnippet && built.snippet && (
        <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-line2 bg-surface/60 px-2 py-1 text-[10.5px] text-muted">
          <span className="min-w-0 flex-1 truncate font-mono" title={snippetRef(built.snippet)}>
            {snippetRef(built.snippet)}
          </span>
          <button type="button" aria-label="Edit attached code" onClick={() => setAttachOpen(true)} className="shrink-0 cursor-pointer px-1 text-faint hover:text-ink">
            Edit
          </button>
        </div>
      )}
      {schedOpen && onSchedule && (
        <div role="group" aria-label="Schedule send" className="absolute inset-x-0 bottom-full z-20 mb-1 max-h-[55dvh] min-w-0 space-y-1 overflow-y-auto overflow-x-hidden rounded-lg border border-line2 bg-canvas p-1.5 shadow-xl">
          <div className="flex min-w-0 flex-wrap gap-1">
            <SmallButton disabled={sending} className="h-6 px-2 text-[10.5px]" onClick={() => void schedule(inMinutes(60))}>
              In 1h
            </SmallButton>
            <SmallButton disabled={sending} className="h-6 px-2 text-[10.5px]" onClick={() => void schedule(tomorrowNine())}>
              Tomorrow 9:00 AM
            </SmallButton>
          </div>
          <input
            type="datetime-local"
            aria-label="Send at"
            value={customAt}
            onChange={(e) => setCustomAt(e.target.value)}
            className="w-full min-w-0 rounded-md border border-line2 bg-canvas/70 px-1.5 py-1 text-[10.5px] text-ink"
          />
          <SmallButton variant="primary" disabled={sending || !customAt} className="h-6 w-full px-2 text-[10.5px]" onClick={() => void schedule(localInputToIso(customAt))}>
            Schedule
          </SmallButton>
        </div>
      )}
      {emojiOpen && <EmojiPicker onPick={insertEmoji} className="absolute inset-x-0 bottom-full z-20 mb-1 shadow-xl" />}
      <div className="min-w-0">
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
          onBlur={stopTyping}
          onPaste={onPaste}
          onChange={(e) => {
            if (e.target.value.trim()) notifyTyping();
            else stopTyping();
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
          className="block max-h-[66px] min-h-[28px] w-full min-w-0 resize-none overflow-y-auto rounded-lg border border-line2 bg-canvas/70 px-2 py-1 text-[11.5px] leading-snug text-ink placeholder:text-faint disabled:opacity-60"
        />
      </div>
      <div className="flex min-w-0 items-center gap-1">
        <SmallButton
          aria-label="Emoji"
          aria-pressed={emojiOpen}
          title="Emoji"
          onClick={() => {
            setEmojiOpen((v) => !v);
            setAttachOpen(false);
            setSchedOpen(false);
          }}
          className="h-6 w-7 shrink-0 px-0 text-[13px]"
        >
          🙂
        </SmallButton>
        <SmallButton
          aria-label="Attach code"
          aria-pressed={attachOpen}
          title="Attach code"
          onClick={() => {
            setAttachOpen((v) => !v);
            setEmojiOpen(false);
          }}
          className="h-6 w-7 shrink-0 px-0 font-mono text-[11px]"
        >
          {"{}"}
        </SmallButton>
        {onSchedule && (
          <SmallButton aria-label="Schedule send" aria-pressed={schedOpen} title="Schedule send" onClick={() => {
              setSchedOpen((v) => !v);
              setEmojiOpen(false);
            }} className="h-6 shrink-0 px-2 text-[10.5px]">
            Later
          </SmallButton>
        )}
        <span className="min-w-0 flex-1" />
        <SmallButton variant="primary" aria-label="Send message" disabled={sending || (!text.trim() && !hasSnippet)} onClick={() => void submit()} className="h-6 shrink-0 px-3 text-[11px]">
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
