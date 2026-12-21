import { useCallback, useEffect, useRef, useState } from "react";
import BrandMark from "../components/BrandMark";
import { Dot, Pill, toneFor } from "../components/ui";
import type { Agent, Approval, Host, Message, Overview, Project, Task, WorkspaceInvite } from "../types/api";
import AccountSecurityView from "./AccountSecurityView";
import ActivityView from "./ActivityView";
import ApprovalsView from "./ApprovalsView";
import BotMessages from "./BotMessages";
import { agentInfoMap, presenceMap } from "./chatParts";
import { channelTitle, totalUnread, type Channel, type Directory, type Reminder } from "./chatTypes";
import { RemindersList } from "./collab";
import ChatView from "./ChatView";
import ContextBadge from "./ContextBadge";
import HostRunnersView from "./HostRunnersView";
import { InvitesView, JoinInviteView } from "./InvitesView";
import LiveAgents from "./LiveAgents";
import MemoryView from "./MemoryView";
import MoreView from "./MoreView";
import NeedsReview, { canReview } from "./NeedsReview";
import NewChannelView from "./NewChannelView";
import NewDmView from "./NewDmView";
import NewProjectView from "./NewProjectView";
import NewTaskView from "./NewTaskView";
import { ErrorBox, Loading, Section, SmallButton, SubHeader } from "./parts";
import ProjectsView from "./ProjectsView";
import ProfileAvatarView from "./ProfileAvatarView";
import ProvisionView from "./ProvisionView";
import RegisterAgentView from "./RegisterAgentView";
import SignIn from "./SignIn";
import TaskDetailView from "./TaskDetailView";
import TasksView from "./TasksView";
import TeamPulse from "./TeamPulse";
import ThreadView, { type TypingEvent } from "./ThreadView";
import { useViewers } from "./inchat";
import { ALL_DOMAINS, useRealtime, type Domain } from "./useRealtime";
import { IncomingToast, useIncomingToast } from "./IncomingToast";
import { useResource } from "./useResource";
import { useSession } from "./useSession";
import WorkspacePicker from "./WorkspacePicker";

const DEFAULT_SERVER = "http://127.0.0.1:8010";

type Tab = "pulse" | "tasks" | "chat" | "more";
type Route =
  | null
  | { kind: "task"; taskId: string }
  | { kind: "new-task" }
  | { kind: "new-project" }
  | { kind: "provision"; projectId: string }
  | { kind: "connect-agent" }
  | { kind: "hosts" }
  | { kind: "invites" }
  | { kind: "join-invite" }
  | { kind: "profile" }
  | { kind: "account-security" }
  | { kind: "memory"; projectId?: string }
  | { kind: "activity" }
  | { kind: "messages" }
  | { kind: "approvals" }
  | { kind: "projects" }
  | { kind: "thread"; channelId: string }
  | { kind: "chat-new" }
  | { kind: "chat-new-dm" }
  | { kind: "ask-pick" };

