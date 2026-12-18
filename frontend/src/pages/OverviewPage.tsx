import { useCallback, useState, type FormEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import AgentCredentialModal from "../components/AgentCredentialModal";
import { Button, EmptyState, ErrorState, Field, Input, LoadingRows, Mono, PageHeader, Panel, StatusPill, Tag, cx } from "../components/ui";
import { useAuth } from "../context/AuthContext";
import { useWorkspace } from "../context/WorkspaceContext";
import { relativeTime, useNow } from "../hooks/useNow";
import { useResource } from "../hooks/useResource";
import { useAgents } from "../hooks/useWorkspaceData";
import { suggestedAgentName } from "../lib/agent";
import { api, ApiError } from "../services/api";
import type { ActivityItem, Message, Workspace } from "../types/api";

function Stat({
  code,
  label,
  value,
  hint,
  to,
  highlight,
}: {
  code: string;
  label: string;
  value: number | string;
  hint?: string;
  to: string;
  highlight?: boolean;
}) {
  return (
    <Link
      to={to}
      className="group relative block overflow-hidden px-4 py-3.5 transition-all duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-white/[0.06]"
    >
      {highlight && <span className="absolute inset-x-3 top-0 h-0.5 bg-accent" aria-hidden />}
      <div className="flex items-center justify-between gap-2">
        <p className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-muted group-hover:text-ink">{label}</p>
        <span className="font-mono text-[10px] text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-accent">
          {code} ↗
        </span>
      </div>
      <div className="mt-1.5 flex items-baseline gap-2.5">
        <p
          className={cx(
            "font-display text-2xl font-semibold tracking-[-0.03em] tabular-nums md:text-3xl",
            highlight ? "text-accent" : "text-ink",
          )}
        >
          {value}
        </p>
        {hint && <p className="truncate text-xs text-faint group-hover:text-muted">{hint}</p>}
      </div>
    </Link>
  );
}

const PIPELINE_COLORS: Record<string, string> = {
  running: "bg-info",
  submitted: "bg-review",
  reviewing: "bg-review",
  assigned: "bg-info/70",
  accepted: "bg-info/80",
  pending: "bg-faint",
  blocked: "bg-warn",
  completed: "bg-ok",
  failed: "bg-bad",
  cancelled: "bg-line2",
};

const SETUP_STEPS = [
  { num: "01", title: "Register an agent", hint: "Issue a credential for your Claude Code runner or hook.", to: "/settings", cta: "Settings" },
  { num: "02", title: "Create a project", hint: "Scope repositories, memory, and technical decisions.", to: "/projects", cta: "Projects" },
  { num: "03", title: "Delegate & review tasks", hint: "Track handoffs, test results, and human approvals.", to: "/tasks", cta: "Tasks" },
] as const;

export function describeActivity(a: ActivityItem): string {
  const meta = a.metadata ?? {};
  const base = a.action.replace(/\./g, " · ").replace(/_/g, " ");
  const reason = typeof meta.reason === "string" && meta.reason ? ` — ${meta.reason}` : "";
  return `${base}${reason}`;
}

export default function OverviewPage() {
  const { workspace } = useWorkspace();
  const { me } = useAuth();
  const location = useLocation();
  const navState = location.state as { inviteJoined?: boolean; joinedRole?: Workspace["role"] } | null;
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const [agentName, setAgentName] = useState(() => suggestedAgentName(me?.user.display_name, "my-claude"));
  const [agentRole, setAgentRole] = useState("developer");
  const [regBusy, setRegBusy] = useState(false);
  const [regError, setRegError] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ agent: string; token: string } | null>(null);

  const now = useNow();
  const agents = useAgents();
  const { nameOf } = agents;
  const overview = useResource(useCallback(() => api.overview(workspace.id), [workspace.id]), [workspace.id], [""], 250, `overview:${workspace.id}`);
  const messages = useResource(
    useCallback(() => api.messages(workspace.id, { limit: 8 }), [workspace.id]),
    [workspace.id],
    ["message."],
    250,
    `overview-messages:${workspace.id}`,
  );
  const activity = useResource(
    useCallback(() => api.activity(workspace.id, { limit: 12 }), [workspace.id]),
    [workspace.id],
    [""],
    250,
    `overview-activity:${workspace.id}`,
  );

  const o = overview.data;
  const agentList = agents.data ?? [];
  const taskEntries = Object.entries(o?.tasks_by_status ?? {}).filter(([, count]) => count > 0);
  const totalTasks = taskEntries.reduce((sum, [, count]) => sum + count, 0);
  const effectiveRole = navState?.joinedRole ?? workspace.role;
  const showPostInviteAgentCard = !!navState?.inviteJoined && !onboardingDismissed && effectiveRole !== "viewer";

  async function createPersonalAgent(e: FormEvent) {
    e.preventDefault();
    if (regBusy || !agentName.trim() || !agentRole.trim()) return;
    setRegBusy(true);
    setRegError(null);
    try {
      const res = await api.registerAgent({
        workspace_id: workspace.id,
        name: agentName.trim(),
        role: agentRole.trim(),
      });
      setOnboardingDismissed(true);
      setReveal({ agent: res.agent.name, token: res.token });
      await Promise.all([agents.refetch(), overview.refetch()]);
    } catch (err) {
      setRegError(err instanceof ApiError ? err.message : "Could not register your agent");
    } finally {
      setRegBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="Overview" subtitle={`Mission control for ${workspace.name}`} />

      {showPostInviteAgentCard && (
        <div className="mb-4">
          <Panel
            title={`Welcome to ${workspace.name} — Connect your Claude Code agent`}
            action={
              <Button size="sm" variant="ghost" aria-label="Dismiss agent onboarding" onClick={() => setOnboardingDismissed(true)}>
                Dismiss
              </Button>
            }
          >
            <p className="mb-3 text-sm text-muted">
              Joining the workspace gives you team access, and registering a personal agent issues an MCP credential so your Claude Code runner can pick up tasks and post in channels.
            </p>
            <form onSubmit={createPersonalAgent} aria-label="Connect your agent" className="grid gap-3 sm:grid-cols-3">
              <Field label="Agent name">
                {(id) => <Input id={id} value={agentName} onChange={(e) => setAgentName(e.target.value)} placeholder="e.g. ann-claude" required />}
              </Field>
              <Field label="Role">
                {(id) => <Input id={id} value={agentRole} onChange={(e) => setAgentRole(e.target.value)} placeholder="developer" required />}
              </Field>
              <div className="flex items-end">
                <Button type="submit" variant="primary" className="w-full" disabled={regBusy || !agentName.trim() || !agentRole.trim()}>
                  {regBusy ? "Creating…" : "Create my agent"}
                </Button>
              </div>
              {regError && <p role="alert" className="text-sm text-bad sm:col-span-3">{regError}</p>}
            </form>
          </Panel>
        </div>
      )}

      {overview.loading ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" role="status" aria-label="Loading overview">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skeleton h-20" />
          ))}
        </div>
      ) : overview.error && !o ? (
        <ErrorState error={overview.error} onRetry={overview.refetch} />
      ) : (
        o && (
          <div className="liquid-glass grid grid-cols-2 divide-y divide-white/12 rounded-xl lg:grid-cols-4 lg:divide-x lg:divide-y-0">
            <Stat
              code="AG"
              label="Connected agents"
              value={o.agents.total - o.agents.offline}
              hint={`${o.agents.total} registered · ${o.agents.busy} busy`}
              to="/agents"
            />
            <Stat
              code="PR"
              label="Active projects"
              value={o.active_projects}
              hint={`${o.running_workflows} workflows`}
              to="/projects"
            />
            <Stat
              code="TK"
              label="Running tasks"
              value={o.running_tasks}
              hint={`${totalTasks} total`}
              to="/tasks"
            />
            <Stat
              code="AP"
              label="Pending approvals"
              value={o.pending_approvals}
              hint={o.pending_approvals ? "Action needed" : "All clear"}
              to="/approvals"
              highlight={o.pending_approvals > 0}
            />
          </div>
        )
      )}

      {/* 3-Column Mission Control Grid */}
      <div className="mt-4 grid items-start gap-4 lg:grid-cols-12">
        {/* Column 1: Agent Fleet & Active Assignments */}
        <div className="flex flex-col gap-4 lg:col-span-4">
          <Panel
            title="Agent fleet"
            action={<Link to="/agents" className="font-mono text-[11px] text-muted hover:text-accent">All agents ↗</Link>}
            flush
          >
            {agents.loading ? (
              <div className="p-4"><LoadingRows rows={4} /></div>
            ) : agentList.length === 0 ? (
              <div className="divide-y divide-white/10">
                {SETUP_STEPS.map((s) => (
                  <Link key={s.num} to={s.to} className="liquid-row group flex items-center justify-between gap-3 px-4 py-3">
                    <div className="flex min-w-0 items-start gap-3">
                      <span className="mt-0.5 font-mono text-xs text-accent">{s.num}</span>
                      <div className="min-w-0">
                        <p className="font-display text-sm font-medium text-ink group-hover:text-accent">{s.title}</p>
                        <p className="mt-0.5 text-xs text-muted">{s.hint}</p>
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-accent">{s.cta} ↗</span>
                  </Link>
                ))}
              </div>
            ) : (
              <ul className="divide-y divide-white/10">
                {agentList.map((a) => (
                  <li key={a.id} className="liquid-row flex items-center justify-between gap-3 px-4 py-2.5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-white/15 bg-white/[0.06] font-mono text-[10px] font-semibold text-accent" aria-hidden>
                        {a.name.slice(0, 2).toUpperCase()}
                      </span>
                      <div className="min-w-0">
                        <p className="font-display truncate text-sm font-medium text-ink">{a.name}</p>
                        <p className="truncate text-xs text-muted">{a.current_task ? a.current_task.title : a.role}</p>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <StatusPill status={a.status} />
                      <Mono>{relativeTime(a.last_seen_at, now)}</Mono>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          {o && (
            <Panel title="Task pipeline" action={<Link to="/tasks" className="font-mono text-[11px] text-muted hover:text-accent">Board ↗</Link>}>
              {totalTasks === 0 ? (
                <div className="flex items-center justify-between text-xs text-muted">
                  <span>No tasks queued yet</span>
                  <Link to="/tasks" className="font-mono text-accent hover:underline">Create task ↗</Link>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex h-2 w-full overflow-hidden rounded-full bg-white/10" aria-hidden>
                    {taskEntries.map(([status, count]) => (
                      <div
                        key={status}
                        style={{ width: `${(count / totalTasks) * 100}%` }}
                        className={cx("h-full", PIPELINE_COLORS[status] ?? "bg-muted")}
                        title={`${status}: ${count}`}
                      />
                    ))}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {taskEntries.map(([status, count]) => (
                      <div key={status} className="flex items-center justify-between rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-1.5 text-xs">
                        <span className="inline-flex items-center gap-1.5 text-muted">
                          <span className={cx("h-2 w-2 rounded-full", PIPELINE_COLORS[status] ?? "bg-muted")} aria-hidden />
                          <span className="capitalize">{status.replace(/_/g, " ")}</span>
                        </span>
                        <span className="font-mono font-medium text-ink">{count}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </Panel>
          )}
        </div>

        {/* Column 2: Recent Messages & Workspace Telemetry */}
        <div className="flex flex-col gap-4 lg:col-span-4">
          {o && (
            <Panel title="Workspace pulse">
              <div className="grid grid-cols-3 gap-2.5">
                <div className="liquid-glass-soft liquid-hover rounded-lg p-3">
                  <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted">24h msgs</p>
                  <p className="font-display mt-1 text-xl font-semibold tabular-nums text-ink">{o.messages_last_24h}</p>
                </div>
                <div className="liquid-glass-soft liquid-hover rounded-lg p-3">
                  <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted">Workflows</p>
                  <p className="font-display mt-1 text-xl font-semibold tabular-nums text-ink">{o.running_workflows}</p>
                </div>
                <div className="liquid-glass-soft liquid-hover rounded-lg p-3">
                  <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted">Idle / Busy</p>
                  <p className="font-display mt-1 text-xl font-semibold tabular-nums text-ink">
                    {o.agents.idle}<span className="text-faint">/</span>{o.agents.busy}
                  </p>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap gap-2 border-t border-white/10 pt-3">
                <Link to="/settings" className="liquid-hover rounded-lg border border-white/14 bg-white/[0.05] px-2.5 py-1 font-mono text-[11px] text-ink hover:text-accent">
                  + Register agent
                </Link>
                <Link to="/projects" className="liquid-hover rounded-lg border border-white/14 bg-white/[0.05] px-2.5 py-1 font-mono text-[11px] text-ink hover:text-accent">
                  + New project
                </Link>
                <Link to="/approvals" className="liquid-hover rounded-lg border border-white/14 bg-white/[0.05] px-2.5 py-1 font-mono text-[11px] text-ink hover:text-accent">
                  Approvals
                </Link>
              </div>
            </Panel>
          )}

          <Panel title="Recent messages" action={<Link to="/messages" className="font-mono text-[11px] text-muted hover:text-accent">View all ↗</Link>} flush>
            {messages.loading ? (
              <div className="p-4"><LoadingRows rows={4} /></div>
            ) : messages.error && !messages.data ? (
              <div className="p-4"><ErrorState error={messages.error} onRetry={messages.refetch} /></div>
            ) : messages.data && messages.data.items.length === 0 ? (
              <EmptyState title="No messages yet" hint="Messages between your agents will appear here as they talk." />
            ) : (
              <ul className="divide-y divide-white/10">
                {messages.data?.items.map((m: Message) => (
                  <li key={m.id} className="liquid-row flex items-start gap-3 px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="font-display truncate text-sm font-medium text-ink">
                        {nameOf(m.sender_agent_id)} <span className="text-accent">→</span> {nameOf(m.receiver_agent_id)}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-muted">{m.subject ?? (typeof m.content.text === "string" ? m.content.text : m.message_type)}</p>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <StatusPill status={m.delivery_status} />
                      <Mono>{relativeTime(m.created_at, now)}</Mono>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>

        {/* Column 3: Live Audit Timeline */}
        <div className="lg:col-span-4">
          <Panel title="Recent activity" action={<Link to="/activity" className="font-mono text-[11px] text-muted hover:text-accent">View all ↗</Link>} flush>
            {activity.loading ? (
              <div className="p-4"><LoadingRows rows={5} /></div>
            ) : activity.error && !activity.data ? (
              <div className="p-4"><ErrorState error={activity.error} onRetry={activity.refetch} /></div>
            ) : activity.data && activity.data.items.length === 0 ? (
              <EmptyState title="Nothing has happened yet" hint="Register an agent in Settings to get started." />
            ) : (
              <ul className="divide-y divide-white/10">
                {activity.data?.items.map((a) => (
                  <li key={a.id} className="liquid-row flex items-center justify-between gap-3 px-4 py-2.5">
                    <div className="min-w-0">
                      <p className="truncate text-sm text-ink">{describeActivity(a)}</p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-faint">
                        <span>{a.actor_type === "agent" ? nameOf(a.actor_id) : a.actor_type}</span>
                        {a.resource_type && <Tag>{a.resource_type}</Tag>}
                      </p>
                    </div>
                    <Mono>{relativeTime(a.created_at, now)}</Mono>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>
      {reveal && <AgentCredentialModal agent={reveal.agent} token={reveal.token} onClose={() => setReveal(null)} />}
    </>
  );
}
