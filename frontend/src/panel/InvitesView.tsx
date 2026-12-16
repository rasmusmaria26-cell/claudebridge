import { useState, type FormEvent } from "react";
import type { WorkspaceInvite, WorkspaceInviteCreated, WorkspaceInvitePreview } from "../types/api";
import { panelClient, toPanelError } from "./client";
import { Empty, ErrorBox, Section, SmallButton, SubHeader } from "./parts";

const fieldCls =
  "h-7 w-full min-w-0 rounded-lg border border-line2 bg-canvas/75 px-2 text-[11.5px] text-ink placeholder:text-faint focus:border-accent/60";

function statusOf(inv: WorkspaceInvite): { label: string; active: boolean } {
  if (inv.revoked_at) return { label: "Revoked", active: false };
  if (Date.parse(inv.expires_at) <= Date.now()) return { label: "Expired", active: false };
  if (inv.max_uses !== null && inv.uses_count >= inv.max_uses) return { label: "Limit reached", active: false };
  return { label: "Active", active: true };
}

function defaultWebOrigin(apiServer: string | null): string {
  if (!apiServer) return "http://localhost:5173";
  if (/^http:\/\/(127\.0\.0\.1|localhost):8010$/i.test(apiServer)) return "http://localhost:5173";
  return apiServer;
}