export default function PanelApp() {
  const sess = useSession();
  const { session } = sess;
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => setTick((n) => n + 1), []);
  // Per-domain refresh counters: a live event refetches only the lists it can have changed.
  // `tick` stays the "everything" counter (resync, reconnect, unknown event types, local mutations).
  const [ticks, setTicks] = useState<Record<Domain, number>>(() => Object.fromEntries(ALL_DOMAINS.map((d) => [d, 0])) as Record<Domain, number>);
  const bumpDomains = useCallback((domains: Domain[] | "all") => {
    if (domains === "all") {
      setTick((n) => n + 1);
      return;
    }
    setTicks((prev) => {
      const next = { ...prev };
      for (const d of domains) next[d] += 1;
      return next;
    });
  }, []);
  // Live channel events refresh chat alone, much faster than the general debounce.
  const [chatTick, setChatTick] = useState(0);
  const bumpChat = useCallback(() => setChatTick((n) => n + 1), []);
  const [threadSeed, setThreadSeed] = useState<Channel | null>(null);
  // Typing is ephemeral: the latest event is handed to the open thread, nothing is refetched.
  const [typingEvent, setTypingEvent] = useState<TypingEvent | null>(null);
  const typingSeq = useRef(0);
  const [reminderTick, setReminderTick] = useState(0);
  const bumpReminders = useCallback(() => setReminderTick((n) => n + 1), []);
  const [askPrefill, setAskPrefill] = useState<string | null>(null);

  const [tab, setTab] = useState<Tab>("pulse");
  const [route, setRoute] = useState<Route>(null);
  const [projectFilter, setProjectFilter] = useState("");
  const [selectedBotId, setSelectedBotId] = useState("");
  const [switching, setSwitching] = useState(false);
  const [postJoinPrompt, setPostJoinPrompt] = useState(false);

  const signedIn = session ? session.signedIn : null;
  const workspaceId = session?.signedIn ? session.workspaceId : null;
  useEffect(() => {
    setTab("pulse");
    setRoute(null);
    setProjectFilter("");
    setSelectedBotId("");
    setThreadSeed(null);
    setTypingEvent(null);
    setAskPrefill(null);
    if (!workspaceId) setPostJoinPrompt(false);
  }, [workspaceId]);

  const active = !!workspaceId && !switching;
  const key = `${signedIn}:${workspaceId}`;
  const queue = useResource<{ items: Task[] } | Task[]>("cb.queue", active, key, tick + ticks.queue);
  const agents = useResource<Agent[]>("cb.agents", active, key, tick + ticks.agents);
  const pulse = useResource<Overview>("cb.pulse", active, key, tick + ticks.pulse);
  const channels = useResource<Channel[]>("cb.channels", active, key, tick + chatTick);
  const needDirectory = active && (route?.kind === "chat-new" || route?.kind === "chat-new-dm" || (tab === "chat" && route === null));
  const directory = useResource<Directory>("cb.directory", needDirectory, key, 0);
  const needTasks = active && (tab === "tasks" || route?.kind === "projects" || route?.kind === "new-task");
  const needProjects =
    active && (tab === "tasks" || tab === "more" || route?.kind === "projects" || route?.kind === "memory" || route?.kind === "chat-new" || route?.kind === "new-task" || route?.kind === "task" || route?.kind === "provision");
  const needMessages = active && (tab === "more" || route?.kind === "messages");
  const needApprovals = active && (tab === "pulse" || tab === "more" || route?.kind === "approvals");
  const needHosts = active && route?.kind === "hosts";
  const canAdmin = (session?.role === "owner" || session?.role === "admin") && !session?.previewManager;
  const needInvites = active && route?.kind === "invites" && canAdmin;

  const needReminders = active && (tab === "pulse" || tab === "more") && route === null;
  const reminders = useResource<Reminder[]>("cb.reminders", needReminders, key, tick + reminderTick);

  const allTasks = useResource<{ items: Task[] } | Task[]>("cb.tasks", needTasks, key, tick + ticks.tasks);
  const projects = useResource<Project[]>("cb.projects", needProjects, key, tick + ticks.projects);
  const messages = useResource<{ items: Message[] } | Message[]>("cb.messages", needMessages, key, tick + ticks.messages);
  const approvals = useResource<Approval[]>("cb.approvals", needApprovals, key, tick + ticks.approvals);
  const hosts = useResource<Host[]>("cb.hosts", needHosts, key, tick + ticks.hosts);
  const invites = useResource<WorkspaceInvite[]>("cb.invites", needInvites, key, tick + ticks.invites);

  const { toast, dismiss: dismissToast } = useIncomingToast(
    Array.isArray(channels.data) ? channels.data : null,
    signedIn && session?.workspaceId ? session.workspaceId : null,
    session?.me?.id ?? null,
    route?.kind === "thread" ? route.channelId : null,
  );

  const { refresh } = sess;
  const { viewers, onViewing } = useViewers(session?.signedIn ? (session.me?.id ?? null) : null);
  const { connected } = useRealtime({
    signedIn,
    onResync: () => {
      void refresh();
      bump();
    },
    onEvents: bumpDomains,
    onChannelEvents: bumpChat,
    onViewing,
    onTyping: (e) => setTypingEvent({ seq: ++typingSeq.current, ...e }),
    onReminderDue: bumpReminders,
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
  const channelList = Array.isArray(channels.data) ? channels.data : [];
  const unreadTotal = totalUnread(channelList);
  const agentInfo = agentInfoMap(agentList, directory.data);
  const presence = presenceMap(directory.data);
  const me = session?.me ?? null;
  const hostList = Array.isArray(hosts.data) ? hosts.data : [];
  const inviteList = Array.isArray(invites.data) ? invites.data : [];

  const current = session?.signedIn ? session.workspaces.find((w) => w.id === session.workspaceId) : undefined;
  const showWorkspaceChrome = !!(session?.signedIn && session.workspaceId && !switching);
  const writable = canReview(session?.role, session?.previewManager);
  // Reminders are personal: a viewer may set them, Preview as Manager may not.
  const canRemind = !!session?.role && !session?.previewManager;
  const reminderList = Array.isArray(reminders.data) ? reminders.data : [];
  const remindersBlock =
    reminderList.length > 0 ? (
      <Section title="Reminders" aside={reminderList.length}>
        <RemindersList reminders={reminderList} canAct={canRemind} onChanged={reminders.reload} />
      </Section>
    ) : null;

  const navTabs: { id: Tab; label: string; count?: number }[] = [
    { id: "pulse", label: "Pulse" },
    { id: "tasks", label: "Tasks", count: allTasks.data ? allTaskList.length : queue.data && queueList.length > 0 ? queueList.length : undefined },
    { id: "chat", label: "Chat", count: unreadTotal > 0 ? unreadTotal : undefined },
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
    body = (
      <SignIn
        servers={session.servers ?? { local: DEFAULT_SERVER, hosted: null, current: null }}
        onSignIn={sess.signIn}
        onJoinInvite={async (input) => {
          await sess.joinInvite(input);
          setPostJoinPrompt(true);
        }}
      />
    );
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
  } else if (route?.kind === "thread") {
    const channel = channelList.find((c) => c.id === route.channelId) ?? (threadSeed?.id === route.channelId ? threadSeed : null);
    body = channel ? (
      <ThreadView
        channel={channel}
        me={me}
        writable={writable}
        agents={agentList}
        canRemind={canRemind}
        typing={typingEvent}
        viewers={viewers.get(route.channelId)}
        prefill={askPrefill ?? undefined}
        chatTick={chatTick}
        onBack={() => {
          setRoute(null);
          setAskPrefill(null);
          channels.reload();
        }}
        onRead={channels.reload}
        connected={connected}
      />
    ) : channels.error ? (
      <div className="space-y-2.5">
        <SubHeader title="Conversation" onBack={() => setRoute(null)} />
        <ErrorBox error={channels.error} onRetry={channels.reload} />
      </div>
    ) : (
      <div className="space-y-2.5">
        <SubHeader title="Conversation" onBack={() => setRoute(null)} />
        <div className="panel-card rounded-xl p-3">
          <Loading label="Loading conversation" />
        </div>
      </div>
    );
  } else if (route?.kind === "chat-new") {
    body = (
      <NewChannelView
        directory={directory.data}
        directoryError={directory.error}
        projects={projectList}
        meId={me?.id ?? null}
        onBack={() => setRoute(null)}
        onCreated={(channel) => {
          setThreadSeed(channel);
          setRoute({ kind: "thread", channelId: channel.id });
          channels.reload();
        }}
      />
    );
  } else if (route?.kind === "chat-new-dm") {
    body = (
      <NewDmView
        directory={directory.data}
        directoryError={directory.error}
        meId={me?.id ?? null}
        onBack={() => setRoute(null)}
        onOpened={(channel) => {
          setThreadSeed(channel);
          setRoute({ kind: "thread", channelId: channel.id });
          channels.reload();
        }}
      />
    );
  } else if (route?.kind === "projects") {
    body = (
      <div className="min-w-0 space-y-2.5">
        <SubHeader title="Projects" onBack={() => setRoute(null)} />
        {projects.error ? (
          <ErrorBox error={projects.error} onRetry={projects.reload} />
        ) : projects.data ? (
          <ProjectsView
            projects={projectList}
            tasks={allTaskList}
            agents={agentList}
            writable={writable}
            onSelectProject={(projectId) => {
              setProjectFilter(projectId);
              setRoute(null);
              setTab("tasks");
            }}
            onNewProject={() => setRoute({ kind: "new-project" })}
            onProvisionProject={(projectId) => setRoute({ kind: "provision", projectId })}
            onOpenMemory={(projectId) => setRoute({ kind: "memory", projectId })}
          />
        ) : (
          <div className="panel-card rounded-xl p-3">
            <Loading label="Loading projects" />
          </div>
        )}
      </div>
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
        onAskInChat={(text) => {
          setAskPrefill(text);
          setRoute({ kind: "ask-pick" });
        }}
      />
    );
  } else if (route?.kind === "ask-pick") {
    body = (
      <div className="min-w-0 space-y-2.5">
        <SubHeader
          title="Ask in chat"
          onBack={() => {
            setAskPrefill(null);
            setRoute(null);
          }}
        />
        <Section title="Where to ask">
          {channels.data ? (
            channelList.length > 0 ? (
              <ul className="min-w-0 space-y-1.5">
                {channelList.map((c) => (
                  <li key={c.id} className="min-w-0">
                    <button
                      type="button"
                      onClick={() => {
                        setThreadSeed(null);
                        setRoute({ kind: "thread", channelId: c.id });
                      }}
                      className="panel-row flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] text-ink"
                    >
                      <span className="min-w-0 flex-1 truncate">{channelTitle(c)}</span>
                      <span className="shrink-0 text-[10px] text-faint">{c.kind === "channel" ? "channel" : c.kind === "group" ? "group" : "DM"}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[11px] text-muted">No conversations yet.</p>
            )
          ) : channels.error ? (
            <ErrorBox error={channels.error} onRetry={channels.reload} />
          ) : (
            <Loading label="Loading conversations" />
          )}
        </Section>
      </div>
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
          setRoute({ kind: "projects" });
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
  } else if (route?.kind === "connect-agent") {
    body = (
      <RegisterAgentView
        agents={agentList}
        displayName={me?.displayName}
        serverUrl={session.servers?.current ?? DEFAULT_SERVER}
        role={session.role}
        previewManager={session.previewManager}
        onBack={() => setRoute(null)}
        onRegistered={bump}
      />
    );
  } else if (route?.kind === "hosts") {
    body = (
      <HostRunnersView
        hosts={hostList}
        error={hosts.error}
        role={session.role}
        previewManager={session.previewManager}
        serverUrl={session.servers?.current ?? DEFAULT_SERVER}
        onBack={() => setRoute(null)}
        onRetry={hosts.reload}
        onChanged={bump}
      />
    );
  } else if (route?.kind === "invites") {
    body = (
      <InvitesView
        invites={inviteList}
        error={invites.error}
        role={session.role}
        workspaceName={current?.name ?? "Workspace"}
        serverUrl={session.servers?.current ?? DEFAULT_SERVER}
        onBack={() => setRoute(null)}
        onRetry={invites.reload}
        onChanged={invites.reload}
      />
    );
  } else if (route?.kind === "profile") {
    body = (
      <ProfileAvatarView
        displayName={me?.displayName ?? "You"}
        avatar={me?.avatar}
        previewManager={session.previewManager}
        onSelect={async (avatar) => {
          await sess.updateProfile({ avatar });
          bump();
        }}
        onBack={() => setRoute(null)}
      />
    );
  } else if (route?.kind === "account-security") {
    body = <AccountSecurityView previewManager={session.previewManager} onBack={() => setRoute(null)} onSignOutAll={async () => { await sess.signOutAll(); setRoute(null); }} />;
  } else if (route?.kind === "join-invite") {
    body = (
      <JoinInviteView
        onBack={() => setRoute(null)}
        onJoin={async (token) => {
          await sess.joinInvite({ token, mode: "accept" });
          setPostJoinPrompt(true);
          setRoute(null);
          setTab("pulse");
        }}
      />
    );
  } else if (route?.kind === "memory") {
    body = (
      <MemoryView
        projects={projectList}
        agents={agentList}
        role={session.role}
        previewManager={session.previewManager}
        initialProjectId={route.projectId}
        refreshKey={tick + ticks.context + ticks.projects}
        onBack={() => setRoute(null)}
        onChanged={bump}
      />
    );
  } else if (route?.kind === "activity") {
    body = (
      <ActivityView
        agents={agentList}
        refreshKey={tick + Object.values(ticks).reduce((a, b) => a + b, 0)}
        onBack={() => setRoute(null)}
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
  } else if (tab === "chat") {
    body = (
      <ChatView
        channels={channelList}
        error={channels.error}
        loaded={channels.data !== null}
        agents={agentInfo}
        presence={presence}
        viewers={viewers}
        writable={writable}
        onOpen={(channelId) => {
          setThreadSeed(null);
          setRoute({ kind: "thread", channelId });
        }}
        onNewChannel={() => setRoute({ kind: "chat-new" })}
        onNewDm={() => setRoute({ kind: "chat-new-dm" })}
        onRetry={channels.reload}
      />
    );
  } else if (tab === "more") {
    body = (
      <MoreView
        projectCount={projects.data ? projectList.length : undefined}
        onOpenProjects={() => setRoute({ kind: "projects" })}
        onOpenMemory={() => setRoute({ kind: "memory" })}
        onOpenActivity={() => setRoute({ kind: "activity" })}
        messageCount={messages.data ? messageList.length : undefined}
        pendingApprovals={approvalList.length}
        role={session.role}
        me={me}
        previewManager={session.previewManager}
        multiWorkspace={session.workspaces.length > 1}
        reminders={remindersBlock}
        onOpenMessages={() => setRoute({ kind: "messages" })}
        onOpenApprovals={() => setRoute({ kind: "approvals" })}
        onOpenConnectAgent={writable ? () => setRoute({ kind: "connect-agent" }) : undefined}
        onOpenHosts={() => setRoute({ kind: "hosts" })}
        onOpenInvites={canAdmin ? () => setRoute({ kind: "invites" }) : undefined}
        onOpenJoinInvite={() => setRoute({ kind: "join-invite" })}
        onOpenProfile={() => setRoute({ kind: "profile" })}
        onOpenAccountSecurity={() => setRoute({ kind: "account-security" })}
        onTogglePreview={(on) => void sess.setPreview(on)}
        onSwitchWorkspace={() => setSwitching(true)}
        onSignOut={() => void sess.signOut()}
      />
    );
  } else {
    body = (
      <>
        {postJoinPrompt && writable && (
          <div
            className="panel-card min-w-0 space-y-2 rounded-xl border border-accent/40 p-2.5"
            role="region"
            aria-label="Connect your agent after joining"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-[11.5px] font-semibold text-ink">Welcome to {current?.name ?? "the workspace"}</p>
                <p className="mt-0.5 text-[10.5px] text-muted">
                  Next step: register your personal agent to run tasks and reply in channels.
                </p>
              </div>
              <SmallButton
                aria-label="Dismiss agent onboarding"
                onClick={() => setPostJoinPrompt(false)}
              >
                Dismiss
              </SmallButton>
            </div>
            <SmallButton
              variant="primary"
              onClick={() => {
                setPostJoinPrompt(false);
                setRoute({ kind: "connect-agent" });
              }}
            >
              Connect my agent
            </SmallButton>
          </div>
        )}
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
        {remindersBlock}
        <Section title="Needs review" aside={queue.data ? queueList.length : undefined}>
          {queue.error ? (
            <ErrorBox error={queue.error} onRetry={queue.reload} />
          ) : queue.data ? (
            <NeedsReview
              tasks={queueList}
              agents={agentList}
              role={session.role}
              previewManager={session.previewManager}
              canRemind={canRemind}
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
            <LiveAgents
              agents={agentList}
              onConnectAgent={writable ? () => setRoute({ kind: "connect-agent" }) : undefined}
            />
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

  // An open conversation fills the panel height: only its message list scrolls, so the composer is always in view.
  const inThread = route?.kind === "thread" && showWorkspaceChrome;

  return (
    <div
      data-testid="panel-root"
      className={`panel-shell w-full min-w-0 max-w-full overflow-x-hidden text-xs ${inThread ? "flex h-dvh flex-col overflow-y-hidden p-2" : "min-h-screen p-2.5"}`}
    >
      {toast && (
        <IncomingToast
          toast={toast}
          onDismiss={dismissToast}
          onOpen={() => {
            setThreadSeed(null);
            setTab("chat");
            setRoute({ kind: "thread", channelId: toast.channelId });
            dismissToast();
          }}
        />
      )}
      <div className={inThread ? "flex min-h-0 min-w-0 flex-1 flex-col" : "min-w-0 space-y-2.5"}>
        {!inThread && (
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
        )}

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
                  className={`flex min-w-0 cursor-pointer items-center justify-center gap-1 rounded-lg px-1 py-1.5 text-[11px] font-medium transition-colors ${
                    isSelected
                      ? "border border-accent/35 bg-accent/18 text-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.14)]"
                      : "border border-transparent text-muted hover:bg-surface2 hover:text-ink"
                  }`}
                >
                  <span className="truncate">{t.label}</span>
                  {t.count !== undefined && (
                    <span
                      className={`shrink-0 text-[9.5px] tabular-nums ${
                        t.id === "chat" ? "font-semibold text-ink" : "hidden text-faint min-[290px]:inline"
                      }`}
                    >
                      {t.count}
                    </span>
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
