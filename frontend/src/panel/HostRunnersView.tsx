import { useState, type FormEvent } from "react";
import { ToolIcon } from "../components/ToolIcon";
import { StatusPill } from "../components/ui";
import { hostHint, runnerSetupCommands } from "../lib/runnerSetup";
import { isToolKey } from "../lib/tools";
import type { Host, HostRegistration } from "../types/api";
import { panelClient, toPanelError } from "./client";
import { canReview } from "./NeedsReview";
import { Empty, ErrorBox, SmallButton, SubHeader } from "./parts";

const inputCls =
  "h-8 w-full min-w-0 flex-1 rounded-lg border border-line2 bg-canvas/75 px-2.5 text-xs placeholder:text-faint transition-colors focus:border-accent/60";

export default function HostRunnersView({
  hosts,
  error,
  role,
  previewManager,
  serverUrl,
  onBack,
  onRetry,
  onChanged,
}: {
  hosts: Host[];
  error: Error | null;
  role: "owner" | "admin" | "member" | "viewer" | null | undefined;
  previewManager?: boolean;
  /** The server this panel is signed in to; put into the copy-paste setup command (never a secret). */
  serverUrl?: string | null;
  onBack: () => void;
  onRetry: () => void;
  onChanged: () => void;
}) {
  const cmds = serverUrl ? runnerSetupCommands(serverUrl) : null;
  const [copiedSetup, setCopiedSetup] = useState(false);
  const writable = canReview(role, previewManager);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [actErr, setActErr] = useState<Error | null>(null);
  const [created, setCreated] = useState<HostRegistration | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);

  async function register(e: FormEvent) {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setActErr(null);
    setCopied(false);
    try {
      const res = await panelClient.request<HostRegistration>("cb.registerHost", { name: name.trim() });
      setName("");
      setCreated(res);
      onChanged();
    } catch (err) {
      setActErr(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(hostId: string) {
    if (busy) return;
    setBusy(true);
    setActErr(null);
    try {
      await panelClient.request("cb.revokeHost", { hostId });
      setConfirmRevoke(null);
      onChanged();
    } catch (err) {
      setActErr(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  function copyEnv(token: string) {
    const cmd = `$env:CLAUDEBRIDGE_HOST_TOKEN = "${token}"`;
    void navigator.clipboard?.writeText(cmd).then(() => setCopied(true)).catch(() => {});
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="Host runners" onBack={onBack} />
      {actErr && <ErrorBox error={actErr} />}

      {cmds && (
        <div className="panel-card min-w-0 space-y-1.5 rounded-xl p-2.5" aria-label="Set up this computer">
          <p className="text-[11.5px] font-semibold text-ink">Set up this computer</p>
          <p className="text-[10.5px] text-muted">Run in a terminal there. You sign in in that terminal; no token is shown or copied.</p>
          <pre className="max-w-full overflow-x-auto rounded-lg border border-line bg-canvas/70 p-1.5 font-mono text-[10px] leading-snug text-ink">{cmds.all}</pre>
          <SmallButton
            variant="primary"
            onClick={() => void navigator.clipboard?.writeText(cmds.all).then(() => setCopiedSetup(true)).catch(() => {})}
          >
            {copiedSetup ? "Copied setup command" : "Copy setup command"}
          </SmallButton>
        </div>
      )}

      {created && (
        <div className="panel-card min-w-0 space-y-2 rounded-xl border border-accent/40 p-2.5" role="status">
          <div className="flex items-center justify-between gap-2">
            <p className="truncate text-[11.5px] font-semibold text-ink">Token for {created.host.name}</p>
            <SmallButton onClick={() => setCreated(null)}>Dismiss</SmallButton>
          </div>
          <p className="text-[10.5px] text-muted">Shown once. Export before running <span className="font-mono">claude-bridge-runner</span>:</p>
          <p className="break-all rounded-lg border border-line bg-canvas/75 px-2 py-1.5 font-mono text-[10.5px] text-ink">
            {created.token}
          </p>
          <SmallButton variant="primary" onClick={() => copyEnv(created.token)}>
            {copied ? "Copied env command" : "Copy PowerShell env"}
          </SmallButton>
        </div>
      )}

      {writable && (
        <form onSubmit={register} className="panel-card flex min-w-0 items-center gap-1.5 rounded-xl p-2" aria-label="Register host">
          <input
            aria-label="Host name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="my-laptop"
            maxLength={120}
            className={inputCls}
          />
          <SmallButton type="submit" variant="primary" disabled={busy || !name.trim()}>
            Add host
          </SmallButton>
        </form>
      )}

      {error ? (
        <ErrorBox error={error} onRetry={onRetry} />
      ) : hosts.length === 0 ? (
        <div className="panel-card rounded-xl p-3">
          <Empty>No host runners registered yet. Add one to host Codex &amp; Antigravity sub-agents.</Empty>
        </div>
      ) : (
        <ul className="min-w-0 space-y-1.5">
          {hosts.map((h) => (
            <li key={h.id} className="panel-row min-w-0 space-y-1.5 rounded-xl px-2.5 py-2">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-ink" title={h.name}>
                  {h.name}
                </span>
                <StatusPill status={h.status} />
              </div>
              {hostHint(h) && <p className="text-[10px] leading-snug text-warn">{hostHint(h)}</p>}
              <div className="flex min-w-0 items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10.5px] text-muted">
                  {h.installed_executors.length === 0 ? (
                    <span>No tools reported yet</span>
                  ) : (
                    h.installed_executors.map((t) => (
                      <span key={t} className="inline-flex items-center gap-1 rounded border border-line bg-surface2 px-1.5 py-0.5 font-mono text-[10px] text-ink">
                        {isToolKey(t) && <ToolIcon tool={t} size={11} />}
                        {t}
                      </span>
                    ))
                  )}
                </div>
                {writable && h.status !== "revoked" && (
                  confirmRevoke === h.id ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <SmallButton variant="danger" disabled={busy} onClick={() => void revoke(h.id)}>Confirm</SmallButton>
                      <SmallButton disabled={busy} onClick={() => setConfirmRevoke(null)}>Cancel</SmallButton>
                    </div>
                  ) : (
                    <SmallButton variant="danger" onClick={() => setConfirmRevoke(h.id)}>Revoke</SmallButton>
                  )
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
