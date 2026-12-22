import { useId, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { handleExternalLinkClick } from "../lib/externalLink";
import { Dot, cx, toneFor } from "../components/ui";
import type { PanelError } from "./client";

const Chevron = ({ open }: { open: boolean }) => (
  <svg
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className={`shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`}
  >
    <path d="m9 18 6-6-6-6" />
  </svg>
);

export function SubHeader({ title, onBack, right }: { title: string; onBack: () => void; right?: ReactNode }) {
  return (
    <div className="panel-surface flex min-w-0 items-center gap-2 px-1.5 py-1.5">
      <button
        type="button"
        onClick={onBack}
        aria-label={`Back from ${title}`}
        className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted transition-colors hover:bg-surface2 hover:text-ink"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m15 18-6-6 6-6" />
        </svg>
        Back
      </button>
      <h2 className="min-w-0 flex-1 truncate text-[12px] font-semibold text-ink">{title}</h2>
      {right}
    </div>
  );
}

export function Section({
  title,
  aside,
  collapsible = false,
  defaultOpen = true,
  children,
}: {
  title: string;
  aside?: ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const bodyId = useId();
  const [open, setOpen] = useState(defaultOpen);
  const expanded = !collapsible || open;

  const count =
    aside !== undefined && aside !== null ? (
      <span className="shrink-0 text-[10.5px] font-medium tabular-nums leading-none text-faint">{aside}</span>
    ) : null;
  const heading = "min-w-0 truncate text-[10px] font-semibold uppercase tracking-[0.12em] text-muted";

  return (
    <section aria-labelledby={id} className="panel-surface min-w-0 p-2.5">
      {collapsible ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setOpen((v) => !v)}
          className={`flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 text-left ${expanded ? "mb-1.5" : ""}`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Chevron open={expanded} />
            <h2 id={id} className={heading}>
              {title}
            </h2>
          </span>
          {count}
        </button>
      ) : (
        <div className="mb-1.5 flex min-w-0 items-center justify-between gap-2">
          <h2 id={id} className={heading}>
            {title}
          </h2>
          {count}
        </div>
      )}
      {expanded && <div id={bodyId}>{children}</div>}
    </section>
  );
}

type BtnVariant = "default" | "primary" | "danger" | "ghost";

const BTN: Record<BtnVariant, string> = {
  default: "border-line2 bg-surface2 text-ink hover:bg-line2 hover:border-edge/40 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]",
  primary:
    "border-accent/45 bg-accent/20 text-ink hover:bg-accent/30 hover:border-accent/70 shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]",
  danger: "border-bad/35 bg-bad/12 text-bad hover:bg-bad/22 hover:border-bad/55",
  ghost: "border-transparent bg-transparent text-muted hover:bg-surface2 hover:text-ink",
};

export function SmallButton({
  className,
  variant = "default",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant }) {
  return (
    <button
      type="button"
      {...rest}
      className={cx(
        "inline-flex min-h-7 max-w-full min-w-0 cursor-pointer items-center justify-center rounded-lg border px-2.5 py-1 text-center text-[11px] font-medium leading-tight transition-colors disabled:cursor-not-allowed disabled:opacity-45",
        BTN[variant],
        className,
      )}
    />
  );
}

export function Empty({ children, icon }: { children: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2 py-1 text-[11px] text-faint">
      {icon && <span className="shrink-0 text-faint">{icon}</span>}
      <p className="min-w-0 flex-1">{children}</p>
    </div>
  );
}

export function Loading({ label = "Loading" }: { label?: string }) {
  return (
    <div role="status" aria-label={label} className="space-y-1.5">
      {[0, 1, 2].map((i) => (
        <div key={i} className="h-6 animate-pulse rounded-lg bg-surface2" />
      ))}
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: PanelError | Error; onRetry?: () => void }) {
  return (
    <div role="alert" className="min-w-0 rounded-lg border border-bad/35 bg-bad/10 p-2.5">
      <p className="break-words text-xs text-bad">{error.message}</p>
      {onRetry && (
        <SmallButton className="mt-2" onClick={onRetry}>
          Retry
        </SmallButton>
      )}
    </div>
  );
}

const SOFT: Record<string, string> = {
  ok: "bg-ok/12 text-ok",
  warn: "bg-warn/12 text-warn",
  bad: "bg-bad/12 text-bad",
  info: "bg-info/12 text-info",
  review: "bg-review/12 text-review",
  accent: "bg-accent/12 text-accent",
  neutral: "bg-surface2 text-muted",
};

/** Soft status tag: a tinted background with a dot and a word. No outer border. */
export function StatusLabel({ status, label }: { status: string; label?: string }) {
  const tone = toneFor(status);
  return (
    <span className={cx("inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium leading-4", SOFT[tone])}>
      <Dot tone={tone} pulse={status === "running" || status === "busy"} double={status === "busy"} hollow={status === "offline"} />
      <span>{label ?? status.replace(/_/g, " ")}</span>
    </span>
  );
}

/** A hairline-separated list: the flat replacement for stacks of bordered rows. */
export const LIST = "min-w-0 space-y-0.5";

/** A quiet external link to the web dashboard. Renders nothing unless the URL passed validation. */
export function DashboardLink({ href, label = "Open in Web Dashboard", icon }: { href?: string | null; label?: string; icon?: ReactNode }) {
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => handleExternalLinkClick(href, e)}
      className="panel-row flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-[12px] font-medium text-ink"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span aria-hidden className="shrink-0 text-faint">
        ↗
      </span>
      <span className="sr-only"> (opens the Web Dashboard in a new tab)</span>
    </a>
  );
}
