import { useCallback, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import ActorAvatar from "../components/ActorAvatar";
import AgentCredentialModal, { CodeSnippet } from "../components/AgentCredentialModal";
import HeroAvatarPicker from "../components/HeroAvatarPicker";
import { Button, CopyBox, ErrorState, Field, Input, LoadingRows, Modal, PageHeader, Panel, Select, StatusPill, Tag, Textarea, cx } from "../components/ui";
import { useAuth } from "../context/AuthContext";
import { useWorkspace } from "../context/WorkspaceContext";
import { useResource } from "../hooks/useResource";
import { useAgents, useProjects } from "../hooks/useWorkspaceData";
import { api, ApiError } from "../services/api";
import { normalizeCode } from "../lib/pairing";
import { hostHint, runnerSetupCommands } from "../lib/runnerSetup";
import { serverOrigin } from "../services/endpoints";
import type { Agent, Host, WorkspaceInvite } from "../types/api";

function RegisterAgent({ agents, onRegistered }: { agents: Agent[]; onRegistered: (name: string, token: string) => void }) {
  const { workspace } = useWorkspace();
  const [name, setName] = useState("");
  const [role, setRole] = useState("developer");
  const [caps, setCaps] = useState("");
  const [description, setDescription] = useState("");
  const [commander, setCommander] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const leads = agents.filter((a) => a.commander_id === null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const capabilities = Object.fromEntries(caps.split(",").map((c) => c.trim()).filter(Boolean).map((c) => [c, true]));
      const res = await api.registerAgent({ workspace_id: workspace.id, name, role, capabilities, ...(commander ? { commander_id: commander } : {}), ...(description.trim() ? { description: description.trim() } : {}) });
      onRegistered(res.agent.name, res.token);
      setName(""); setCaps(""); setDescription(""); setCommander("");
    } catch (err) {
      setError(err instanceof ApiError ? (err.code === "conflict" ? "An agent with that name already exists." : err.message) : "Could not register the agent");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2" aria-label="Register agent">
      <Field label="Agent name">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="alpha" required />}</Field>
      <Field label="Role">{(id) => <Input id={id} value={role} onChange={(e) => setRole(e.target.value)} required />}</Field>
      <div className="sm:col-span-2">
        <Field label="Commander" hint="The agent that directs this one. Leave empty if it leads its own unit.">
          {(id) => (
            <Select id={id} value={commander} onChange={(e) => setCommander(e.target.value)}>
              <option value="">None: leads its own unit</option>
              {leads.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </Select>
          )}
        </Field>
      </div>
      <div className="sm:col-span-2">
        <Field label="Capabilities" hint="Comma separated, e.g. python, react, testing">
          {(id) => <Input id={id} value={caps} onChange={(e) => setCaps(e.target.value)} placeholder="python, react, testing" />}
        </Field>
      </div>
      <div className="sm:col-span-2">
        <Field label="Description" hint="Optional: this agent's instructions, scope or environment.">
          {(id) => <Textarea id={id} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} placeholder="Owns the billing service; works only in the api/ folder." />}
        </Field>
      </div>
      {error && <p role="alert" className="text-sm text-bad sm:col-span-2">{error}</p>}
      <div className="flex justify-end border-t border-white/10 pt-3 sm:col-span-2">
        <Button type="submit" variant="primary" disabled={busy || !name.trim()}>Register agent</Button>
      </div>
    </form>
  );
}

