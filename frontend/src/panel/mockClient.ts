import { isBlocking } from "../components/ci";
import { mockActivity, mockAgents, mockApprovals, mockDecisions, mockHosts, mockMemory, mockMessages, mockProjects, mockTaskDetail, mockTasks } from "../mock/data";
import type { Agent, Decision, MemoryEntry, Overview, Project, Task, WorkspaceInvite } from "../types/api";
import { toolKeyOf } from "../lib/tools";
import { handleOfName, newIdempotencyKey, type Channel, type ChannelMessage, type Directory, type Mention, type MessagesPage, type Participant, type Reaction, type Reminder, type Scheduled, type Snippet } from "./chatTypes";
import { PanelError, type Session } from "./client";

/** Canned answers for every worker handler, so the panel can be developed in a plain browser (`VITE_MOCK=1`). */
const WS = "11111111-1111-4111-8111-111111111111";
let session: Session = {
  signedIn: true,
  role: "member",
  workspaces: [{ id: WS, name: "Acme Platform Team", role: "member" }],
  workspaceId: WS,
  previewManager: false,
  keyring: "os-keyring",
  me: { id: "u-1", displayName: "Demo Lead" },
};

// ---- chat demo state (kept in memory for the life of the page) ----
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const ME: Participant = { kind: "user", id: "u-1", name: "Demo Lead", avatar: null };
const PRIYA: Participant = { kind: "user", id: "u-2", name: "Priya Nair", avatar: "hero:crimson-visor" };
const MARCO: Participant = { kind: "user", id: "u-3", name: "Marco Rossi", avatar: "hero:star-shield" };
const ALPHA: Participant = { kind: "agent", id: "a-alpha", name: "alpha" };

const directory = (): Directory => ({
  users: [
    { id: ME.id, display_name: ME.name, handle: handleOfName(ME.name), role: "owner", avatar: ME.avatar ?? null, online: true, last_seen_at: ago(0) },
    { id: PRIYA.id, display_name: PRIYA.name, handle: handleOfName(PRIYA.name), role: "admin", avatar: PRIYA.avatar ?? null, online: true, last_seen_at: ago(0) },
    { id: MARCO.id, display_name: MARCO.name, handle: handleOfName(MARCO.name), role: "member", avatar: MARCO.avatar ?? null, online: false, last_seen_at: ago(25) },
  ],
  agents: mockAgents.map((a) => ({
    id: a.id,
    name: a.name,
    handle: a.name,
    tool: toolKeyOf(a),
    status: a.status,
    online: a.status !== "offline",
    last_seen_at: a.status === "offline" ? ago(190) : ago(0),
  })),
});

const chans: Channel[] = [];
const chatMessages = new Map<string, ChannelMessage[]>();
const readAt = new Map<string, number>();
const sentKeys = new Map<string, ChannelMessage>();
const reminderStore: Reminder[] = [];
/** message id -> reactions in first-use order; `by` holds display names (the signed-in mock user is ME.name). */
const reactionStore = new Map<string, { emoji: string; by: string[] }[]>();
const inviteStore: WorkspaceInvite[] = [];
const memoryStore: MemoryEntry[] = [...mockMemory];
const decisionStore: Decision[] = [...mockDecisions];
const reactionsFor = (messageId: string): Reaction[] =>
  (reactionStore.get(messageId) ?? []).map((r) => ({ emoji: r.emoji, count: r.by.length, reacted_by_me: r.by.includes(ME.name), by: r.by.slice(0, 10) }));
const scheduledStore: Scheduled[] = [];

