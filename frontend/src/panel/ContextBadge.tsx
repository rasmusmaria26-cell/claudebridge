import { useEffect, useState } from "react";
import { panelClient } from "./client";

interface Ctx {
  repo: string | null;
  branch: string | null;
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

/** The ORCA workspace name and git branch, from the worker. Refetched when the panel becomes visible again. Failures are silent. */
export default function ContextBadge({ enabled }: { enabled: boolean }) {
  const [ctx, setCtx] = useState<Ctx | null>(null);

  useEffect(() => {
    if (!enabled) {
      setCtx(null);
      return;
    }
    let seq = 0;
    let alive = true;
    const load = () => {
      const mine = ++seq;
      panelClient.request<Partial<Ctx> | null>("cb.context").then(
        (c) => {
          if (alive && mine === seq) setCtx({ repo: text(c?.repo), branch: text(c?.branch) });
        },
        () => {}, // the badge is optional: no error UI
      );
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled]);

  if (!ctx || (!ctx.repo && !ctx.branch)) return null;
  const full = [ctx.repo, ctx.branch].filter(Boolean).join(" · ");
  return (
    <div
      data-testid="context-badge"
      title={full}
      className="flex min-w-0 items-center gap-1.5 rounded-md border border-line bg-surface2/80 px-2 py-1 font-mono text-[10.5px] text-muted"
    >
      <svg
        width="11"
        height="11"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="shrink-0 text-accent"
      >
        <circle cx="6" cy="5" r="2" />
        <circle cx="6" cy="19" r="2" />
        <circle cx="18" cy="8" r="2" />
        <path d="M6 7v10M18 10c0 4-6 3-12 7" />
      </svg>
      <span className="min-w-0 flex-1 truncate">{full}</span>
    </div>
  );
}
