import { useCallback, useState, type FormEvent } from "react";
import { Button, CopyBox, ErrorState, Field, Input, KeyValue, LoadingRows, Modal, PageHeader, Panel, Select, StatusPill, Tag } from "../components/ui";
import { useWorkspace } from "../context/WorkspaceContext";
import { useResource } from "../hooks/useResource";
import { useAgents, useProjects } from "../hooks/useWorkspaceData";
import { api, ApiError } from "../services/api";
import type { Agent } from "../types/api";

function TokenReveal({ agent, token, onClose }: { agent: string; token: string; onClose: () => void }) {
  return (
    <Modal open title={`Credential for ${agent}`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>I've saved it</Button>}>
      <p className="text-sm text-muted">This token is shown only once. Put it in the agent's runner configuration; it can't be retrieved later, only rotated.</p>
      <CopyBox value={token} label="Agent token" />
    </Modal>
  );
}

function RegisterAgent({ onRegistered }: { onRegistered: (name: string, token: string) => void }) {
  const { workspace } = useWorkspace();
  const [name, setName] = useState("");
  const [role, setRole] = useState("developer");
  const [caps, setCaps] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const capabilities = Object.fromEntries(caps.split(",").map((c) => c.trim()).filter(Boolean).map((c) => [c, true]));
      const res = await api.registerAgent({ workspace_id: workspace.id, name, role, capabilities });
      onRegistered(res.agent.name, res.token);
      setName(""); setCaps("");
    } catch (err) {
      setError(err instanceof ApiError ? (err.code === "conflict" ? "An agent with that name already exists." : err.message) : "Could not register the agent");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2" aria-label="Register agent">
      <Field label="Agent name">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="alpha" required />}</Field>
      <Field label="Role">{(id) => <Input id={id} value={role} onChange={(e) => setRole(e.target.value)} required />}</Field>
      <div className="sm:col-span-2"><Field label="Capabilities" hint="Comma separated, e.g. python, react, testing">{(id) => <Input id={id} value={caps} onChange={(e) => setCaps(e.target.value)} />}</Field></div>
      {error && <p role="alert" className="text-sm text-bad sm:col-span-2">{error}</p>}
      <div className="sm:col-span-2"><Button type="submit" variant="primary" disabled={busy || !name.trim()}>Register agent</Button></div>
    </form>
  );
}

