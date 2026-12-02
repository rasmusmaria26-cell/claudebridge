import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useId, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import type { ApiError } from "../services/api";

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

/* ---- layout ------------------------------------------------------------------------------ */

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-7 flex flex-wrap items-end justify-between gap-4 border-b border-line/80 pb-4">
      <div className="min-w-0">
        <div className="mb-1 flex items-center gap-2">
          <span className="h-1.5 w-1.5 rounded-xs bg-accent" aria-hidden />
          <span className="font-mono text-[10px] font-medium uppercase tracking-[0.16em] text-faint">Control Plane</span>
        </div>
        <h1 className="font-display text-2xl font-semibold tracking-tight text-ink">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Panel({ title, action, children, className, flush }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; flush?: boolean }) {
  return (
    <section className={cx("panel-surface relative overflow-hidden rounded-lg border border-line", className)}>
      {(title || action) && (
        <div className="flex items-center justify-between border-b border-line bg-surface/60 px-4 py-2.5">
          <h2 className="font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-muted">{title}</h2>
          {action}
        </div>
      )}
      <div className={flush ? "" : "p-4"}>{children}</div>
    </section>
  );
}

/* ---- status ------------------------------------------------------------------------------ */

const TONES = {
  ok: "text-ok bg-ok/10 border-ok/25",
  warn: "text-warn bg-warn/10 border-warn/25",
  bad: "text-bad bg-bad/10 border-bad/25",
  info: "text-info bg-info/10 border-info/25",
  review: "text-review bg-review/10 border-review/25",
  neutral: "text-muted bg-surface2 border-line2",
  accent: "text-accent bg-accent/10 border-accent/25",
} as const;
export type Tone = keyof typeof TONES;

const STATUS_TONE: Record<string, Tone> = {
  online: "ok", idle: "ok", busy: "info", error: "bad", offline: "neutral",
  pending: "neutral", assigned: "info", accepted: "info", running: "info", submitted: "review",
  reviewing: "review", completed: "ok", failed: "bad", cancelled: "neutral", blocked: "warn",
  approved: "ok", rejected: "bad", expired: "neutral", proposed: "warn", superseded: "neutral",
  draft: "neutral", paused: "warn", waiting: "neutral", awaiting_approval: "warn", skipped: "neutral",
  queued: "neutral", delivered: "info", read: "ok", active: "ok", archived: "neutral",
  low: "neutral", normal: "neutral", high: "warn", urgent: "bad", medium: "warn",
};

export function toneFor(status: string): Tone {
  return STATUS_TONE[status] ?? "neutral";
}

export function Pill({ tone = "neutral", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cx("inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4", TONES[tone], className)}>
      {children}
    </span>
  );
}

const DOT = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad", info: "bg-info", review: "bg-review", neutral: "bg-faint", accent: "bg-accent" } as const;

export function Dot({ tone = "neutral", pulse }: { tone?: Tone; pulse?: boolean }) {
  return (
    <span className="relative inline-flex h-2 w-2" aria-hidden>
      {pulse && <span className={cx("absolute inline-flex h-full w-full animate-ping rounded-full opacity-50", DOT[tone])} />}
      <span className={cx("relative inline-flex h-2 w-2 rounded-full", DOT[tone])} />
    </span>
  );
}

export function StatusPill({ status, label }: { status: string; label?: string }) {
  const tone = toneFor(status);
  return (
    <Pill tone={tone}>
      <Dot tone={tone} pulse={status === "running" || status === "busy"} />
      <span>{label ?? status.replace(/_/g, " ")}</span>
    </Pill>
  );
}

export function Tag({ children }: { children: ReactNode }) {
  return <span className="rounded border border-line2 bg-surface2 px-1.5 py-0.5 font-mono text-[11px] text-muted">{children}</span>;
}

export function Mono({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return <span title={title} className={cx("font-mono text-xs text-muted", className)}>{children}</span>;
}

/* ---- controls ---------------------------------------------------------------------------- */

type Variant = "primary" | "secondary" | "ghost" | "danger";
const VARIANT: Record<Variant, string> = {
  primary: "bg-accent text-accent-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] hover:brightness-110 active:translate-y-[0.5px] disabled:opacity-50",
  secondary: "border border-line2 bg-surface2 text-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] hover:border-faint hover:bg-surface2/80 disabled:opacity-50",
  ghost: "text-muted hover:text-ink hover:bg-surface2 disabled:opacity-50",
  danger: "border border-bad/40 bg-bad/10 text-bad hover:bg-bad/20 disabled:opacity-50",
};

export function Button({ variant = "secondary", size = "md", className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" }) {
  return (
    <button
      type="button"
      {...rest}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-colors disabled:cursor-not-allowed",
        size === "sm" ? "h-7 px-2.5 text-xs" : "h-9 px-3.5 text-sm",
        VARIANT[variant],
        className,
      )}
    />
  );
}

