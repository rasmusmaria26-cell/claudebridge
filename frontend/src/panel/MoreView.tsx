import type { ReactNode } from "react";
import ActorAvatar from "../components/ActorAvatar";
import { SmallButton } from "./parts";

const ChevronRight = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 text-faint">
    <path d="m9 18 6-6-6-6" />
  </svg>
);

function MenuRow({
  title,
  subtitle,
  badge,
  onClick,
}: {
  title: string;
  subtitle: string;
  badge?: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="panel-row flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left"
    >
      <div className="min-w-0 flex-1">
        <p className="truncate text-[12px] font-medium text-ink">{title}</p>
        <p className="truncate text-[10.5px] text-muted">{subtitle}</p>
      </div>
      {badge !== undefined && badge > 0 && (
        <span className="shrink-0 rounded-full border border-accent/35 bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums leading-none text-ink">
          {badge}
        </span>
      )}
      {ChevronRight}
    </button>
  );
}

export default function MoreView({
  projectCount,
  messageCount,
  pendingApprovals,
  role,
  me,
  previewManager,
  multiWorkspace,
  reminders,
  onOpenProjects,
  onOpenMemory,
  onOpenActivity,
  onOpenMessages,
  onOpenApprovals,
  onOpenConnectAgent,
  onOpenHosts,
  onOpenInvites,
  onOpenJoinInvite,
  onOpenProfile,
  onOpenAccountSecurity,
  onTogglePreview,
  onSwitchWorkspace,
  onSignOut,
}: {
  projectCount?: number;
  messageCount?: number;
  pendingApprovals?: number;
  role?: "owner" | "admin" | "member" | "viewer" | null;
  me?: { id: string; displayName: string; avatar?: string | null } | null;
  previewManager?: boolean;
  multiWorkspace: boolean;
  /** The reminders section, when there are reminders. */
  reminders?: ReactNode;
  onOpenProjects: () => void;
  onOpenMemory?: () => void;
  onOpenActivity?: () => void;
  onOpenMessages: () => void;
  onOpenApprovals: () => void;
  onOpenConnectAgent?: () => void;
  onOpenHosts?: () => void;
  onOpenInvites?: () => void;
  onOpenJoinInvite?: () => void;
  onOpenProfile?: () => void;
  onOpenAccountSecurity?: () => void;
  onTogglePreview: (on: boolean) => void;
  onSwitchWorkspace: () => void;
  onSignOut: () => void;
}) {
  const canPreview = role && role !== "viewer";
  return (
    <div className="min-w-0 space-y-2.5">
      {reminders}
      <div className="panel-card min-w-0 space-y-1.5 rounded-xl p-2.5">
        <p className="px-0.5 pb-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
          Activity & Controls
        </p>
        <MenuRow
          title="Projects"
          subtitle="Browse projects and jump to their tasks"
          badge={projectCount}
          onClick={onOpenProjects}
        />
        {onOpenMemory && (
          <MenuRow
            title="Memory & decisions"
            subtitle="Search project context and approve decisions"
            onClick={onOpenMemory}
          />
        )}
        {onOpenActivity && (
          <MenuRow
            title="Activity log"
            subtitle="Audit timeline across agents and teammates"
            onClick={onOpenActivity}
          />
        )}
        <MenuRow
          title="Messages to bots"
          subtitle="Read messages delivered to your agents"
          badge={messageCount}
          onClick={onOpenMessages}
        />
        <MenuRow
          title="Risky approvals"
          subtitle="Approve or reject high-risk agent requests"
          badge={pendingApprovals}
          onClick={onOpenApprovals}
        />
        {onOpenConnectAgent && (
          <MenuRow
            title="Connect my agent"
            subtitle="Register your personal agent & get MCP command"
            onClick={onOpenConnectAgent}
          />
        )}
        {onOpenHosts && (
          <MenuRow
            title="Host runners"
            subtitle="Manage multi-executor runners (Claude, Codex, agy)"
            onClick={onOpenHosts}
          />
        )}
        {onOpenInvites && (
          <MenuRow
            title="Invite teammates"
            subtitle="Generate shareable workspace invite links"
            onClick={onOpenInvites}
          />
        )}
      </div>

      <div className="panel-card min-w-0 space-y-2 rounded-xl p-2.5">
        <p className="px-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
          Workspace & Session
        </p>
        {canPreview && (
          <div className="panel-row flex min-w-0 items-center justify-between gap-2 rounded-xl px-2.5 py-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-[11.5px] font-medium text-ink">Preview as Manager</p>
              <p className="truncate text-[10.5px] text-muted">Hide approve & create buttons</p>
            </div>
            <SmallButton
              variant={previewManager ? "primary" : "default"}
              aria-pressed={!!previewManager}
              onClick={() => onTogglePreview(!previewManager)}
            >
              {previewManager ? "On" : "Off"}
            </SmallButton>
          </div>
        )}
        <div className="space-y-1.5">
          {onOpenProfile && me && (
            <button
              type="button"
              onClick={onOpenProfile}
              className="panel-row flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left"
            >
              <ActorAvatar kind="user" name={me.displayName} avatar={me.avatar} size={22} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[11.5px] font-medium text-ink">Profile picture</p>
                <p className="truncate text-[10px] text-muted">Choose a hero avatar or initials</p>
              </div>
              {ChevronRight}
            </button>
          )}
          {onOpenAccountSecurity && (
            <SmallButton className="w-full whitespace-nowrap" onClick={onOpenAccountSecurity}>
              Change password / sign out devices
            </SmallButton>
          )}
          {onOpenJoinInvite && (
            <SmallButton className="w-full whitespace-nowrap" onClick={onOpenJoinInvite}>
              Join by invite
            </SmallButton>
          )}
          <div className="flex flex-wrap gap-1.5">
            {multiWorkspace && (
              <SmallButton className="min-w-[116px] flex-1 whitespace-nowrap" onClick={onSwitchWorkspace}>
                Switch workspace
              </SmallButton>
            )}
            <SmallButton variant="danger" className="min-w-[76px] flex-1 whitespace-nowrap" onClick={onSignOut}>
              Sign out
            </SmallButton>
          </div>
        </div>
      </div>
    </div>
  );
}