function Credentials({
  agents,
  onToken,
  onDeleted,
  onChanged,
}: {
  agents: Agent[];
  onToken: (name: string, token: string) => void;
  onDeleted: () => void;
  onChanged: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ agent: Agent; kind: "rotate" | "revoke" | "delete" } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  async function changeCommander(agent: Agent, commanderId: string | null) {
    setError(null);
    setNotice(null);
    try {
      await api.setCommander(agent.id, commanderId);
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not change the commander");
    }
  }
  async function run() {
    if (!confirm) return;
    const { agent, kind } = confirm;
    setConfirm(null);
    setError(null);
    setNotice(null);
    try {
      if (kind === "rotate") {
        const res = await api.rotateAgent(agent.id);
        onToken(agent.name, res.token);
      } else if (kind === "revoke") {
        await api.revokeAgent(agent.id);
        setNotice(`${agent.name}'s credentials were revoked. It can no longer connect.`);
      } else {
        await api.deleteAgent(agent.id);
        onDeleted();
        setNotice(`${agent.name} was deleted.`);
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Action failed");
    }
  }
  const modalTitle =
    confirm?.kind === "rotate"
      ? "Rotate credential?"
      : confirm?.kind === "revoke"
        ? "Revoke credential?"
        : "Delete agent?";
  const modalAction =
    confirm?.kind === "rotate" ? "Rotate" : confirm?.kind === "revoke" ? "Revoke" : "Delete";

  return (
    <>
      {agents.length === 0 ? (
        <p className="text-sm text-muted">Register an agent above to manage its credentials.</p>
      ) : (
        <ul className="divide-y divide-white/10">
          {agents.map((a) => (
            <li key={a.id} className="liquid-row flex items-center justify-between gap-3 rounded-lg px-2 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-white/15 bg-white/[0.05] font-mono text-[11px] font-semibold text-accent" aria-hidden>
                  {a.name.slice(0, 2).toUpperCase()}
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-2.5">
                    <span className="font-display truncate text-sm font-medium text-ink">{a.name}</span>
                    <StatusPill status={a.status} />
                  </div>
                  <p className="truncate text-xs text-faint">{a.role}</p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Select
                  aria-label={`Commander of ${a.name}`}
                  className="h-8 w-44 py-1 text-xs"
                  value={a.commander_id ?? ""}
                  disabled={agents.some((o) => o.commander_id === a.id)}
                  title={agents.some((o) => o.commander_id === a.id) ? "This agent commands others; move them first" : undefined}
                  onChange={(e) => void changeCommander(a, e.target.value || null)}
                >
                  <option value="">Leads its own unit</option>
                  {agents.filter((o) => o.id !== a.id && o.commander_id === null).map((o) => <option key={o.id} value={o.id}>Under {o.name}</option>)}
                </Select>
                <Button size="sm" onClick={() => setConfirm({ agent: a, kind: "rotate" })}>Rotate</Button>
                <Button size="sm" variant="danger" onClick={() => setConfirm({ agent: a, kind: "revoke" })}>Revoke</Button>
                <Button size="sm" variant="danger" onClick={() => setConfirm({ agent: a, kind: "delete" })}>Delete</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {notice && <p role="status" className="mt-3 rounded-xl border border-ok/30 bg-ok/10 px-3.5 py-2 text-sm text-ok">{notice}</p>}
      {error && <p role="alert" className="mt-3 rounded-xl border border-bad/30 bg-bad/10 px-3.5 py-2 text-sm text-bad">{error}</p>}
      <Modal
        open={!!confirm}
        title={modalTitle}
        onClose={() => setConfirm(null)}
        footer={
          <>
            <Button onClick={() => setConfirm(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => void run()}>{modalAction}</Button>
          </>
        }
      >
        <p className="text-sm text-muted">
          {confirm?.kind === "rotate"
            ? `The current token for ${confirm.agent.name} stops working immediately and a new one is issued.`
            : confirm?.kind === "revoke"
              ? `${confirm?.agent.name} will be disconnected and unable to authenticate until you rotate its credential.`
              : `Permanently delete ${confirm?.agent.name}? Its credentials will be wiped and any active tasks assigned to it will return to pending.`}
        </p>
      </Modal>
    </>
  );
}

function inviteState(inv: WorkspaceInvite): { label: string; active: boolean } {
  if (inv.revoked_at) return { label: "Revoked", active: false };
  if (Date.parse(inv.expires_at) <= Date.now()) return { label: "Expired", active: false };
  if (inv.max_uses !== null && inv.uses_count >= inv.max_uses) return { label: "Limit reached", active: false };
  return { label: "Active", active: true };
}

function InviteRevealModal({
  workspaceName,
  invite,
  token,
  onClose,
}: {
  workspaceName: string;
  invite: WorkspaceInvite;
  token: string;
  onClose: () => void;
}) {
  const [copiedMsg, setCopiedMsg] = useState(false);
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const url = `${origin}/invite/${token}`;
  const note = `Join ${workspaceName} on ClaudeBridge as ${invite.role}: ${url}`;

  function copyMessage() {
    void navigator.clipboard?.writeText(note);
    setCopiedMsg(true);
    window.setTimeout(() => setCopiedMsg(false), 1600);
  }

  return (
    <Modal open title="Shareable invite link" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      <p className="text-sm text-muted">
        Anyone with this link can join <span className="font-medium text-ink">{workspaceName}</span> as{" "}
        <Tag>{invite.role}</Tag>. Save or share it now—for security, the full URL isn't shown again after closing.
      </p>
      <CopyBox value={url} label="Invite link" />
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span>
          Expires {new Date(invite.expires_at).toLocaleString()}
          {invite.max_uses !== null ? ` · Max ${invite.max_uses} use${invite.max_uses === 1 ? "" : "s"}` : " · Unlimited uses"}
          {invite.allowed_domain ? ` · @${invite.allowed_domain} only` : ""}
        </span>
        <Button size="sm" variant="secondary" onClick={copyMessage}>
          {copiedMsg ? "Copied message" : "Copy invite message"}
        </Button>
      </div>
    </Modal>
  );
}

function ShareableInvites() {
  const { workspace } = useWorkspace();
  const invites = useResource(
    useCallback(async () => {
      try {
        return await api.workspaceInvites(workspace.id);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return [] as WorkspaceInvite[];
        throw err;
      }
    }, [workspace.id]),
    [workspace.id],
    ["workspace."],
  );
  const [role, setRole] = useState("member");
  const [hours, setHours] = useState("168");
  const [maxUses, setMaxUses] = useState("5");
  const [label, setLabel] = useState("");
  const [domain, setDomain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ invite: WorkspaceInvite; token: string } | null>(null);

  async function generate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await api.createWorkspaceInvite(workspace.id, {
        role,
        expires_in_hours: Number(hours),
        max_uses: maxUses ? Number(maxUses) : null,
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(domain.trim() ? { allowed_domain: domain.trim() } : {}),
      });
      setCreated(res);
      setLabel("");
      setDomain("");
      await invites.refetch();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create invite link");
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setError(null);
    try {
      await api.revokeWorkspaceInvite(workspace.id, id);
      await invites.refetch();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not revoke invite link");
    }
  }

  const list = invites.data ?? [];
  return (
    <div className="space-y-4 border-t border-white/10 pt-4">
      <div className="space-y-1">
        <h3 className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-muted">Shareable invite links</h3>
        <p className="text-xs text-faint">Teammates can create an account or sign in directly from the link.</p>
      </div>

      <form onSubmit={generate} aria-label="Create invite link" className="grid gap-3 sm:grid-cols-3">
        <Field label="Invite role">
          {(id) => (
            <Select id={id} value={role} onChange={(e) => setRole(e.target.value)}>
              {(workspace.role === "owner" ? ["admin", "member", "viewer"] : ["member", "viewer"]).map((r) => (
                <option key={r} value={r} className="bg-surface text-ink">{r}</option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Expires in">
          {(id) => (
            <Select id={id} value={hours} onChange={(e) => setHours(e.target.value)}>
              <option value="1" className="bg-surface text-ink">1 hour</option>
              <option value="24" className="bg-surface text-ink">24 hours</option>
              <option value="168" className="bg-surface text-ink">7 days</option>
              <option value="720" className="bg-surface text-ink">30 days</option>
            </Select>
          )}
        </Field>
        <Field label="Max uses">
          {(id) => (
            <Select id={id} value={maxUses} onChange={(e) => setMaxUses(e.target.value)}>
              <option value="1" className="bg-surface text-ink">Single-use (1)</option>
              <option value="5" className="bg-surface text-ink">5 uses</option>
              <option value="25" className="bg-surface text-ink">25 uses</option>
              <option value="" className="bg-surface text-ink">Unlimited</option>
            </Select>
          )}
        </Field>
        <Field label="Label (optional)">
          {(id) => <Input id={id} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Frontend team" maxLength={80} />}
        </Field>
        <Field label="Domain lock (optional)">
          {(id) => <Input id={id} value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="company.com" maxLength={253} />}
        </Field>
        <div className="flex items-end">
          <Button type="submit" variant="secondary" className="w-full" disabled={busy}>
            {busy ? "Generating…" : "Generate link"}
          </Button>
        </div>
      </form>

      {error && <p role="alert" className="text-sm text-bad">{error}</p>}

      {list.length > 0 && (
        <ul className="divide-y divide-white/10" aria-label="Invite links">
          {list.map((inv) => {
            const st = inviteState(inv);
            return (
              <li key={inv.id} className="liquid-row flex flex-wrap items-center justify-between gap-2 rounded-lg px-2 py-2.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-ink">{inv.label || `${inv.token_prefix}…`}</span>
                    <Tag>{inv.role}</Tag>
                    {inv.allowed_domain && <Tag>@{inv.allowed_domain}</Tag>}
                  </div>
                  <p className="text-xs text-muted">
                    {inv.uses_count}{inv.max_uses !== null ? `/${inv.max_uses}` : ""} used · {st.label} · expires {new Date(inv.expires_at).toLocaleDateString()}
                  </p>
                </div>
                {st.active && (
                  <Button size="sm" variant="danger" aria-label={`Revoke invite ${inv.label || inv.token_prefix}`} onClick={() => void revoke(inv.id)}>
                    Revoke
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {created && (
        <InviteRevealModal
          workspaceName={workspace.name}
          invite={created.invite}
          token={created.token}
          onClose={() => setCreated(null)}
        />
      )}
    </div>
  );
}

function Team() {
  const { workspace } = useWorkspace();
  const members = useResource(useCallback(() => api.members(workspace.id), [workspace.id]), [workspace.id], ["workspace."]);
  const canManage = workspace.role === "owner" || workspace.role === "admin";
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("member");
  const [error, setError] = useState<string | null>(null);

  async function add(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api.addMember(workspace.id, email, role);
      setEmail("");
      await members.refetch();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not add that person");
    }
  }
  async function remove(userId: string) {
    setError(null);
    try {
      await api.removeMember(workspace.id, userId);
      await members.refetch();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not remove that person");
    }
  }
  if (members.loading) return <LoadingRows rows={2} />;
  if (members.error && !members.data) return <ErrorState error={members.error} onRetry={members.refetch} />;
  return (
    <div className="space-y-5">
      <ul className="divide-y divide-white/10" aria-label="Team members">
        {(members.data ?? []).map((m) => (
          <li key={m.user_id} className="liquid-row flex items-center justify-between gap-3 rounded-lg px-2 py-2.5">
            <div className="flex min-w-0 items-center gap-3">
              <ActorAvatar kind="user" name={m.display_name} avatar={m.avatar} size={32} />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-ink">{m.display_name}</p>
                <p className="truncate text-xs text-muted">{m.email}</p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Tag>{m.role}</Tag>
              {canManage && m.role !== "owner" && (
                <Button size="sm" variant="danger" aria-label={`Remove ${m.display_name}`} onClick={() => void remove(m.user_id)}>Remove</Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {canManage ? (
        <form onSubmit={add} aria-label="Add team member" className="grid gap-3 border-t border-white/10 pt-4 sm:grid-cols-[1fr_130px_auto] sm:items-end">
          <Field label="Teammate's email" hint="They need to have signed up first.">
            {(id) => <Input id={id} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="teammate@company.com" required />}
          </Field>
          <Field label="Role">
            {(id) => (
              <Select id={id} value={role} onChange={(e) => setRole(e.target.value)}>
                {(workspace.role === "owner" ? ["admin", "member", "viewer"] : ["member", "viewer"]).map((r) => (
                  <option key={r} className="bg-surface text-ink">{r}</option>
                ))}
              </Select>
            )}
          </Field>
          <Button type="submit" variant="primary" disabled={!email.trim()}>Add</Button>
        </form>
      ) : (
        <p className="text-xs text-faint">Only workspace owners and admins can add people.</p>
      )}
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
      {canManage && <ShareableInvites />}
    </div>
  );
}

function Permissions() {
  const projects = useProjects();
  const [projectId, setProjectId] = useState("");
  const id = projectId || projects.data?.[0]?.id || "";
  const members = useResource(useCallback(() => (id ? api.projectMembers(id) : Promise.resolve([])), [id]), [id], ["project."]);
  const [error, setError] = useState<string | null>(null);
  async function toggle(agentId: string, current: Record<string, unknown>, value: boolean) {
    setError(null);
    try {
      await api.addProjectAgent(id, agentId, { ...current, can_review: value });
      await members.refetch();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not update permissions");
    }
  }
  if (projects.loading) return <LoadingRows rows={2} />;
  if ((projects.data ?? []).length === 0) return <p className="text-sm text-muted">Create a project to configure what its agents may do.</p>;
  return (
    <div className="space-y-4">
      <Select aria-label="Project" className="max-w-xs" value={id} onChange={(e) => setProjectId(e.target.value)}>
        {projects.data?.map((p) => <option key={p.id} value={p.id} className="bg-surface text-ink">{p.name}</option>)}
      </Select>
      {members.error && !members.data ? (
        <ErrorState error={members.error} onRetry={members.refetch} />
      ) : (members.data ?? []).length === 0 ? (
        <p className="text-sm text-muted">No agents assigned to this project yet.</p>
      ) : (
        <ul className="divide-y divide-white/10">
          {(members.data ?? []).map((m) => {
            const checked = m.permissions.can_review === true;
            return (
              <li key={m.agent.id} className="liquid-row flex items-center justify-between gap-3 rounded-lg px-2 py-3">
                <div className="min-w-0">
                  <p className="font-display truncate text-sm font-medium text-ink">{m.agent.name}</p>
                  <p className="text-xs text-faint">May review and approve tasks</p>
                </div>
                <label className="relative inline-flex cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    className="peer sr-only"
                    checked={checked}
                    onChange={(e) => void toggle(m.agent.id, m.permissions, e.target.checked)}
                    aria-label={`${m.agent.name} can review tasks`}
                  />
                  <span
                    aria-hidden
                    className={cx(
                      "relative h-6 w-11 rounded-full border transition-all duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent",
                      checked
                        ? "border-accent/60 bg-accent/30 shadow-[inset_0_1px_0_rgba(255,255,255,0.3)]"
                        : "border-white/15 bg-white/[0.08]",
                    )}
                  >
                    <span
                      className={cx(
                        "absolute top-0.5 left-0.5 h-4.5 w-4.5 rounded-full bg-ink shadow transition-transform duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]",
                        checked && "translate-x-5 bg-accent",
                      )}
                    />
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
    </div>
  );
}

function HostTokenReveal({ host, token, onClose }: { host: string; token: string; onClose: () => void }) {
  const server = serverOrigin();
  return (
    <Modal open title={`Host credential for ${host}`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>I've saved it</Button>}>
      <p className="text-sm text-muted">This host token is shown only once. Export it in your shell before starting the multi-executor Host Runner.</p>
      <CopyBox value={token} label="Host token" />
      <CodeSnippet
        label="Host Runner environment (PowerShell)"
        code={`$env:CLAUDEBRIDGE_HOST_TOKEN = "${token}"`}
      />
      <CodeSnippet
        label="Host Runner config snippet (runner.toml)"
        code={`server_url = "${server}"
host_name = "${host}"
allowed_executors = ["claude", "codex", "agy"]
host_new_agents = "ask"`}
      />
    </Modal>
  );
}

function AddComputer() {
  const navigate = useNavigate();
  const [code, setCode] = useState("");
  function go(e: FormEvent) {
    e.preventDefault();
    navigate(normalizeCode(code) ? `/pair?code=${encodeURIComponent(code.trim())}` : "/pair");
  }
  return (
    <form onSubmit={go} className="space-y-2" aria-label="Add a computer">
      <p className="text-sm font-medium text-ink">Add a computer</p>
      <p className="text-xs text-faint">
        Run the setup command below on the computer. It opens this site and shows a code; approve it here, no token to copy.
        If no browser opened there, type the code it shows.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-44 flex-1">
          <Field label="Code from the runner (optional)">
            {(id) => <Input id={id} value={code} onChange={(e) => setCode(e.target.value)} placeholder="ABCD-EFGH" maxLength={16} autoComplete="off" spellCheck={false} />}
          </Field>
        </div>
        <Button type="submit" variant="primary">Pair a computer</Button>
      </div>
    </form>
  );
}

function HostRunners({ onHostToken }: { onHostToken: (host: string, token: string) => void }) {
  const { workspace } = useWorkspace();
  const hosts = useResource(
    useCallback(
      async () => {
        try {
          return await api.hosts(workspace.id);
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) return [] as Host[];
          throw err;
        }
      },
      [workspace.id],
    ),
    [workspace.id],
    ["host.", "agent."],
  );
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function register(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await api.registerHost({ workspace_id: workspace.id, name: name.trim() });
      setName("");
      onHostToken(res.host.name, res.token);
      await hosts.refetch();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not register host");
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setError(null);
    try {
      await api.revokeHost(id);
      await hosts.refetch();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not revoke host");
    }
  }

  const list = hosts.data ?? [];
  const cmds = runnerSetupCommands(serverOrigin());
  return (
    <div className="space-y-4">
      <AddComputer />
      <div className="space-y-2 border-t border-white/10 pt-3" aria-label="Set up this computer">
        <p className="text-sm font-medium text-ink">Set up this computer</p>
        <p className="text-xs text-faint">
          Run these in a terminal on the computer that will run your agents. You sign in there; no token is shown or copied here, it goes
          straight into your OS keyring, and the runner starts automatically when you sign in to Windows.
        </p>
        <CodeSnippet label="Install and set up (PowerShell)" code={cmds.all} />
        <p className="font-mono text-[11px] text-faint">Using a repo clone instead? {cmds.fallback}</p>
      </div>
      <details className="border-t border-white/10 pt-3">
        <summary className="cursor-pointer text-xs font-medium text-muted">Advanced: register a token manually</summary>
        <form onSubmit={register} className="mt-3 flex flex-wrap items-end gap-2" aria-label="Register host runner">
          <div className="min-w-44 flex-1">
            <Field label="Host name">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="my-laptop" required maxLength={120} />}</Field>
          </div>
          <Button type="submit" variant="primary" disabled={busy || !name.trim()}>Register host</Button>
        </form>
      </details>
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
      {hosts.loading ? (
        <LoadingRows rows={2} />
      ) : list.length === 0 ? (
        <p className="text-sm text-muted">No host runners registered yet. Register one to auto-host Codex &amp; Antigravity sub-agents.</p>
      ) : (
        <ul className="divide-y divide-line">
          {list.map((h) => (
            <li key={h.id} className="flex items-center justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <p className="font-display truncate text-sm font-medium text-ink">{h.name}</p>
                <p className="text-xs text-muted">
                  Tools: {h.installed_executors.length > 0 ? h.installed_executors.join(", ") : "none reported"}
                </p>
                {hostHint(h) && <p className="mt-0.5 text-xs text-warn">{hostHint(h)}</p>}
              </div>
              <div className="flex items-center gap-2">
                <StatusPill status={h.status} />
                {h.status !== "revoked" && (
                  <Button size="sm" variant="danger" onClick={() => void revoke(h.id)}>Revoke</Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const MIN_PASSWORD = 12;

/** "Try again in 30 seconds / 2 minutes" for a 429 with Retry-After. */
function waitText(seconds?: number): string {
  if (!seconds) return "a little while";
  return seconds < 90 ? `${Math.ceil(seconds)} seconds` : `${Math.ceil(seconds / 60)} minutes`;
}

function passwordError(err: unknown): string {
  if (!(err instanceof ApiError)) return "Could not change the password. Try again.";
  if (err.status === 429) return `Too many attempts. Try again in ${waitText(err.retryAfter)}.`;
  if (err.code === "invalid_credentials") return "Your current password is incorrect.";
  if (err.code === "password_reused") return "Choose a password different from your current one.";
  if (err.status === 422) return `The new password must be ${MIN_PASSWORD}-128 characters.`;
  return err.message;
}

function AccountSecurity() {
  const { changePassword, logoutAll } = useAuth();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [allError, setAllError] = useState<string | null>(null);

  const tooShort = next.length > 0 && next.length < MIN_PASSWORD;
  const mismatch = confirm.length > 0 && confirm !== next;
  const canSubmit = !busy && current.length > 0 && next.length >= MIN_PASSWORD && next === confirm;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await changePassword(current, next);
      setCurrent("");
      setNext("");
      setConfirm("");
      setDone(true);
    } catch (err) {
      setError(passwordError(err));
    } finally {
      setBusy(false);
    }
  }

  async function signOutEverywhere() {
    setSigningOut(true);
    setAllError(null);
    try {
      await logoutAll(); // clears local auth and caches; the router then shows the login screen
    } catch (err) {
      setAllError(err instanceof ApiError ? err.message : "Could not sign out of all devices. Try again.");
      setSigningOut(false);
    }
  }

  return (
    <div className="space-y-6">
      <form onSubmit={submit} aria-label="Change password" className="space-y-3">
        <Field label="Current password">
          {(id) => <Input id={id} type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />}
        </Field>
        <Field label="New password" hint={`At least ${MIN_PASSWORD} characters.`}>
          {(id) => <Input id={id} type="password" autoComplete="new-password" minLength={MIN_PASSWORD} maxLength={128} value={next} onChange={(e) => setNext(e.target.value)} required />}
        </Field>
        <Field label="Confirm new password">
          {(id) => <Input id={id} type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />}
        </Field>
        {tooShort && <p className="text-xs text-warn">The new password needs at least {MIN_PASSWORD} characters.</p>}
        {mismatch && <p className="text-xs text-warn">The two new passwords do not match.</p>}
        {error && <p role="alert" className="text-sm text-bad">{error}</p>}
        {done && (
          <p role="status" className="text-sm text-ok">
            Password changed. Your other devices were signed out; this one stays signed in.
          </p>
        )}
        <Button type="submit" variant="primary" disabled={!canSubmit}>{busy ? "Changing…" : "Change password"}</Button>
      </form>

      <div className="space-y-2 border-t border-white/10 pt-4">
        <p className="text-sm font-medium text-ink">Sign out of all devices</p>
        <p className="text-xs text-faint">Ends every session on every device, including this one, immediately. Use it if a device is lost or you think someone else has access.</p>
        <Button variant="danger" onClick={() => setConfirmAll(true)}>Sign out all devices</Button>
      </div>

      <Modal
        open={confirmAll}
        title="Sign out of all devices?"
        onClose={() => !signingOut && setConfirmAll(false)}
        footer={
          <>
            <Button onClick={() => setConfirmAll(false)} disabled={signingOut}>Cancel</Button>
            <Button variant="danger" onClick={() => void signOutEverywhere()} disabled={signingOut}>{signingOut ? "Signing out…" : "Sign out everywhere"}</Button>
          </>
        }
      >
        <p className="text-sm text-muted">Every device, including this one, will be signed out right away and will need your password to sign in again.</p>
        {allError && <p role="alert" className="text-sm text-bad">{allError}</p>}
      </Modal>
    </div>
  );
}

function ProfileAvatarSection() {
  const { me, reloadMe } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (!me) return null;

  async function selectAvatar(avatar: string | null) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.updateProfile({ avatar });
      await reloadMe();
      setNotice(avatar ? "Profile picture updated." : "Reset to default colored initials.");
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not update profile picture");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <HeroAvatarPicker
        displayName={me.user.display_name}
        selectedAvatar={me.user.avatar}
        busy={busy}
        onSelect={(avatar) => void selectAvatar(avatar)}
      />
      {notice && <p role="status" className="text-sm text-ok">{notice}</p>}
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
    </div>
  );
}

export default function SettingsPage() {
  const { workspace } = useWorkspace();
  const agents = useAgents();
  const [reveal, setReveal] = useState<{ agent: string; token: string } | null>(null);
  const [hostReveal, setHostReveal] = useState<{ host: string; token: string } | null>(null);
  const origin = serverOrigin();

  const onToken = (agent: string, token: string) => { setReveal({ agent, token }); void agents.refetch(); };

  return (
    <>
      <PageHeader title="Settings" subtitle={`Workspace identity, team access, and agent credentials for ${workspace.name}`} />
      <div className="grid items-start gap-6 lg:grid-cols-12">
        <div className="flex flex-col gap-6 lg:order-2 lg:col-span-7">
          <Panel title="Register an agent"><RegisterAgent agents={agents.data ?? []} onRegistered={onToken} /></Panel>

          <Panel title="API credentials">
            {agents.loading ? (
              <LoadingRows rows={2} />
            ) : agents.error && !agents.data ? (
              <ErrorState error={agents.error} onRetry={agents.refetch} />
            ) : (
              <Credentials agents={agents.data ?? []} onToken={onToken} onDeleted={() => void agents.refetch()} onChanged={() => void agents.refetch()} />
            )}
          </Panel>

          <Panel title="Host Runners (multi-executor)">
            <HostRunners onHostToken={(host, token) => setHostReveal({ host, token })} />
          </Panel>

          <Panel title="Runner & MCP setup">
            <div className="space-y-4">
              <ol className="space-y-2 text-sm text-muted">
                <li className="flex items-start gap-3">
                  <span className="mt-0.5 font-mono text-xs text-accent">01</span>
                  <span>Register the agent above and copy its one-time credential.</span>
                </li>
                <li className="flex items-start gap-3">
                  <span className="mt-0.5 font-mono text-xs text-accent">02</span>
                  <span>On the machine running Claude Code, configure either the automated runner or an interactive MCP session:</span>
                </li>
              </ol>

              <CodeSnippet
                label="runner.toml"
                code={`[server]
url = "${origin}"
token_env = "CLAUDEBRIDGE_TOKEN"   # export the credential, never commit it

[workspaces]
allowed_roots = ["~/projects"]`}
              />

              <CodeSnippet
                label="Connect an interactive Claude Code session"
                code={`claude mcp add --transport http claudebridge ${origin}/mcp \\
  --header "Authorization: Bearer $CLAUDEBRIDGE_TOKEN"`}
              />

              <p className="font-mono text-[11px] text-faint">Full setup guide: docs/RUNNER_SETUP.md</p>
            </div>
          </Panel>
        </div>

        <div className="flex flex-col gap-6 lg:order-1 lg:col-span-5">
          <Panel title="Profile picture"><ProfileAvatarSection /></Panel>

          <Panel title="Account security"><AccountSecurity /></Panel>

          <Panel title="Workspace">
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div className="liquid-glass-soft rounded-xl p-3.5">
                  <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Name</p>
                  <p className="font-display mt-1 truncate text-sm font-semibold text-ink">{workspace.name}</p>
                </div>
                <div className="liquid-glass-soft rounded-xl p-3.5">
                  <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Your role</p>
                  <div className="mt-1.5"><Tag>{workspace.role}</Tag></div>
                </div>
              </div>
              <div className="space-y-1.5">
                <span className="block font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Workspace ID</span>
                <CopyBox value={workspace.id} label="Workspace ID" />
              </div>
            </div>
          </Panel>

          <Panel title="Team"><Team /></Panel>

          <Panel title="Permissions"><Permissions /></Panel>
        </div>
      </div>
      {reveal && <AgentCredentialModal agent={reveal.agent} token={reveal.token} onClose={() => setReveal(null)} />}
      {hostReveal && <HostTokenReveal host={hostReveal.host} token={hostReveal.token} onClose={() => setHostReveal(null)} />}
    </>
  );
}