function Credentials({ agents, onToken }: { agents: Agent[]; onToken: (name: string, token: string) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ agent: Agent; kind: "rotate" | "revoke" } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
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
      } else {
        await api.revokeAgent(agent.id);
        setNotice(`${agent.name}'s credentials were revoked. It can no longer connect.`);
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Action failed");
    }
  }
  return (
    <>
      {agents.length === 0 ? <p className="text-sm text-muted">Register an agent to manage its credentials.</p> : (
        <ul className="divide-y divide-line">
          {agents.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-3 py-2.5">
              <div className="flex items-center gap-3"><span className="text-sm text-ink">{a.name}</span><StatusPill status={a.status} /></div>
              <div className="flex gap-2">
                <Button size="sm" onClick={() => setConfirm({ agent: a, kind: "rotate" })}>Rotate</Button>
                <Button size="sm" variant="danger" onClick={() => setConfirm({ agent: a, kind: "revoke" })}>Revoke</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {notice && <p role="status" className="mt-3 text-sm text-ok">{notice}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-bad">{error}</p>}
      <Modal open={!!confirm} title={confirm?.kind === "rotate" ? "Rotate credential?" : "Revoke credential?"} onClose={() => setConfirm(null)} footer={<><Button onClick={() => setConfirm(null)}>Cancel</Button><Button variant="danger" onClick={() => void run()}>{confirm?.kind === "rotate" ? "Rotate" : "Revoke"}</Button></>}>
        <p className="text-sm text-muted">
          {confirm?.kind === "rotate" ? `The current token for ${confirm.agent.name} stops working immediately and a new one is issued.` : `${confirm?.agent.name} will be disconnected and unable to authenticate until you rotate its credential.`}
        </p>
      </Modal>
    </>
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
    <div className="space-y-4">
      <ul className="divide-y divide-line" aria-label="Team members">
        {(members.data ?? []).map((m) => (
          <li key={m.user_id} className="flex items-center justify-between gap-3 py-2.5">
            <div className="min-w-0">
              <p className="truncate text-sm text-ink">{m.display_name}</p>
              <p className="truncate text-xs text-muted">{m.email}</p>
            </div>
            <div className="flex items-center gap-2">
              <Tag>{m.role}</Tag>
              {canManage && m.role !== "owner" && (
                <Button size="sm" variant="danger" aria-label={`Remove ${m.display_name}`} onClick={() => void remove(m.user_id)}>Remove</Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {canManage ? (
        <form onSubmit={add} aria-label="Add team member" className="grid gap-3 sm:grid-cols-[1fr_160px_auto] sm:items-end">
          <Field label="Teammate's email" hint="They need to have signed up first.">{(id) => <Input id={id} type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />}</Field>
          <Field label="Role">{(id) => <Select id={id} value={role} onChange={(e) => setRole(e.target.value)}>{(workspace.role === "owner" ? ["admin", "member", "viewer"] : ["member", "viewer"]).map((r) => <option key={r}>{r}</option>)}</Select>}</Field>
          <Button type="submit" variant="primary" disabled={!email.trim()}>Add</Button>
        </form>
      ) : (
        <p className="text-xs text-faint">Only workspace owners and admins can add people.</p>
      )}
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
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
    <div className="space-y-3">
      <Select aria-label="Project" className="max-w-xs" value={id} onChange={(e) => setProjectId(e.target.value)}>
        {projects.data?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </Select>
      {members.error && !members.data ? <ErrorState error={members.error} onRetry={members.refetch} /> : (
        <ul className="divide-y divide-line">
          {(members.data ?? []).map((m) => (
            <li key={m.agent.id} className="flex items-center justify-between py-2.5">
              <span className="text-sm text-ink">{m.agent.name}</span>
              <label className="flex items-center gap-2 text-sm text-muted">
                <input type="checkbox" className="h-4 w-4 accent-[var(--color-accent)]" checked={m.permissions.can_review === true} onChange={(e) => void toggle(m.agent.id, m.permissions, e.target.checked)} aria-label={`${m.agent.name} can review tasks`} />
                May review and approve tasks
              </label>
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
    </div>
  );
}

export default function SettingsPage() {
  const { workspace } = useWorkspace();
  const agents = useAgents();
  const [reveal, setReveal] = useState<{ agent: string; token: string } | null>(null);
  const origin = window.location.origin;

  const onToken = (agent: string, token: string) => { setReveal({ agent, token }); void agents.refetch(); };

  return (
    <>
      <PageHeader title="Settings" subtitle={workspace.name} />
      <div className="space-y-4">
        <Panel title="Workspace">
          <KeyValue items={[["Name", workspace.name], ["Your role", <Tag key="r">{workspace.role}</Tag>], ["Workspace ID", <span key="i" className="font-mono text-xs">{workspace.id}</span>]]} />
        </Panel>
        <Panel title="Team"><Team /></Panel>
        <Panel title="Register an agent"><RegisterAgent onRegistered={onToken} /></Panel>
        <Panel title="API credentials">
          {agents.loading ? <LoadingRows rows={2} /> : agents.error && !agents.data ? <ErrorState error={agents.error} onRetry={agents.refetch} /> : <Credentials agents={agents.data ?? []} onToken={onToken} />}
        </Panel>
        <Panel title="Runner setup">
          <ol className="list-decimal space-y-2 pl-5 text-sm text-muted">
            <li>Register the agent above and copy its credential.</li>
            <li>On the machine that will run Claude Code, install the runner and create its config:</li>
          </ol>
          <pre className="mt-3 overflow-x-auto rounded-md border border-line bg-canvas p-3 font-mono text-xs text-muted">{`[server]
url = "${origin}"
token_env = "CLAUDEBRIDGE_TOKEN"   # export the credential, never commit it

[workspaces]
allowed_roots = ["~/projects"]`}</pre>
          <h3 className="mb-2 mt-5 text-[11px] font-medium uppercase tracking-[0.08em] text-muted">Connect an interactive Claude Code session</h3>
          <pre className="overflow-x-auto rounded-md border border-line bg-canvas p-3 font-mono text-xs text-muted">{`claude mcp add --transport http claudebridge ${origin}/mcp \\
  --header "Authorization: Bearer $CLAUDEBRIDGE_TOKEN"`}</pre>
          <p className="mt-3 text-xs text-faint">Full instructions: docs/RUNNER_SETUP.md</p>
        </Panel>
        <Panel title="Permissions"><Permissions /></Panel>
      </div>
      {reveal && <TokenReveal agent={reveal.agent} token={reveal.token} onClose={() => setReveal(null)} />}
    </>
  );
}
