/** Small building blocks for the collaboration features: code snippet cards, "Remind me" and the reminders list. */
import { useState } from "react";
import { inMinutes, snippetRef, tomorrowNine, whenLabel, type Reminder, type ReminderResource, type Snippet } from "./chatTypes";
import { panelClient, toPanelError } from "./client";
import { SmallButton } from "./parts";

/** A code attachment: file:lines, Copy, and a code block that scrolls sideways inside the card. */
export function SnippetCard({ snippet }: { snippet: Snippet }) {
  const [copied, setCopied] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const ref = snippetRef(snippet);

  async function copy() {
    try {
      await navigator.clipboard?.writeText(snippet.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard can be blocked in the frame.
    }
  }

  async function open() {
    setNote(null);
    try {
      const r = await panelClient.request<{ opened: boolean; reason?: string }>("cb.openFile", {
        path: snippet.file_path,
        ...(snippet.start_line ? { line: snippet.start_line } : {}),
      });
      if (r && r.opened === false) setNote("Could not open it: no matching ORCA workspace");
    } catch (e) {
      setNote(toPanelError(e).message);
    }
  }

  return (
    <div data-testid="snippet-card" className="mt-1 min-w-0 overflow-hidden rounded-lg border border-line2 bg-canvas/70">
      <div className="flex min-w-0 items-center gap-1 border-b border-line px-1.5 py-0.5">
        <button
          type="button"
          onClick={() => void open()}
          title={ref}
          aria-label={`Open ${ref} in ORCA`}
          className="min-w-0 flex-1 cursor-pointer truncate text-left font-mono text-[10.5px] text-ink underline-offset-2 hover:underline"
        >
          {ref}
        </button>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label={`Copy code from ${snippet.file_path}`}
          className="shrink-0 cursor-pointer rounded px-1 text-[10px] text-muted hover:bg-surface2 hover:text-ink"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="max-h-40 min-w-0 max-w-full overflow-auto whitespace-pre px-1.5 py-1 font-mono text-[10.5px] leading-snug text-ink">
        <code>{snippet.code}</code>
      </pre>
      {note && (
        <p role="status" className="break-words border-t border-line px-1.5 py-0.5 text-[10px] text-muted">
          {note}
        </p>
      )}
    </div>
  );
}

/** Reminders are personal, so a viewer may set them; Preview as Manager may not (`allowed` false hides it). */
export function RemindMenu({
  resourceType,
  resourceId,
  channelId,
  note,
  label,
  allowed,
}: {
  resourceType: ReminderResource;
  resourceId: string;
  channelId?: string;
  note?: string;
  label: string;
  allowed: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!allowed) return null;

  const presets: { id: string; label: string; at: () => string }[] = [
    { id: "30m", label: "In 30m", at: () => inMinutes(30) },
    { id: "2h", label: "In 2h", at: () => inMinutes(120) },
    { id: "tomorrow", label: "Tomorrow 9:00 AM", at: () => tomorrowNine() },
  ];

  async function set(at: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await panelClient.request("cb.createReminder", {
        resourceType,
        resourceId,
        ...(channelId ? { channelId } : {}),
        ...(note ? { note: note.slice(0, 200) } : {}),
        remindAt: at,
      });
      setDone(whenLabel(at));
      setOpen(false);
    } catch (e) {
      setError(toPanelError(e).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-label={`Remind me about ${label}`}
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v);
          setDone(null);
        }}
        className="cursor-pointer rounded px-1 text-[10px] text-muted hover:bg-surface2 hover:text-ink"
      >
        Remind me
      </button>
      {open && (
        <div role="group" aria-label="Remind me" className="mt-0.5 flex min-w-0 flex-wrap gap-1">
          {presets.map((p) => (
            <SmallButton key={p.id} disabled={busy} onClick={() => void set(p.at())} className="h-6 px-2 text-[10.5px]">
              {p.label}
            </SmallButton>
          ))}
        </div>
      )}
      {done && (
        <p role="status" className="min-w-0 break-words text-[10px] text-ok">
          Reminder set for {done}
        </p>
      )}
      {error && (
        <p role="alert" className="min-w-0 break-words text-[10px] text-bad">
          {error}
        </p>
      )}
    </div>
  );
}

const RESOURCE_NAME: Record<ReminderResource, string> = { channel_message: "Message", task: "Task", approval: "Approval" };

/** Due and upcoming reminders; a due one is highlighted, and every one can be dismissed when `canAct`. */
export function RemindersList({ reminders, canAct, onChanged }: { reminders: Reminder[]; canAct: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function dismiss(id: string) {
    if (busy) return;
    setBusy(id);
    setError(null);
    try {
      await panelClient.request("cb.dismissReminder", { id });
      onChanged();
    } catch (e) {
      setError(toPanelError(e).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="min-w-0 space-y-1.5">
      <ul className="min-w-0 space-y-1.5">
        {reminders.map((r) => {
          const due = r.status === "fired";
          return (
            <li
              key={r.id}
              data-due={due ? "true" : "false"}
              className={`panel-row min-w-0 rounded-lg p-2 ${due ? "border-warn/40 bg-warn/10" : ""}`}
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-ink" title={r.note ?? RESOURCE_NAME[r.resource_type]}>
                  {r.note || RESOURCE_NAME[r.resource_type]}
                </span>
                {due && <span className="shrink-0 rounded border border-warn/40 bg-warn/15 px-1 text-[9px] font-semibold uppercase leading-[14px] text-warn">due</span>}
              </div>
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate text-[10.5px] text-muted">
                  {RESOURCE_NAME[r.resource_type]} · {whenLabel(r.remind_at)}
                </span>
                {canAct && (
                  <SmallButton
                    variant="ghost"
                    aria-label={`Dismiss reminder: ${r.note || RESOURCE_NAME[r.resource_type]}`}
                    disabled={busy === r.id}
                    onClick={() => void dismiss(r.id)}
                    className="h-6 px-1.5 text-[10.5px]"
                  >
                    Dismiss
                  </SmallButton>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {error && (
        <p role="alert" className="break-words text-[11px] text-bad">
          {error}
        </p>
      )}
    </div>
  );
}
