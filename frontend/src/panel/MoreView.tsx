import type { ReactNode } from "react";
import ActorAvatar from "../components/ActorAvatar";
import { DashboardLink, LIST, SmallButton } from "./parts";

const ChevronRight = (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 text-faint">
    <path d="m9 18 6-6-6-6" />
  </svg>
);

/** 14px stroke icons, one per row. */
function Icon({ children }: { children: ReactNode }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 text-muted">
      {children}
    </svg>
  );
}
const ICONS = {
  projects: <Icon><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></Icon>,
  memory: <Icon><path d="M4 5a2 2 0 0 1 2-2h12v16H6a2 2 0 0 0-2 2z" /><path d="M8 7h6M8 11h6" /></Icon>,
  approvals: <Icon><path d="M12 3 4 6v6c0 4.5 3.4 8 8 9 4.6-1 8-4.5 8-9V6z" /><path d="m9 12 2 2 4-4" /></Icon>,
  agent: <Icon><rect x="5" y="8" width="14" height="11" rx="2" /><path d="M12 4v4M9 13h.01M15 13h.01" /></Icon>,
  invite: <Icon><circle cx="9" cy="8" r="3.2" /><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5M18 8v6M15 11h6" /></Icon>,
  preview: <Icon><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="2.8" /></Icon>,
  join: <Icon><path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 8l-4 4 4 4M6 12h10" /></Icon>,
  switch: <Icon><path d="M4 8h13l-3-3M20 16H7l3 3" /></Icon>,
  signout: <Icon><path d="M9 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4M16 8l4 4-4 4M20 12H9" /></Icon>,
  web: <Icon><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z" /></Icon>,
};

/** One crisp line: icon, title, optional count, chevron. */
function MenuRow({ title, badge, onClick, lead, danger }: { title: string; badge?: number; onClick: () => void; lead?: ReactNode; danger?: boolean }) {
  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={onClick}
        className="panel-row flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left"
      >
        {lead}
        <span className={`min-w-0 flex-1 truncate text-[12px] font-medium ${danger ? "text-bad" : "text-ink"}`}>{title}</span>
        {badge !== undefined && badge > 0 && (
          <span className="shrink-0 rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums leading-none text-accent">{badge}</span>
        )}
        {!danger && ChevronRight}
      </button>
    </li>
  );
}

const GROUP = "panel-surface min-w-0 p-1";
const GROUP_TITLE = "px-2 pb-0.5 pt-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted";

/**
 * What belongs next to your code. Rare admin work (host runners, account security, audit log, new
 * project and provisioning, raw bot messages) lives in the Web Dashboard, reached by `dashboardHref`.
 */
export default function MoreView({
  projectCount,
  pendingApprovals,
  role,
  me,
  previewManager,
  multiWorkspace,
  reminders,
  dashboardHref,
  onOpenProjects,
  onOpenMemory,
  onOpenApprovals,
  onOpenConnectAgent,
  onOpenInvites,
  onOpenJoinInvite,
  onOpenProfile,
  onTogglePreview,
  onSwitchWorkspace,
  onSignOut,
}: {
  projectCount?: number;
  pendingApprovals?: number;
  role?: "owner" | "admin" | "member" | "viewer" | null;
  me?: { id: string; displayName: string; avatar?: string | null } | null;
  previewManager?: boolean;
  multiWorkspace: boolean;
  /** The reminders section, when there are reminders. */
  reminders?: ReactNode;
  /** Validated web dashboard origin, or null when the server is not a safe link target. */
  dashboardHref?: string | null;
  onOpenProjects: () => void;
  onOpenMemory?: () => void;
  onOpenApprovals: () => void;
  onOpenConnectAgent?: () => void;
  onOpenInvites?: () => void;
  onOpenJoinInvite?: () => void;
  onOpenProfile?: () => void;
  onTogglePreview: (on: boolean) => void;
  onSwitchWorkspace: () => void;
  onSignOut: () => void;
}) {
  const canPreview = role && role !== "viewer";
  return (
    <div className="min-w-0 space-y-2">
      {reminders}
      <section className={GROUP} aria-label="Workspace">
        <ul className={LIST}>
          <MenuRow title="Projects" lead={ICONS.projects} badge={projectCount} onClick={onOpenProjects} />
          {onOpenMemory && <MenuRow title="Memory & decisions" lead={ICONS.memory} onClick={onOpenMemory} />}
          <MenuRow title="Risky approvals" lead={ICONS.approvals} badge={pendingApprovals} onClick={onOpenApprovals} />
          {onOpenConnectAgent && <MenuRow title="Connect my agent" lead={ICONS.agent} onClick={onOpenConnectAgent} />}
          {onOpenInvites && <MenuRow title="Invite teammates" lead={ICONS.invite} onClick={onOpenInvites} />}
        </ul>
      </section>

      <section className={GROUP} aria-label="Session">
        <p className={GROUP_TITLE}>Session</p>
        <ul className={LIST}>
          {canPreview && (
            <li className="flex min-w-0 items-center gap-2 px-2 py-1">
              {ICONS.preview}
              <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink" title="Hide approve & create buttons">
                Preview as Manager
              </span>
              <SmallButton
                variant={previewManager ? "primary" : "ghost"}
                aria-pressed={!!previewManager}
                onClick={() => onTogglePreview(!previewManager)}
              >
                {previewManager ? "On" : "Off"}
              </SmallButton>
            </li>
          )}
          {onOpenProfile && me && (
            <MenuRow
              title="Profile picture"
              onClick={onOpenProfile}
              lead={<ActorAvatar kind="user" name={me.displayName} avatar={me.avatar} size={16} />}
            />
          )}
          {onOpenJoinInvite && <MenuRow title="Join by invite" lead={ICONS.join} onClick={onOpenJoinInvite} />}
          {multiWorkspace && <MenuRow title="Switch workspace" lead={ICONS.switch} onClick={onSwitchWorkspace} />}
          <MenuRow title="Sign out" lead={<span className="text-bad">{ICONS.signout}</span>} danger onClick={onSignOut} />
        </ul>
      </section>

      {dashboardHref && (
        <section className={GROUP} aria-label="Web Dashboard">
          <DashboardLink href={dashboardHref} label="Open in Web Dashboard" icon={ICONS.web} />
          <p className="px-2 pb-1.5 text-[10px] text-faint">
            Host runners, account security, audit log, new projects and bot messages.
          </p>
        </section>
      )}
    </div>
  );
}