function seedChannel(c: Partial<Channel> & Pick<Channel, "id" | "kind">, msgs: [Participant, string, number, Mention[]?][], read: number): void {
  const list: ChannelMessage[] = msgs.map(([sender, text, minAgo, mentions], i) => ({
    id: `${c.id}-m${i + 1}`,
    channel_id: c.id,
    sender,
    text,
    mentions: mentions ?? [],
    in_reply_to_id: null,
    reply_to: null,
    created_at: ago(minAgo),
  }));
  chans.push({
    workspace_id: WS,
    project_id: null,
    name: null,
    description: null,
    created_at: ago(60 * 24 * 5),
    member_count: 3,
    members: [],
    dm_peer: null,
    unread_count: 0,
    unread_mentions: 0,
    last_message: null,
    last_activity_at: ago(0),
    ...c,
  });
  chatMessages.set(c.id, list);
  readAt.set(c.id, Date.now() - read * 60_000);
}

seedChannel({ id: "ch-general", kind: "channel", name: "general", description: "Everyone, everything", member_count: 3 }, [
  [PRIYA, "Morning all. Staging deploy is at 3pm.", 190],
  [MARCO, "I will freeze the billing branch at 2:30.", 184],
  [ALPHA, "Invoice endpoints are green on CI.", 20],
  [PRIYA, "@demo-lead can you review the portal PR before the deploy?", 9, [{ kind: "user", id: ME.id, name: ME.name }]],
  [PRIYA, "Also @channel please update your task status.", 8, [{ kind: "all", id: null, name: "channel" }]],
], 30);
seedChannel(
  { id: "ch-backend", kind: "group", name: "backend-team", description: "API work", member_count: 3, members: [ME, PRIYA, ALPHA] },
  [
    [ME, "Plan: schema first, endpoints second.", 300],
    [ALPHA, "Schema migration is ready for review.", 250],
  ],
  200,
);
seedChannel({ id: "ch-dm-priya", kind: "dm", member_count: 2, dm_peer: PRIYA, members: [ME, PRIYA] }, [[PRIYA, "Do you have 5 minutes for the roadmap?", 4]], 60);
seedChannel({ id: "ch-dm-alpha", kind: "dm", member_count: 2, dm_peer: ALPHA, members: [ME, ALPHA] }, [
  [ME, "Add retries to the webhook sender.", 100],
  [ALPHA, "Done. Retries use exponential backoff, 5 attempts.", 95],
], 90);
reactionStore.set("ch-dm-alpha-m2", [{ emoji: "👍", by: [ME.name, PRIYA.name] }, { emoji: "🎉", by: [MARCO.name] }]);
reactionStore.set("ch-dm-priya-m1", [{ emoji: "👀", by: [MARCO.name] }]);

function resolveMentions(text: string): Mention[] {
  const dir = directory();
  const out: Mention[] = [];
  for (const m of text.matchAll(/(^|\s)@([A-Za-z0-9._-]+)/g)) {
    const h = m[2].toLowerCase();
    if (h === "channel" || h === "everyone") out.push({ kind: "all", id: null, name: h });
    const u = dir.users.find((x) => x.handle === h);
    if (u) out.push({ kind: "user", id: u.id, name: u.display_name });
    const a = dir.agents.find((x) => x.handle.toLowerCase() === h);
    if (a) out.push({ kind: "agent", id: a.id, name: a.name });
  }
  return out;
}

function view(c: Channel): Channel {
  const msgs = chatMessages.get(c.id) ?? [];
  const since = readAt.get(c.id) ?? 0;
  const unread = msgs.filter((m) => !(m.sender.kind === "user" && m.sender.id === ME.id) && Date.parse(m.created_at) > since);
  const mentions = unread.filter((m) => c.kind === "dm" || m.mentions.some((x) => x.kind === "all" || x.id === ME.id));
  const last = msgs[msgs.length - 1];
  return {
    ...c,
    unread_count: unread.length,
    unread_mentions: mentions.length,
    last_message: last ? { id: last.id, created_at: last.created_at, sender: last.sender, preview: last.text.slice(0, 120) } : null,
    last_activity_at: last?.created_at ?? c.created_at,
  };
}

function needWrite(verb: string): void {
  if (session.role === "viewer" || session.role === null) throw new PanelError("forbidden", `Your role cannot ${verb}`);
  if (session.previewManager) throw new PanelError("preview_active", `Turn off Preview as Manager to ${verb}`);
}
const findChannel = (id: unknown): Channel => {
  const c = chans.find((x) => x.id === id);
  if (!c) throw new PanelError("not_found", "Conversation not found");
  return c;
};

