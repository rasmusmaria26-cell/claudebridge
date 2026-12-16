import { useId, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cx } from "../components/ui";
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
    <div className="panel-card flex min-w-0 items-center gap-2 rounded-xl px-2 py-1.5">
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

  return (
    <section aria-labelledby={id} className="panel-card min-w-0 rounded-xl p-2.5">
      {collapsible ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setOpen((v) => !v)}
          className={`flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 text-left ${expanded ? "mb-2" : ""}`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Chevron open={expanded} />
            <h2 id={id} className="min-w-0 truncate text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
              {title}
            </h2>
          </span>
          {aside !== undefined && aside !== null && (
            <span className="shrink-0 rounded-full border border-line bg-surface2 px-1.5 py-0.5 text-[10px] font-medium tabular-nums leading-none text-muted">
              {aside}
            </span>
          )}
        </button>
      ) : (
        <div className="mb-2 flex min-w-0 items-center justify-between gap-2">
          <h2 id={id} className="min-w-0 truncate text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
            {title}
          </h2>
          {aside !== undefined && aside !== null && (
            <div className="shrink-0 rounded-full border border-line bg-surface2 px-1.5 py-0.5 text-[10px] font-medium tabular-nums leading-none text-muted">
              {aside}
            </div>
          )}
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
    <div className="flex min-w-0 items-center gap-2 rounded-lg border border-dashed border-line2/80 bg-surface/50 px-2.5 py-2 text-[11px] text-muted">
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