/** Admin view inside the ORCA sidebar to create, copy, and revoke workspace invite links/tokens. */
export function InvitesView({
  invites,
  error,
  role,
  workspaceName,
  serverUrl,
  onBack,
  onRetry,
  onChanged,
}: {
  invites: WorkspaceInvite[];
  error: Error | null;
  role: "owner" | "admin" | "member" | "viewer" | null | undefined;
  workspaceName: string;
  serverUrl: string | null;
  onBack: () => void;
  onRetry: () => void;
  onChanged: () => void;
}) {
  const [inviteRole, setInviteRole] = useState("member");
  const [hours, setHours] = useState("168");
  const [maxUses, setMaxUses] = useState("5");
  const [label, setLabel] = useState("");
  const [domain, setDomain] = useState("");
  const [webOrigin, setWebOrigin] = useState(() => defaultWebOrigin(serverUrl));
  const [busy, setBusy] = useState(false);
  const [actErr, setActErr] = useState<Error | null>(null);
  const [created, setCreated] = useState<WorkspaceInviteCreated | null>(null);
  const [copied, setCopied] = useState<"token" | "link" | null>(null);

  async function generate(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setActErr(null);
    setCopied(null);
    try {
      const res = await panelClient.request<WorkspaceInviteCreated>("cb.createInvite", {
        role: inviteRole,
        expiresInHours: Number(hours),
        maxUses: maxUses ? Number(maxUses) : null,
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(domain.trim() ? { allowedDomain: domain.trim() } : {}),
      });
      setCreated(res);
      setLabel("");
      setDomain("");
      onChanged();
    } catch (err) {
      setActErr(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    if (busy) return;
    setBusy(true);
    setActErr(null);
    try {
      await panelClient.request("cb.revokeInvite", { id });
      onChanged();
    } catch (err) {
      setActErr(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  function copy(kind: "token" | "link", text: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(kind);
      setTimeout(() => setCopied((v) => (v === kind ? null : v)), 1500);
    }).catch(() => {});
  }

  const base = webOrigin.trim().replace(/\/+$/, "");
  const shareUrl = created ? (base ? `${base}/invite/${created.token}` : created.token) : "";

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="Invite teammates" onBack={onBack} />
      {actErr && <ErrorBox error={actErr} />}

      {created && (
        <div className="panel-card min-w-0 space-y-1.5 rounded-xl border border-accent/40 p-2.5" role="status">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <p className="min-w-0 flex-1 truncate text-[11.5px] font-semibold text-ink">
              Invite ready ({created.invite.role})
            </p>
            <SmallButton onClick={() => setCreated(null)}>Dismiss</SmallButton>
          </div>
          <p className="text-[10px] text-muted">
            Shown once for <span className="font-medium text-ink">{workspaceName}</span>. Teammates can paste either the web link or token inside ORCA.
          </p>
          <p className="break-all rounded-lg border border-line bg-canvas/75 px-2 py-1 font-mono text-[10px] text-ink">
            {shareUrl}
          </p>
          <div className="flex min-w-0 flex-wrap gap-1.5">
            <SmallButton variant="primary" className="min-w-[84px] flex-1 whitespace-nowrap" onClick={() => copy("link", shareUrl)}>
              {copied === "link" ? "Copied link" : "Copy link"}
            </SmallButton>
            <SmallButton className="min-w-[84px] flex-1 whitespace-nowrap" onClick={() => copy("token", created.token)}>
              {copied === "token" ? "Copied token" : "Copy token"}
            </SmallButton>
          </div>
        </div>
      )}

      <form onSubmit={generate} aria-label="Create invite link" className="panel-card min-w-0 space-y-2 rounded-xl p-2.5">
        <div className="grid grid-cols-2 gap-1.5">
          <label className="min-w-0 text-[10.5px] text-muted">
            Role
            <select aria-label="Invite role" value={inviteRole} onChange={(e) => setInviteRole(e.target.value)} className={`mt-0.5 ${fieldCls}`}>
              {(role === "owner" ? ["admin", "member", "viewer"] : ["member", "viewer"]).map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
          </label>
          <label className="min-w-0 text-[10.5px] text-muted">
            Expires
            <select aria-label="Expires in" value={hours} onChange={(e) => setHours(e.target.value)} className={`mt-0.5 ${fieldCls}`}>
              <option value="24">24 hours</option>
              <option value="168">7 days</option>
              <option value="720">30 days</option>
            </select>
          </label>
          <label className="min-w-0 text-[10.5px] text-muted">
            Max uses
            <select aria-label="Max uses" value={maxUses} onChange={(e) => setMaxUses(e.target.value)} className={`mt-0.5 ${fieldCls}`}>
              <option value="1">1 use</option>
              <option value="5">5 uses</option>
              <option value="25">25 uses</option>
              <option value="">Unlimited</option>
            </select>
          </label>
          <label className="min-w-0 text-[10.5px] text-muted">
            Domain lock
            <input aria-label="Domain lock" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="company.com" maxLength={253} className={`mt-0.5 ${fieldCls}`} />
          </label>
        </div>
        <label className="block min-w-0 text-[10.5px] text-muted">
          Label (optional)
          <input aria-label="Invite label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Frontend hire" maxLength={80} className={`mt-0.5 ${fieldCls}`} />
        </label>
        <label className="block min-w-0 text-[10.5px] text-muted">
          Dashboard URL
          <input aria-label="Dashboard URL" value={webOrigin} onChange={(e) => setWebOrigin(e.target.value)} placeholder="https://app.example.com" className={`mt-0.5 ${fieldCls}`} />
        </label>
        <SmallButton type="submit" variant="primary" disabled={busy} className="w-full">
          {busy ? "Generating…" : "Generate invite link"}
        </SmallButton>
      </form>

      <Section title="Active & past links" aside={invites.length}>
        {error ? (
          <ErrorBox error={error} onRetry={onRetry} />
        ) : invites.length === 0 ? (
          <Empty>No invite links created yet.</Empty>
        ) : (
          <ul className="min-w-0 space-y-1.5" aria-label="Invite links">
            {invites.map((inv) => {
              const st = statusOf(inv);
              return (
                <li key={inv.id} className="panel-row flex min-w-0 items-center justify-between gap-2 rounded-xl px-2.5 py-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[11.5px] font-medium text-ink">
                      {inv.label || `${inv.token_prefix}…`} · {inv.role}
                    </p>
                    <p className="truncate text-[10px] text-muted">
                      {inv.uses_count}{inv.max_uses !== null ? `/${inv.max_uses}` : ""} used · {st.label}
                      {inv.allowed_domain ? ` · @${inv.allowed_domain}` : ""}
                    </p>
                  </div>
                  {st.active && (
                    <SmallButton variant="danger" disabled={busy} aria-label={`Revoke ${inv.label || inv.token_prefix}`} onClick={() => void revoke(inv.id)}>
                      Revoke
                    </SmallButton>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}

/** Signed-in teammate view to paste an invite link or token and join another workspace. */
export function JoinInviteView({
  onBack,
  onJoin,
}: {
  onBack: () => void;
  onJoin: (token: string) => Promise<void>;
}) {
  const [token, setToken] = useState("");
  const [preview, setPreview] = useState<WorkspaceInvitePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  async function check() {
    if (!token.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setPreview(await panelClient.request<WorkspaceInvitePreview>("cb.previewInvite", { token: token.trim() }));
    } catch (err) {
      setPreview(null);
      setError(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  async function join(e: FormEvent) {
    e.preventDefault();
    if (!token.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onJoin(token.trim());
    } catch (err) {
      setError(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="Join workspace" onBack={onBack} />
      <form onSubmit={join} className="panel-card min-w-0 space-y-2 rounded-xl p-2.5" aria-label="Join workspace by invite">
        <label className="block min-w-0 text-[11px] text-muted">
          Invite link or token
          <input
            aria-label="Invite link or token"
            value={token}
            onChange={(e) => {
              setToken(e.target.value);
              setPreview(null);
            }}
            placeholder="cbwi_... or https://.../invite/cbwi_..."
            className={`mt-1 ${fieldCls}`}
          />
        </label>
        {preview && (
          <div role="status" className="rounded-lg border border-ok/35 bg-ok/10 px-2 py-1 text-[11px] text-ink">
            Join <span className="font-semibold">{preview.workspace_name}</span> as {preview.role}
          </div>
        )}
        {error && <ErrorBox error={error} />}
        <div className="flex min-w-0 flex-wrap gap-1.5">
          <SmallButton className="min-w-[68px] flex-1 whitespace-nowrap" disabled={busy || !token.trim()} onClick={() => void check()}>
            Check
          </SmallButton>
          <SmallButton type="submit" variant="primary" className="min-w-[104px] flex-1 whitespace-nowrap" disabled={busy || !token.trim()}>
            {busy ? "Joining…" : "Join workspace"}
          </SmallButton>
        </div>
      </form>
    </div>
  );
}
