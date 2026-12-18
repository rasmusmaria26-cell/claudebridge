import { useState, type FormEvent } from "react";
import { suggestedAgentName } from "../lib/agent";
import type { Agent, AgentRegistration } from "../types/api";
import { panelClient, toPanelError } from "./client";
import { canReview } from "./NeedsReview";
import { ErrorBox, SmallButton, SubHeader } from "./parts";

const inputCls =
  "h-8 w-full min-w-0 rounded-lg border border-line2 bg-canvas/75 px-2.5 text-xs text-ink placeholder:text-faint transition-colors focus:border-accent/60";

export function buildMcpCommand(serverUrl: string, token: string): string {
  const origin = serverUrl.replace(/\/+$/, "");
  return `claude mcp add --transport http claudebridge ${origin}/mcp --header "Authorization: Bearer ${token}"`;
}

export default function RegisterAgentView({
  agents,
  displayName,
  serverUrl,
  role,
  previewManager,
  onBack,
  onRegistered,
}: {
  agents: Agent[];
  displayName?: string | null;
  serverUrl: string;
  role: "owner" | "admin" | "member" | "viewer" | null | undefined;
  previewManager?: boolean;
  onBack: () => void;
  onRegistered: () => void;
}) {
  const writable = canReview(role, previewManager);
  const [name, setName] = useState(() => suggestedAgentName(displayName));
  const [agentRole, setAgentRole] = useState("developer");
  const [description, setDescription] = useState("");
  const [commanderId, setCommanderId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [created, setCreated] = useState<AgentRegistration | null>(null);
  const [copiedKind, setCopiedKind] = useState<"mcp" | "token" | null>(null);

  const leads = agents.filter((a) => a.commander_id === null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!writable || busy || !name.trim() || !agentRole.trim()) return;
    setBusy(true);
    setError(null);
    setCopiedKind(null);
    try {
      const res = await panelClient.request<AgentRegistration>("cb.registerAgent", {
        name: name.trim(),
        role: agentRole.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(commanderId ? { commanderId } : {}),
      });
      setCreated(res);
      setDescription("");
      setCommanderId("");
      onRegistered();
    } catch (err) {
      setError(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  function copy(kind: "mcp" | "token", text: string) {
    void navigator.clipboard?.writeText(text).then(() => setCopiedKind(kind)).catch(() => {});
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="Connect my agent" onBack={onBack} />
      {error && <ErrorBox error={error} />}

      {created && (
        <div className="panel-card min-w-0 space-y-2 rounded-xl border border-accent/40 p-2.5" role="status">
          <div className="flex items-center justify-between gap-2">
            <p className="truncate text-[11.5px] font-semibold text-ink">Agent {created.agent.name} ready</p>
            <SmallButton onClick={() => setCreated(null)}>Dismiss</SmallButton>
          </div>
          <p className="text-[10.5px] text-muted">
            Shown once. Run this command in any shell to link your Claude Code CLI:
          </p>
          <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-canvas/75 p-2 font-mono text-[10px] leading-relaxed text-ink">
            {buildMcpCommand(serverUrl, created.token)}
          </pre>
          <div className="flex flex-wrap gap-1.5">
            <SmallButton variant="primary" onClick={() => copy("mcp", buildMcpCommand(serverUrl, created.token))}>
              {copiedKind === "mcp" ? "Copied MCP command" : "Copy MCP command"}
            </SmallButton>
            <SmallButton onClick={() => copy("token", created.token)}>
              {copiedKind === "token" ? "Copied token" : "Copy token"}
            </SmallButton>
          </div>
          <p className="break-all font-mono text-[10px] text-muted">
            Token: {created.token}
          </p>
        </div>
      )}

      {!writable ? (
        <div className="panel-card rounded-xl p-2.5 text-[11.5px] text-muted">
          Only workspace members, admins, or owners (outside Manager Preview) can register personal agents.
        </div>
      ) : (
        <form onSubmit={submit} className="panel-card min-w-0 space-y-2 rounded-xl p-2.5" aria-label="Register my agent">
          <p className="text-[10.5px] text-muted">
            Each teammate can register their own AI agent and pair it with Claude Code via MCP.
          </p>
          <div className="space-y-1">
            <label htmlFor="cb-reg-agent-name" className="block text-[10.5px] font-medium text-muted">
              Agent name
            </label>
            <input
              id="cb-reg-agent-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. sarah-claude"
              maxLength={120}
              className={inputCls}
              required
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="cb-reg-agent-role" className="block text-[10.5px] font-medium text-muted">
              Role
            </label>
            <input
              id="cb-reg-agent-role"
              value={agentRole}
              onChange={(e) => setAgentRole(e.target.value)}
              placeholder="developer"
              maxLength={120}
              className={inputCls}
              required
            />
          </div>
          {leads.length > 0 && (
            <div className="space-y-1">
              <label htmlFor="cb-reg-agent-commander" className="block text-[10.5px] font-medium text-muted">
                Commander (optional)
              </label>
              <select
                id="cb-reg-agent-commander"
                value={commanderId}
                onChange={(e) => setCommanderId(e.target.value)}
                className={inputCls}
              >
                <option value="">Leads its own unit</option>
                {leads.map((a) => (
                  <option key={a.id} value={a.id}>
                    Under {a.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="space-y-1">
            <label htmlFor="cb-reg-agent-desc" className="block text-[10.5px] font-medium text-muted">
              Scope / instructions (optional)
            </label>
            <input
              id="cb-reg-agent-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Handles frontend PRs & reviews"
              maxLength={2000}
              className={inputCls}
            />
          </div>
          <div className="flex justify-end pt-0.5">
            <SmallButton type="submit" variant="primary" disabled={busy || !name.trim() || !agentRole.trim()}>
              {busy ? "Registering…" : "Register agent"}
            </SmallButton>
          </div>
        </form>
      )}
    </div>
  );
}
