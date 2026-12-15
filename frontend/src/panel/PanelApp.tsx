import { useCallback, useEffect, useState } from "react";
import BrandMark from "../components/BrandMark";
import { Dot, Pill, toneFor } from "../components/ui";
import type { Agent, Approval, Host, Message, Overview, Project, Task } from "../types/api";
import ApprovalsView from "./ApprovalsView";
import BotMessages from "./BotMessages";
import ContextBadge from "./ContextBadge";
import HostRunnersView from "./HostRunnersView";
import LiveAgents from "./LiveAgents";
import MoreView from "./MoreView";
import NeedsReview, { canReview } from "./NeedsReview";
import NewProjectView from "./NewProjectView";
import NewTaskView from "./NewTaskView";
import { ErrorBox, Loading, Section, SmallButton, SubHeader } from "./parts";
import ProjectsView from "./ProjectsView";
import ProvisionView from "./ProvisionView";
import SignIn from "./SignIn";
import TaskDetailView from "./TaskDetailView";
import TasksView from "./TasksView";
import TeamPulse from "./TeamPulse";
import { useRealtime } from "./useRealtime";
import { useResource } from "./useResource";
import { useSession } from "./useSession";
import WorkspacePicker from "./WorkspacePicker";

const DEFAULT_SERVER = "http://127.0.0.1:8010";

type Tab = "pulse" | "tasks" | "projects" | "more";
type Route =
  | null
  | { kind: "task"; taskId: string }
  | { kind: "new-task" }
  | { kind: "new-project" }
  | { kind: "provision"; projectId: string }
  | { kind: "hosts" }
  | { kind: "messages" }
  | { kind: "approvals" };

