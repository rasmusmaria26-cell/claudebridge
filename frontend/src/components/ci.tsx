import type { KeyboardEvent, MouseEvent } from "react";
import { handleExternalLinkClick, openExternalWithOrca } from "../lib/externalLink";
import { Pill } from "./ui";
import type { CiCheck, CiStatus, PullRequest } from "../types/api";

type Tone = "ok" | "warn" | "bad" | "info" | "review" | "neutral";

const LABEL: Record<CiStatus, string> = {
  passing: "CI passing",
  failing: "CI failing",
  pending: "CI running",
  unknown: "CI not read yet",
  no_checks: "No CI checks",
  stale: "CI for another commit",
  closed: "PR closed",
  merged: "PR merged",
};
const TONE: Record<CiStatus, Tone> = { passing: "ok", failing: "bad", pending: "info", unknown: "neutral", no_checks: "warn", stale: "warn", closed: "bad", merged: "review" };
const WHY: Record<CiStatus, string> = {
  passing: "",
  merged: "",
  failing: "CI checks are failing",
  pending: "CI checks are still running",
  unknown: "CI results have not been read from GitHub yet",
  no_checks: "the pull request has no CI checks, so nothing verifies the change",
  stale: "the pull request head is not the commit that was submitted",
  closed: "the pull request was closed without being merged",
};

/** Mirrors the server's gate (backend/app/core/ci.py): these states stop an approval unless a human overrides. */
const BLOCKING = new Set<CiStatus>(["failing", "pending", "unknown", "no_checks", "stale", "closed"]);
export const isBlocking = (s: CiStatus | null | undefined): s is CiStatus => !!s && BLOCKING.has(s);
export const blockReason = (s: CiStatus): string => WHY[s];
export const ciLabel = (s: CiStatus): string => LABEL[s];

/** PR links come from agents, so only https links to a known code host are ever rendered as links. */
const LINK_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org"]);
export const safeUrl = (url: string | null | undefined): string | undefined => {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password) return undefined;
    const host = u.hostname.toLowerCase();
    return LINK_HOSTS.has(host) || [...LINK_HOSTS].some((h) => host.endsWith(`.${h}`)) ? u.href : undefined;
  } catch {
    return undefined;
  }
};

export function CiPill({ status }: { status: CiStatus }) {
  return <Pill tone={TONE[status]}>{LABEL[status]}</Pill>;
}

/** `PR #7` as a real link to GitHub, plus the gate state. Use `inert` inside another button (cards). */
export function PrBadge({ pr, status, inert }: { pr: PullRequest; status?: CiStatus | null; inert?: boolean }) {
  const href = safeUrl(pr.url);
  const label = `PR #${pr.number}`;
  const cls = "font-mono text-[11px] text-accent underline-offset-2 hover:underline";
  const open = (e: MouseEvent | KeyboardEvent) => {
    e.stopPropagation(); // do not also open the task drawer
    if (href && !openExternalWithOrca(href)) window.open(href, "_blank", "noopener,noreferrer");
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {href && !inert ? (
        <a href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => handleExternalLinkClick(href, e)} className={cls}>
          {label} ↗
        </a>
      ) : href ? (
        <span role="link" tabIndex={0} className={`${cls} cursor-pointer`} onClick={open} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open(e))}>
          {label} ↗
        </span>
      ) : (
        <span className={cls}>{label}</span>
      )}
      {status && <CiPill status={status} />}
    </span>
  );
}

const BUCKET: Record<CiCheck["bucket"], { label: string; tone: Tone }> = {
  pass: { label: "passed", tone: "ok" },
  fail: { label: "failed", tone: "bad" },
  cancel: { label: "cancelled", tone: "bad" },
  pending: { label: "running", tone: "info" },
  skipping: { label: "skipped", tone: "neutral" },
};

/** What GitHub CI reported, one row per check. Kept visually apart from the agent's own test claims. */
export function CiChecksList({ checks }: { checks: CiCheck[] }) {
  if (checks.length === 0) return <p className="text-sm text-muted">No checks reported by GitHub.</p>;
  return (
    <ul className="divide-y divide-line/60 rounded-md border border-line bg-canvas" aria-label="CI checks from GitHub">
      {checks.map((c, i) => {
        const b = BUCKET[c.bucket] ?? BUCKET.pending;
        const href = safeUrl(c.link);
        return (
          <li key={`${c.name}-${i}`} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
            <span className="min-w-0 truncate text-ink" title={c.workflow ? `${c.workflow} / ${c.name}` : c.name}>
              {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => handleExternalLinkClick(href, e)} className="hover:underline">
                  {c.name}
                </a>
              ) : c.name}
            </span>
            <Pill tone={b.tone}>{b.label}</Pill>
          </li>
        );
      })}
    </ul>
  );
}