const pulse = (): Overview => {
  const by: Record<string, number> = {};
  mockTasks.forEach((t) => (by[t.status] = (by[t.status] ?? 0) + 1));
  return {
    agents: { total: mockAgents.length, online: 0, busy: 0, idle: 0, error: 0, offline: 0 },
    active_projects: mockProjects.length,
    tasks_by_status: by,
    running_tasks: by.running ?? 0,
    pending_approvals: mockApprovals.filter((a) => a.status === "pending").length,
    running_workflows: 0,
    messages_last_24h: mockMessages.length,
  };
};

const withProjectName = (t: Task) => ({
  ...t,
  project_name: mockProjects.find((p) => p.id === t.project_id)?.name ?? null,
});

const delay = () => new Promise((r) => setTimeout(r, 80));

export const mockClient = {
  /** Demo only: Priya keeps the "Priya" DM open, so the purple "In chat" status can be seen without ORCA. */
  subscribeEvents(handler: (event: unknown) => void): () => void {
    const send = () =>
      handler({ kind: "channel.viewing", resource_type: "channel", resource_id: "ch-dm-priya", data: { actor: { kind: "user", id: PRIYA.id, name: PRIYA.name }, state: "viewing" } });
    const first = setTimeout(send, 300);
    const timer = setInterval(send, 20_000);
    // Demo: a teammate posts in #general a few seconds in, so the incoming-message popup can be seen.
    const incoming = setTimeout(() => {
      const list = chatMessages.get("ch-general") ?? [];
      list.push({
        id: `ch-general-m${Date.now()}`,
        channel_id: "ch-general",
        sender: MARCO,
        text: "Heads up: the staging deploy is green, ship it when ready.",
        mentions: [],
        in_reply_to_id: null,
        reply_to: null,
        created_at: new Date().toISOString(),
      });
      chatMessages.set("ch-general", list);
      handler({ kind: "channel.message_posted", resource_type: "channel", resource_id: "ch-general", data: {} });
    }, 8_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      clearTimeout(incoming);
    };
  },
  async request(name: string, input?: unknown): Promise<unknown> {
    await delay();
    switch (name) {
      case "cb.ping":
        return { ok: true, signedIn: session.signedIn };
      case "cb.session":
        return session;
      case "cb.login":
      case "cb.signup":
        return (session = { ...session, signedIn: true });
      case "cb.authConfig":
        return { signup_enabled: true, invite_code_required: false, unknown: false };
      case "cb.logout":
        return (session = { ...session, signedIn: false, role: null, workspaces: [], workspaceId: null });
      case "cb.changePassword":
        return { ok: true };
      case "cb.logoutAll":
        return (session = { ...session, signedIn: false, role: null, workspaces: [], workspaceId: null });
      case "cb.setWorkspace":
        return (session = { ...session, workspaceId: (input as { workspaceId: string }).workspaceId });
      case "cb.queue":
        return {
          items: mockTasks.filter((t) => t.status === "submitted" || t.status === "reviewing").map(withProjectName),
          next_cursor: null,
        };
      case "cb.tasks": {
        const pid = (input as { projectId?: string } | undefined)?.projectId;
        const items = (pid ? mockTasks.filter((t) => t.project_id === pid) : mockTasks).map(withProjectName);
        return { items, next_cursor: null };
      }
      case "cb.task": {
        const id = (input as { taskId: string }).taskId;
        const detail = mockTaskDetail(id);
        if (!detail) throw new PanelError("not_found", "Task not found");
        return detail;
      }
      case "cb.projects":
        return mockProjects;
      case "cb.hosts":
        return mockHosts;
      case "cb.registerHost": {
        const b = input as { name: string };
        const h = {
          id: `h-${Date.now()}`,
          workspace_id: WS,
          owner_id: "u-1",
          name: b.name,
          status: "offline" as const,
          installed_executors: [],
          configured_project_ids: [],
          runner_version: null,
          last_seen_at: null,
          created_at: new Date().toISOString(),
        };
        mockHosts.unshift(h);
        return { host: h, token: "cbht_demo_host_token_not_real" };
      }
      case "cb.revokeHost": {
        const { hostId } = input as { hostId: string };
        const h = mockHosts.find((x) => x.id === hostId);
        if (!h) throw new PanelError("not_found", "Host not found");
        h.status = "revoked";
        return h;
      }
      case "cb.createProject": {
        const b = input as { name: string; description?: string; repositoryUrl?: string; orchestratorAgentId?: string };
        const p: Project = {
          id: `p-${Date.now()}`,
          workspace_id: WS,
          name: b.name,
          description: b.description ?? null,
          repository_url: b.repositoryUrl ?? null,
          orchestrator_agent_id: b.orchestratorAgentId ?? null,
          status: "active",
          created_at: new Date().toISOString(),
        };
        mockProjects.unshift(p);
        return p;
      }
      case "cb.provisionProjectAgents": {
        const b = input as { projectId: string; orchestratorAgentId: string };
        const p = mockProjects.find((x) => x.id === b.projectId) ?? mockProjects[0];
        if (p) p.orchestrator_agent_id = b.orchestratorAgentId;
        return { project: p, provisioned: [] };
      }
      case "cb.context":
        return { repo: "Acme Platform Team", branch: "feat/invoice-endpoints" };
      case "cb.agents":
        return mockAgents;
      case "cb.pulse":
        return pulse();
      case "cb.decisions":
        return [];
      case "cb.messages":
        return { items: mockMessages, next_cursor: null };
      case "cb.approvals":
        return mockApprovals.filter((a) => a.status === "pending");
      case "cb.createTask": {
        const b = input as {
          projectId: string;
          title: string;
          description?: string;
          priority?: Task["priority"];
          assignedAgentId?: string;
          acceptanceCriteria?: string[];
        };
        const now = new Date().toISOString();
        const created: Task = {
          id: `t-${Date.now()}`,
          project_id: b.projectId,
          created_by_agent_id: null,
          created_by_user_id: "u-1",
          assigned_agent_id: b.assignedAgentId ?? null,
          parent_task_id: null,
          title: b.title,
          description: b.description ?? "",
          acceptance_criteria: b.acceptanceCriteria ?? [],
          priority: b.priority ?? "normal",
          status: b.assignedAgentId ? "assigned" : "pending",
          retry_count: 0,
          max_retries: 2,
          timeout_seconds: 1800,
          max_turns: 20,
          max_budget_usd: null,
          dependencies: [],
          created_at: now,
          updated_at: now,
          started_at: null,
          completed_at: null,
        };
        mockTasks.unshift(created);
        return created;
      }
      case "cb.retryTask": {
        const id = (input as { taskId: string }).taskId;
        const t = mockTasks.find((x) => x.id === id);
        if (!t) throw new PanelError("action_failed", "Task not found");
        t.status = t.assigned_agent_id ? "assigned" : "pending";
        return t;
      }
      case "cb.decideApproval": {
        const { approvalId, decision } = input as { approvalId: string; decision: "approve" | "reject" };
        const a = mockApprovals.find((x) => x.id === approvalId);
        if (!a) throw new PanelError("action_failed", "Approval not found");
        a.status = decision === "approve" ? "approved" : "rejected";
        return a;
      }
      case "cb.review": {
        const i = input as { taskId: string; action: string; reason?: string; override?: boolean };
        const t = mockTasks.find((x) => x.id === i.taskId);
        if (!t) throw new PanelError("action_failed", "Task not found");
        if (i.action === "reject" && !i.reason) throw new PanelError("action_failed", "A reason is required");
        if (i.action === "approve" && isBlocking(t.ci_status) && !(i.override && i.reason)) {
          throw new PanelError("action_failed", "CI gate blocks this approval; override with a reason");
        }
        t.status = i.action === "approve" ? "completed" : "assigned";
        return t;
      }
      case "cb.channels":
        return chans.map(view).sort((a, b) => Date.parse(b.last_activity_at) - Date.parse(a.last_activity_at));
      case "cb.directory":
        return directory();
      case "cb.channelMessages": {
        const { channelId, cursor } = input as { channelId: string; cursor?: string };
        findChannel(channelId);
        const all = [...(chatMessages.get(channelId) ?? [])].reverse(); // newest first
        const start = cursor ? Number(cursor) || 0 : 0;
        const items = all.slice(start, start + 30).map((m) => ({ ...m, reactions: reactionsFor(m.id) }));
        const next = start + 30 < all.length ? String(start + 30) : null;
        const page: MessagesPage = {
          items,
          next_cursor: next,
          directory: directory(),
          readers: [{ kind: "user", id: PRIYA.id, name: PRIYA.name, last_read_at: ago(1) }],
        };
        return page;
      }
      case "cb.sendChannelMessage": {
        needWrite("send messages");
        const b = input as { channelId: string; text: string; inReplyToId?: string; idempotencyKey: string; snippet?: Snippet };
        const c = findChannel(b.channelId);
        const dup = sentKeys.get(`${b.channelId}:${b.idempotencyKey}`);
        if (dup) return dup;
        const list = chatMessages.get(c.id) ?? [];
        const parent = b.inReplyToId ? list.find((m) => m.id === b.inReplyToId) : undefined;
        const msg: ChannelMessage = {
          id: `${c.id}-m${Date.now()}-${list.length}`,
          channel_id: c.id,
          sender: ME,
          text: b.text,
          mentions: resolveMentions(b.text),
          in_reply_to_id: parent?.id ?? null,
          reply_to: parent ? { id: parent.id, sender_name: parent.sender.name, preview: parent.text.slice(0, 80) } : null,
          created_at: new Date().toISOString(),
          snippet: b.snippet ?? null,
        };
        list.push(msg);
        chatMessages.set(c.id, list);
        sentKeys.set(`${b.channelId}:${b.idempotencyKey}`, msg);
        return msg;
      }
      case "cb.setViewing":
        return { ok: true }; // read-level: allowed for every role, including viewers and Preview as Manager
      case "cb.setTyping":
        needWrite("show typing");
        return { ok: true };
      case "cb.reactToMessage": {
        needWrite("react to messages");
        const b = input as { channelId: string; messageId: string; emoji: string; on: boolean };
        findChannel(b.channelId);
        if (!(chatMessages.get(b.channelId) ?? []).some((m) => m.id === b.messageId)) throw new PanelError("not_found", "Message not found");
        const list = reactionStore.get(b.messageId) ?? [];
        const row = list.find((r) => r.emoji === b.emoji);
        if (b.on) {
          if (row) {
            if (!row.by.includes(ME.name)) row.by.push(ME.name);
          } else list.push({ emoji: b.emoji, by: [ME.name] });
        } else if (row) {
          row.by = row.by.filter((n) => n !== ME.name);
          if (row.by.length === 0) list.splice(list.indexOf(row), 1);
        }
        reactionStore.set(b.messageId, list);
        return reactionsFor(b.messageId);
      }
      case "cb.editMessage": {
        needWrite("edit messages");
        const b = input as { channelId: string; messageId: string; text: string };
        const m = (chatMessages.get(findChannel(b.channelId).id) ?? []).find((x) => x.id === b.messageId);
        if (!m || m.deleted) throw new PanelError("not_found", "Message not found");
        if (m.sender.id !== ME.id) throw new PanelError("forbidden", "You can only edit your own messages");
        m.text = b.text;
        m.mentions = resolveMentions(b.text);
        m.edited_at = new Date().toISOString();
        return { ...m, reactions: reactionsFor(m.id) };
      }
      case "cb.deleteMessage": {
        needWrite("delete messages");
        const b = input as { channelId: string; messageId: string };
        const m = (chatMessages.get(findChannel(b.channelId).id) ?? []).find((x) => x.id === b.messageId);
        if (!m) throw new PanelError("not_found", "Message not found");
        if (m.sender.id !== ME.id) throw new PanelError("forbidden", "You can only delete your own messages");
        Object.assign(m, { text: "", snippet: null, mentions: [], pinned: null, deleted: true });
        reactionStore.delete(m.id);
        return { ok: true };
      }
      case "cb.pinMessage": {
        needWrite("pin messages");
        const b = input as { channelId: string; messageId: string; on: boolean };
        const list = chatMessages.get(findChannel(b.channelId).id) ?? [];
        const m = list.find((x) => x.id === b.messageId);
        if (!m || m.deleted) throw new PanelError("not_found", "Message not found");
        m.pinned = b.on ? { at: new Date().toISOString(), by: ME.name } : null;
        return { ...m, reactions: reactionsFor(m.id) };
      }
      case "cb.pinnedMessages": {
        const { channelId } = input as { channelId: string };
        return (chatMessages.get(findChannel(channelId).id) ?? [])
          .filter((m) => m.pinned && !m.deleted)
          .sort((a, b) => Date.parse(b.pinned!.at) - Date.parse(a.pinned!.at))
          .map((m) => ({ ...m, reactions: reactionsFor(m.id) }));
      }
      case "cb.openFile":
        return { opened: false, reason: "unavailable" };
      case "cb.createReminder": {
        if (session.previewManager) throw new PanelError("preview_active", "Turn off Preview as Manager to set reminders");
        const b = input as { resourceType: Reminder["resource_type"]; resourceId: string; channelId?: string; note?: string; remindAt: string };
        const r: Reminder = {
          id: `rem-${Date.now()}-${reminderStore.length}`,
          resource_type: b.resourceType,
          resource_id: b.resourceId,
          channel_id: b.channelId ?? null,
          note: b.note ?? null,
          remind_at: b.remindAt,
          status: "pending",
          fired_at: null,
          created_at: new Date().toISOString(),
        };
        reminderStore.push(r);
        return r;
      }
      case "cb.reminders": {
        const { status } = (input ?? {}) as { status?: string };
        const want = status ?? "active";
        return reminderStore
          .filter((r) => (want === "active" ? r.status !== "dismissed" : r.status === want))
          .sort((a, b) => Date.parse(a.remind_at) - Date.parse(b.remind_at));
      }
      case "cb.dismissReminder": {
        if (session.previewManager) throw new PanelError("preview_active", "Turn off Preview as Manager to dismiss reminders");
        const r = reminderStore.find((x) => x.id === (input as { id: string }).id);
        if (!r) throw new PanelError("not_found", "Reminder not found");
        r.status = "dismissed";
        return r;
      }
      case "cb.scheduleMessage": {
        needWrite("schedule messages");
        const b = input as { channelId: string; text: string; snippet?: Snippet; inReplyToId?: string; sendAt: string };
        findChannel(b.channelId);
        const x: Scheduled = {
          id: `sch-${Date.now()}-${scheduledStore.length}`,
          channel_id: b.channelId,
          text: b.text,
          snippet: b.snippet ?? null,
          in_reply_to_id: b.inReplyToId ?? null,
          send_at: b.sendAt,
          status: "pending",
          error: null,
          created_at: new Date().toISOString(),
          sent_at: null,
        };
        scheduledStore.push(x);
        return x;
      }
      case "cb.scheduledMessages": {
        const { channelId } = input as { channelId: string };
        return scheduledStore.filter((x) => x.channel_id === channelId && (x.status === "pending" || x.status === "failed"));
      }
      case "cb.cancelScheduledMessage": {
        needWrite("cancel scheduled messages");
        const x = scheduledStore.find((y) => y.id === (input as { id: string }).id);
        if (!x || x.status !== "pending") throw new PanelError("not_found", "Scheduled message not found");
        x.status = "cancelled";
        return x;
      }
      case "cb.markChannelRead": {
        const { channelId } = input as { channelId: string };
        findChannel(channelId);
        readAt.set(channelId, Date.now());
        return { channel_id: channelId, last_read_at: new Date().toISOString(), unread_count: 0 };
      }
      case "cb.createChannel": {
        needWrite("create channels");
        const b = input as { name: string; kind: "channel" | "group"; description?: string; projectId?: string; memberUserIds?: string[]; memberAgentIds?: string[] };
        if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(b.name)) throw new PanelError("invalid_params", "Use lowercase letters, numbers, - or _");
        if (chans.some((c) => c.kind !== "dm" && c.name === b.name)) throw new PanelError("conflict", "A channel with that name already exists");
        const dir = directory();
        const members: Participant[] = [
          ME,
          ...dir.users.filter((u) => b.memberUserIds?.includes(u.id)).map((u) => ({ kind: "user" as const, id: u.id, name: u.display_name })),
          ...dir.agents.filter((a) => b.memberAgentIds?.includes(a.id)).map((a) => ({ kind: "agent" as const, id: a.id, name: a.name })),
        ];
        const id = `ch-${newIdempotencyKey().slice(0, 8)}`;
        const created: Channel = {
          id,
          workspace_id: WS,
          project_id: b.projectId ?? null,
          name: b.name,
          kind: b.kind,
          description: b.description ?? null,
          created_at: new Date().toISOString(),
          member_count: members.length,
          members: b.kind === "group" ? members : [],
          dm_peer: null,
          unread_count: 0,
          unread_mentions: 0,
          last_message: null,
          last_activity_at: new Date().toISOString(),
        };
        chans.push(created);
        chatMessages.set(id, []);
        readAt.set(id, Date.now());
        return view(created);
      }
      case "cb.openDm": {
        needWrite("start direct messages");
        const b = input as { userId?: string; agentId?: string };
        const dir = directory();
        const peer: Participant | undefined = b.userId
          ? dir.users.filter((u) => u.id === b.userId).map((u) => ({ kind: "user" as const, id: u.id, name: u.display_name }))[0]
          : dir.agents.filter((a) => a.id === b.agentId).map((a) => ({ kind: "agent" as const, id: a.id, name: a.name }))[0];
        if (!peer || (peer.kind === "user" && peer.id === ME.id)) throw new PanelError("not_found", "Person not found");
        const existing = chans.find((c) => c.kind === "dm" && c.dm_peer?.id === peer.id && c.dm_peer.kind === peer.kind);
        if (existing) return view(existing);
        const id = `ch-dm-${peer.id}`;
        const created: Channel = {
          id,
          workspace_id: WS,
          project_id: null,
          name: null,
          kind: "dm",
          description: null,
          created_at: new Date().toISOString(),
          member_count: 2,
          members: [ME, peer],
          dm_peer: peer,
          unread_count: 0,
          unread_mentions: 0,
          last_message: null,
          last_activity_at: new Date().toISOString(),
        };
        chans.push(created);
        chatMessages.set(id, []);
        readAt.set(id, Date.now());
        return view(created);
      }
      case "cb.invites":
        return [...inviteStore];
      case "cb.createInvite": {
        const b = input as { role?: WorkspaceInvite["role"]; expiresInHours?: number; maxUses?: number | null; label?: string; allowedDomain?: string };
        const inv: WorkspaceInvite = {
          id: `inv-${Date.now()}`,
          workspace_id: WS,
          label: b.label ?? null,
          role: b.role ?? "member",
          allowed_domain: b.allowedDomain ?? null,
          token_prefix: "cbwi_demo_00",
          max_uses: b.maxUses ?? null,
          uses_count: 0,
          expires_at: new Date(Date.now() + (b.expiresInHours ?? 168) * 3_600_000).toISOString(),
          last_used_at: null,
          revoked_at: null,
          created_at: new Date().toISOString(),
          created_by_name: ME.name,
        };
        inviteStore.unshift(inv);
        return { invite: inv, token: "cbwi_demo_invite_token_not_real" };
      }
      case "cb.revokeInvite": {
        const idx = inviteStore.findIndex((x) => x.id === (input as { id: string }).id);
        if (idx >= 0) inviteStore[idx] = { ...inviteStore[idx], revoked_at: new Date().toISOString() };
        return undefined;
      }
      case "cb.previewInvite":
        return {
          workspace_name: "Acme Platform Team",
          role: "member",
          inviter_name: ME.name,
          allowed_domain: null,
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        };
      case "cb.joinInvite":
        return session;
      case "cb.registerAgent": {
        needWrite("register agents");
        const b = input as { name: string; role?: string; description?: string; commanderId?: string };
        const created: Agent = {
          id: `agent-${Date.now()}`,
          workspace_id: WS,
          name: b.name,
          role: b.role ?? "developer",
          description: b.description ?? null,
          capabilities: {},
          commander_id: b.commanderId ?? null,
          status: "offline",
          last_seen_at: null,
          runner_version: null,
          runner_health: {},
          current_task: null,
        };
        mockAgents.push(created);
        return { agent: created, token: `cbat_mock_${Date.now()}` };
      }
      case "cb.memorySearch": {
        const b = (input as { q?: string; projectId?: string; category?: string }) ?? {};
        const ql = (b.q ?? "").trim().toLowerCase();
        return memoryStore.filter((m) => {
          if (b.projectId && m.project_id !== b.projectId) return false;
          if (b.category && m.category !== b.category) return false;
          if (ql && !m.title.toLowerCase().includes(ql) && !m.content.toLowerCase().includes(ql)) return false;
          return true;
        });
      }
      case "cb.createMemory": {
        needWrite("save project memory");
        const b = input as { projectId: string; category: MemoryEntry["category"]; title: string; content: string };
        const entry: MemoryEntry = {
          id: `mem-${Date.now()}`,
          project_id: b.projectId,
          category: b.category,
          title: b.title,
          content: b.content,
          metadata: {},
          version: 1,
          is_current: true,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        memoryStore.unshift(entry);
        return entry;
      }
      case "cb.projectContext": {
        const { projectId } = input as { projectId: string };
        const p = mockProjects.find((x) => x.id === projectId) ?? mockProjects[0];
        return { project: p, sections: {}, approved_decisions: decisionStore.filter((d) => d.project_id === p.id && d.status === "approved"), task_counts: {} };
      }
      case "cb.projectDecisions": {
        const { projectId } = input as { projectId: string };
        return decisionStore.filter((d) => d.project_id === projectId);
      }
      case "cb.decideDecision": {
        needWrite("decide technical decisions");
        const b = input as { decisionId: string; decision: "approve" | "reject" };
        const d = decisionStore.find((x) => x.id === b.decisionId);
        if (d) d.status = b.decision === "approve" ? "approved" : "rejected";
        return d;
      }
      case "cb.activity": {
        const b = (input as { resourceType?: string; actionPrefix?: string }) ?? {};
        const items = mockActivity.filter((a) => {
          if (b.resourceType && a.resource_type !== b.resourceType) return false;
          if (b.actionPrefix && !a.action.startsWith(b.actionPrefix)) return false;
          return true;
        });
        return { items, next_cursor: null };
      }
      case "cb.setPreview":
        return (session = { ...session, previewManager: !!(input as { on: boolean }).on });
      case "cb.updateProfile": {
        if (session.previewManager) throw new PanelError("preview_active", "Turn off Preview as Manager to update your profile");
        const b = input as { avatar?: string | null; displayName?: string };
        const nextMe = session.me
          ? {
              ...session.me,
              ...(b.displayName ? { displayName: b.displayName } : {}),
              ...("avatar" in b ? { avatar: b.avatar ?? null } : {}),
            }
          : null;
        if (nextMe) {
          ME.avatar = nextMe.avatar ?? null;
          ME.name = nextMe.displayName;
        }
        session = { ...session, me: nextMe };
        return session;
      }
      default:
        throw new PanelError("unknown_method", `No mock for ${name}`);
    }
  },
};