export default function PanelApp() {
  const sess = useSession();
  const { session } = sess;
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => setTick((n) => n + 1), []);

  const [tab, setTab] = useState<Tab>("pulse");
  const [route, setRoute] = useState<Route>(null);
  const [projectFilter, setProjectFilter] = useState("");
  const [selectedBotId, setSelectedBotId] = useState("");
  const [switching, setSwitching] = useState(false);

  const signedIn = session ? session.signedIn : null;
  const workspaceId = session?.signedIn ? session.workspaceId : null;
  useEffect(() => {
    setTab("pulse");
    setRoute(null);
    setProjectFilter("");
    setSelectedBotId("");
  }, [workspaceId]);

  const active = !!workspaceId && !switching;
  const key = `${signedIn}:${workspaceId}`;
  const queue = useResource<{ items: Task[] } | Task[]>("cb.queue", active, key, tick);
  const agents = useResource<Agent[]>("cb.agents", active, key, tick);
  const pulse = useResource<Overview>("cb.pulse", active, key, tick);
  const needTasks = active && (tab === "tasks" || tab === "projects" || route?.kind === "new-task");
  const needProjects = active && (tab === "tasks" || tab === "projects" || route?.kind === "new-task" || route?.kind === "task" || route?.kind === "provision");
  const needMessages = active && (tab === "more" || route?.kind === "messages");
  const needApprovals = active && (tab === "pulse" || tab === "more" || route?.kind === "approvals");
  const needHosts = active && route?.kind === "hosts";

  const allTasks = useResource<{ items: Task[] } | Task[]>("cb.tasks", needTasks, key, tick);
  const projects = useResource<Project[]>("cb.projects", needProjects, key, tick);
  const messages = useResource<{ items: Message[] } | Message[]>("cb.messages", needMessages, key, tick);
  const approvals = useResource<Approval[]>("cb.approvals", needApprovals, key, tick);
  const hosts = useResource<Host[]>("cb.hosts", needHosts, key, tick);

  const { refresh } = sess;
  const { connected } = useRealtime({
    signedIn,
    onResync: () => {
      void refresh();
      bump();
    },
    onEvents: bump,
    onRecovered: () => {
      void refresh();
      bump();
    },
    onSessionDrift: () => void refresh(),
  });

  // Any failed core list may mean the session ended (the worker's own error codes can be flattened by ORCA): re-check once per failure.
  const failure = queue.error ?? agents.error ?? pulse.error;
  useEffect(() => {
    if (failure) void refresh();
  }, [failure, refresh]);

  const queueList = Array.isArray(queue.data) ? queue.data : (queue.data?.items ?? []);
  const allTaskList = Array.isArray(allTasks.data) ? allTasks.data : (allTasks.data?.items ?? []);
  const agentList = Array.isArray(agents.data) ? agents.data : [];
  const projectList = Array.isArray(projects.data) ? projects.data : [];
  const messageList = Array.isArray(messages.data) ? messages.data : (messages.data?.items ?? []);
  const approvalList = Array.isArray(approvals.data) ? approvals.data : [];
  const hostList = Array.isArray(hosts.data) ? hosts.data : [];

  const current = session?.signedIn ? session.workspaces.find((w) => w.id === session.workspaceId) : undefined;
  const showWorkspaceChrome = !!(session?.signedIn && session.workspaceId && !switching);
  const writable = canReview(session?.role, session?.previewManager);

  const navTabs: { id: Tab; label: string; count?: number }[] = [
    { id: "pulse", label: "Pulse" },
    { id: "tasks", label: "Tasks", count: allTasks.data ? allTaskList.length : queue.data && queueList.length > 0 ? queueList.length : undefined },
    { id: "projects", label: "Projects" },
    { id: "more", label: "More", count: approvalList.length > 0 ? approvalList.length : undefined },
  ];

  let body;
  if (!session) {
    body = sess.error ? (
      <ErrorBox error={sess.error} onRetry={() => void refresh()} />
    ) : (
      <div className="panel-card rounded-xl p-3">
        <Loading />
      </div>
    );
  } else if (!session.signedIn) {
    body = <SignIn servers={session.servers ?? { local: DEFAULT_SERVER, hosted: null, current: null }} onSignIn={sess.signIn} />;
  } else if (!session.workspaceId || switching) {
    body = (
      <WorkspacePicker
        workspaces={session.workspaces}
        onPick={async (id) => {
          await sess.selectWorkspace(id);
          setSwitching(false);
        }}
      />
    );
  } else if (route?.kind === "task") {
    body = (
      <TaskDetailView
        taskId={route.taskId}
        agents={agentList}
        projects={projectList}
        role={session.role}
        previewManager={session.previewManager}
        onBack={() => setRoute(null)}
        onChanged={bump}
      />
    );
  } else if (route?.kind === "new-task") {
    body = (
      <NewTaskView
        projects={projectList}
        agents={agentList}
        defaultProjectId={projectFilter || undefined}
        onBack={() => setRoute(null)}
        onCreated={() => {
          setRoute(null);
          setTab("tasks");
          bump();
        }}
      />
    );
  } else if (route?.kind === "new-project") {
    body = (
      <NewProjectView
        agents={agentList}
        onBack={() => setRoute(null)}
        onCreated={() => {
          setRoute(null);
          setTab("projects");
          bump();
        }}
      />
    );
  } else if (route?.kind === "provision") {
    const proj = projectList.find((p) => p.id === route.projectId);
    body = proj ? (
      <ProvisionView
        project={proj}
        agents={agentList}
        onBack={() => setRoute(null)}
        onProvisioned={bump}
      />
    ) : (
      <ErrorBox error={new Error("Project not found")} onRetry={() => setRoute(null)} />
    );
  } else if (route?.kind === "hosts") {
    body = (
      <HostRunnersView
        hosts={hostList}
        error={hosts.error}
        role={session.role}
        previewManager={session.previewManager}
        onBack={() => setRoute(null)}
        onRetry={hosts.reload}
        onChanged={bump}
      />
    );
  } else if (route?.kind === "messages") {
    body = (
      <div className="min-w-0 space-y-2.5">
        <SubHeader title="Messages to bots" onBack={() => setRoute(null)} />
        <Section title="Inbox" aside={messages.data ? messageList.length : undefined}>
          {messages.error ? (
            <ErrorBox error={messages.error} onRetry={messages.reload} />
          ) : messages.data ? (
            <BotMessages
              messages={messageList}
              agents={agentList}
              selectedBotId={selectedBotId}
              onSelectBot={setSelectedBotId}
            />
          ) : (
            <Loading label="Loading messages" />
          )}
        </Section>
      </div>
    );
  } else if (route?.kind === "approvals") {
    body = approvals.error ? (
      <div className="space-y-2.5">
        <SubHeader title="Risky approvals" onBack={() => setRoute(null)} />
        <ErrorBox error={approvals.error} onRetry={approvals.reload} />
      </div>
    ) : (
      <ApprovalsView
        approvals={approvalList}
        agents={agentList}
        role={session.role}
        previewManager={session.previewManager}
        onBack={() => setRoute(null)}
        onChanged={bump}
      />
    );
  } else if (tab === "tasks") {
    body = allTasks.error ? (
      <ErrorBox error={allTasks.error} onRetry={allTasks.reload} />
    ) : allTasks.data ? (
      <TasksView
        tasks={allTaskList}
        projects={projectList}
        agents={agentList}
        role={session.role}
        previewManager={session.previewManager}
        projectFilter={projectFilter}
        onProjectFilter={setProjectFilter}
        onOpenTask={(taskId) => setRoute({ kind: "task", taskId })}
        onNewTask={() => setRoute({ kind: "new-task" })}
      />
    ) : (
      <div className="panel-card rounded-xl p-3">
        <Loading label="Loading tasks" />
      </div>
    );
  } else if (tab === "projects") {
    body = projects.error ? (
      <ErrorBox error={projects.error} onRetry={projects.reload} />
    ) : projects.data ? (
      <ProjectsView
        projects={projectList}
        tasks={allTaskList}
        agents={agentList}
        writable={writable}
        onSelectProject={(projectId) => {
          setProjectFilter(projectId);
          setTab("tasks");
        }}
        onNewProject={() => setRoute({ kind: "new-project" })}
        onProvisionProject={(projectId) => setRoute({ kind: "provision", projectId })}
      />
    ) : (
      <div className="panel-card rounded-xl p-3">
        <Loading label="Loading projects" />
      </div>
    );
  } else if (tab === "more") {
    body = (
      <MoreView
        messageCount={messages.data ? messageList.length : undefined}
        pendingApprovals={approvalList.length}
        role={session.role}
        previewManager={session.previewManager}
        multiWorkspace={session.workspaces.length > 1}
        onOpenMessages={() => setRoute({ kind: "messages" })}
        onOpenApprovals={() => setRoute({ kind: "approvals" })}
        onOpenHosts={() => setRoute({ kind: "hosts" })}
        onTogglePreview={(on) => void sess.setPreview(on)}
        onSwitchWorkspace={() => setSwitching(true)}
        onSignOut={() => void sess.signOut()}
      />
    );
  } else {
    body = (
      <>
        {approvalList.length > 0 && (
          <button
            type="button"
            onClick={() => setRoute({ kind: "approvals" })}
            className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xl border border-warn/35 bg-warn/10 px-2.5 py-2 text-left text-[11px] text-warn transition-colors hover:bg-warn/15"
          >
            <span className="min-w-0 flex-1 truncate font-medium">
              {approvalList.length} risky action{approvalList.length > 1 ? "s" : ""} waiting for approval
            </span>
            <span className="shrink-0 font-semibold">Review ›</span>
          </button>
        )}
        <Section title="Needs review" aside={queue.data ? queueList.length : undefined}>
          {queue.error ? (
            <ErrorBox error={queue.error} onRetry={queue.reload} />
          ) : queue.data ? (
            <NeedsReview
              tasks={queueList}
              agents={agentList}
              role={session.role}
              previewManager={session.previewManager}
              onReviewed={bump}
            />
          ) : (
            <Loading label="Loading tasks" />
          )}
        </Section>
        <Section title="Team pulse">
          {pulse.error ? (
            <ErrorBox error={pulse.error} onRetry={pulse.reload} />
          ) : pulse.data ? (
            <TeamPulse pulse={pulse.data} agents={agentList} />
          ) : (
            <Loading label="Loading pulse" />
          )}
        </Section>
        <Section title="Live agents" aside={agents.data ? agentList.length : undefined}>
          {agents.error ? (
            <ErrorBox error={agents.error} onRetry={agents.reload} />
          ) : agents.data ? (
            <LiveAgents agents={agentList} />
          ) : (
            <Loading label="Loading agents" />
          )}
        </Section>
        {session.workspaces.length > 1 && (
          <footer className="flex min-w-0 justify-end px-0.5 pt-0.5">
            <SmallButton variant="ghost" onClick={() => setSwitching(true)}>
              Switch workspace
            </SmallButton>
          </footer>
        )}
      </>
    );
  }

  return (
    <div
      data-testid="panel-root"
      className="panel-shell min-h-screen w-full min-w-0 max-w-full overflow-x-hidden p-2.5 text-xs"
    >
      <div className="min-w-0 space-y-2.5">
        <header className="panel-hero min-w-0 space-y-2 rounded-xl p-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <BrandMark size={22} />
            <h1 className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-[-0.01em] text-ink">
              ClaudeBridge
            </h1>
            {showWorkspaceChrome && writable && (
              <button
                type="button"
                aria-label="New task"
                title="New task"
                onClick={() => setRoute({ kind: "new-task" })}
                className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md border border-line2 bg-surface2 text-xs font-semibold text-ink transition-colors hover:border-accent/50 hover:bg-accent/20"
              >
                +
              </button>
            )}
            <span
              role="status"
              className={`flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                connected
                  ? "border-ok/25 bg-ok/10 text-ok"
                  : "border-warn/30 bg-warn/10 text-warn"
              }`}
            >
              <Dot tone={connected ? "ok" : "warn"} pulse={!connected} />
              {connected ? "Live" : "Reconnecting…"}
            </span>
          </div>

          {signedIn && <ContextBadge enabled />}

          {showWorkspaceChrome && (
            <div className="flex min-w-0 items-center justify-between gap-2 border-t border-line pt-2">
              <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-ink" title={current?.name}>
                {current?.name ?? "Workspace"}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                {session.previewManager && session.role !== "viewer" && (
                  <Pill tone="warn">preview</Pill>
                )}
                {session.role && (
                  <Pill tone={toneFor(session.role)} className="capitalize">
                    {session.role}
                  </Pill>
                )}
              </div>
            </div>
          )}
        </header>

        {showWorkspaceChrome && route === null && (
          <nav
            aria-label="Panel sections"
            role="tablist"
            className="panel-card grid min-w-0 grid-cols-4 gap-1 rounded-xl p-1"
          >
            {navTabs.map((t) => {
              const isSelected = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => setTab(t.id)}
                  className={`flex min-w-0 cursor-pointer items-center justify-center gap-1 rounded-lg px-1.5 py-1.5 text-[11px] font-medium transition-colors ${
                    isSelected
                      ? "border border-accent/35 bg-accent/18 text-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.14)]"
                      : "border border-transparent text-muted hover:bg-surface2 hover:text-ink"
                  }`}
                >
                  <span className="truncate">{t.label}</span>
                  {t.count !== undefined && (
                    <span className="shrink-0 text-[9.5px] tabular-nums text-faint">{t.count}</span>
                  )}
                </button>
              );
            })}
          </nav>
        )}

        {session?.keyring === "memory-only" && (
          <p role="note" className="rounded-xl border border-warn/30 bg-warn/10 p-2 text-[11px] text-warn">
            The OS keyring is unavailable, so your session is kept in memory only. You will sign in again when ORCA restarts.
          </p>
        )}

        {body}
      </div>
    </div>
  );
}