const fieldCls = "w-full rounded-md border border-line2 bg-canvas px-3 py-2 text-sm text-ink placeholder:text-faint focus:border-accent focus:outline-none";

export function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-xs font-medium text-muted">{label}</label>
      {children(id)}
      {hint && <p className="text-xs text-faint">{hint}</p>}
    </div>
  );
}
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={cx(fieldCls, p.className)} />;
export const Textarea = (p: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...p} className={cx(fieldCls, "min-h-[88px]", p.className)} />;
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => <select {...p} className={cx(fieldCls, p.className)} />;

/* ---- feedback states --------------------------------------------------------------------- */

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("skeleton h-4", className)} aria-hidden />;
}

export function LoadingRows({ rows = 4, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="space-y-3">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-9 w-full" />
      ))}
    </div>
  );
}

export function EmptyState({ title, hint, action }: { title: string; hint?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
      <div className="h-8 w-8 rounded-full border border-dashed border-line2" aria-hidden />
      <p className="text-sm font-medium text-ink">{title}</p>
      {hint && <p className="max-w-sm text-sm text-muted">{hint}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: ApiError | Error; onRetry?: () => void }) {
  const offline = "status" in error && error.status === 0;
  return (
    <div role="alert" className="flex flex-col items-start gap-3 rounded-lg border border-bad/30 bg-bad/5 p-4">
      <div>
        <p className="text-sm font-medium text-bad">{offline ? "Can't reach the server" : "Something went wrong"}</p>
        <p className="mt-0.5 text-sm text-muted">{error.message}</p>
      </div>
      {onRetry && (
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

/* ---- overlays ---------------------------------------------------------------------------- */

export function Modal({ open, title, onClose, children, footer }: { open: boolean; title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  return (
    <AnimatePresence>
      {open && (
        <motion.div className="fixed inset-0 z-50 flex items-center justify-center p-4" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }}>
          <div className="absolute inset-0 bg-black/70 backdrop-blur-xs" onClick={onClose} aria-hidden />
          <motion.div role="dialog" aria-modal="true" aria-label={title} className="panel-surface relative w-full max-w-lg rounded-xl border border-line2 shadow-2xl" initial={{ y: 8, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 8, opacity: 0 }} transition={{ duration: 0.14 }}>
            <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
              <h2 className="font-display text-sm font-semibold tracking-tight">{title}</h2>
              <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">✕</Button>
            </div>
            <div className="space-y-4 p-5">{children}</div>
            {footer && <div className="flex justify-end gap-2 border-t border-line px-5 py-3.5">{footer}</div>}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function Drawer({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-40">
          <motion.div className="absolute inset-0 bg-black/60 backdrop-blur-xs" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }} aria-hidden />
          <motion.aside role="dialog" aria-label={title} className="panel-surface absolute right-0 top-0 flex h-full w-full max-w-xl flex-col border-l border-line2 shadow-2xl" initial={{ x: 40, opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: 40, opacity: 0 }} transition={{ duration: 0.16 }}>
            <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
              <h2 className="font-display truncate text-sm font-semibold tracking-tight">{title}</h2>
              <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">✕</Button>
            </div>
            <div className="flex-1 space-y-5 overflow-y-auto p-5">{children}</div>
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
}

export function CopyBox({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  function handleCopy() {
    void navigator.clipboard?.writeText(value);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }
  return (
    <div className="flex items-stretch gap-2">
      <code aria-label={label} className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded-md border border-line2 bg-canvas px-3 py-2 font-mono text-xs text-accent">
        {value}
      </code>
      <Button size="sm" className="h-auto min-w-[64px]" onClick={handleCopy}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

export function KeyValue({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[110px_1fr] gap-x-4 gap-y-2 text-sm">
      {items.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words text-ink">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Json({ value }: { value: unknown }) {
  return (
    <pre className="max-h-64 overflow-auto rounded-md border border-line bg-canvas p-3 font-mono text-xs leading-relaxed text-muted">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

export { cx };
