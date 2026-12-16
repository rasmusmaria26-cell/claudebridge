import { useState, type FormEvent } from "react";
import type { WorkspaceInvitePreview } from "../types/api";
import { panelClient, toPanelError } from "./client";
import { ErrorBox, SmallButton } from "./parts";

const inputCls =
  "mt-1 h-8 w-full min-w-0 rounded-lg border border-line2 bg-canvas/70 px-2.5 text-xs placeholder:text-faint transition-colors focus:border-accent/60";

/** The password lives only in the DOM input: it is read once on submit and the field is cleared straight away. */
export default function SignIn({
  servers,
  onSignIn,
  onJoinInvite,
}: {
  servers: { local: string; hosted: string | null; current: string | null };
  onSignIn: (input: { email: string; password: string; serverUrl?: string }) => Promise<void>;
  onJoinInvite?: (input: {
    token: string;
    mode: "signup" | "login";
    serverUrl?: string;
    email: string;
    password: string;
    displayName?: string;
  }) => Promise<void>;
}) {
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  // Start on whichever server was used last; with nothing remembered, local.
  const [target, setTarget] = useState<"local" | "hosted">(servers.hosted && servers.current === servers.hosted ? "hosted" : "local");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteMode, setInviteMode] = useState<"signup" | "login">("signup");
  const [token, setToken] = useState("");
  const [preview, setPreview] = useState<WorkspaceInvitePreview | null>(null);
  const [checking, setChecking] = useState(false);

  async function checkInvite(form: HTMLFormElement | null) {
    const raw = token.trim();
    if (!raw) {
      setError(new Error("Paste an invite link or token first"));
      return;
    }
    const serverInput = form?.elements.namedItem("server") as HTMLInputElement | null;
    const serverUrl = target === "local" ? servers.local : String(serverInput?.value ?? "").trim();
    setChecking(true);
    setError(null);
    try {
      const p = await panelClient.request<WorkspaceInvitePreview>("cb.previewInvite", {
        token: raw,
        ...(serverUrl ? { serverUrl } : {}),
      });
      setPreview(p);
    } catch (err) {
      setPreview(null);
      setError(toPanelError(err));
    } finally {
      setChecking(false);
    }
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const email = String(data.get("email") ?? "").trim();
    const password = String(data.get("password") ?? "");
    const displayName = String(data.get("displayName") ?? "").trim();
    const serverUrl = target === "local" ? servers.local : String(data.get("server") ?? "").trim();
    (form.elements.namedItem("password") as HTMLInputElement).value = "";

    if (inviteOpen) {
      if (!token.trim()) return setError(new Error("Paste an invite link or token"));
      if (inviteMode === "signup" && !displayName) return setError(new Error("Enter your name"));
      if (!email || !password) return setError(new Error("Enter your email and password"));
      if (inviteMode === "signup" && password.length < 12) return setError(new Error("Use a password of at least 12 characters"));
      setBusy(true);
      setError(null);
      try {
        await onJoinInvite?.({
          token: token.trim(),
          mode: inviteMode,
          ...(serverUrl ? { serverUrl } : {}),
          email,
          password,
          ...(inviteMode === "signup" ? { displayName } : {}),
        });
      } catch (err) {
        setError(toPanelError(err));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!email || !password) {
      setError(new Error("Enter your email and password"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSignIn({ email, password, ...(serverUrl ? { serverUrl } : {}) });
    } catch (err) {
      setError(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="panel-card min-w-0 space-y-2.5 rounded-xl p-3" autoComplete="off">
      <div className="space-y-0.5">
        <h2 className="text-[13px] font-semibold text-ink">{inviteOpen ? "Join with invite" : "Sign in"}</h2>
        <p className="text-[11px] text-muted">
          {inviteOpen ? "Paste a shareable workspace invite link or cbwi_ token." : "Connect to your local or hosted ClaudeBridge server."}
        </p>
      </div>
      <div role="radiogroup" aria-label="Server" className="grid grid-cols-2 gap-1 rounded-lg border border-line2 bg-canvas/70 p-0.5">
        {(["local", "hosted"] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="radio"
            aria-checked={target === t}
            onClick={() => setTarget(t)}
            className={`h-7 rounded-md text-[11px] font-medium capitalize transition-colors ${target === t ? "bg-accent/20 text-ink" : "text-muted hover:text-ink"}`}
          >
            {t}
          </button>
        ))}
      </div>
      {target === "local" ? (
        <p className="truncate text-[11px] text-faint">{servers.local}</p>
      ) : (
        <label className="block min-w-0 text-[11px] font-medium text-muted">
          Hosted server
          <input name="server" type="url" defaultValue={servers.hosted ?? ""} placeholder="https://claudebridge-backend.onrender.com" className={inputCls} />
        </label>
      )}
      {inviteOpen && (
        <div className="min-w-0 space-y-2">
          <label className="block min-w-0 text-[11px] font-medium text-muted">
            Invite link or token
            <div className="mt-1 flex min-w-0 gap-1">
              <input
                name="inviteToken"
                value={token}
                onChange={(e) => {
                  setToken(e.target.value);
                  setPreview(null);
                }}
                placeholder="cbwi_... or https://.../invite/cbwi_..."
                className="h-8 min-w-0 flex-1 rounded-lg border border-line2 bg-canvas/70 px-2 text-xs placeholder:text-faint focus:border-accent/60"
              />
              <SmallButton
                className="h-8 shrink-0"
                disabled={checking || !token.trim()}
                onClick={(e) => void checkInvite(e.currentTarget.form)}
              >
                {checking ? "…" : "Check"}
              </SmallButton>
            </div>
          </label>
          {preview && (
            <div role="status" className="rounded-lg border border-ok/35 bg-ok/10 px-2.5 py-1.5 text-[11px] text-ink">
              <p className="truncate font-semibold">
                Join {preview.workspace_name} ({preview.role})
              </p>
              {preview.allowed_domain && <p className="text-[10px] text-muted">Requires @{preview.allowed_domain} email</p>}
            </div>
          )}
          <div role="radiogroup" aria-label="Account mode" className="grid grid-cols-2 gap-1 rounded-lg border border-line2 bg-canvas/70 p-0.5">
            {(
              [
                ["signup", "New account"],
                ["login", "Existing"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={inviteMode === m}
                onClick={() => {
                  setInviteMode(m);
                  setError(null);
                }}
                className={`h-7 rounded-md text-[11px] font-medium transition-colors ${inviteMode === m ? "bg-accent/20 text-ink" : "text-muted hover:text-ink"}`}
              >
                {label}
              </button>
            ))}
          </div>
          {inviteMode === "signup" && (
            <label className="block min-w-0 text-[11px] font-medium text-muted">
              Name
              <input name="displayName" autoComplete="name" className={inputCls} />
            </label>
          )}
        </div>
      )}
      <label className="block min-w-0 text-[11px] font-medium text-muted">
        Email
        <input name="email" type="email" autoComplete="username" className={inputCls} />
      </label>
      <label className="block min-w-0 text-[11px] font-medium text-muted">
        Password{inviteOpen && inviteMode === "signup" ? " (12+ chars)" : ""}
        <input name="password" type="password" autoComplete={inviteOpen && inviteMode === "signup" ? "new-password" : "current-password"} className={inputCls} />
      </label>
      {error && <ErrorBox error={error} />}
      <SmallButton type="submit" variant="primary" disabled={busy} className="h-8 w-full font-semibold">
        {busy ? (inviteOpen ? "Joining…" : "Signing in…") : inviteOpen ? (inviteMode === "signup" ? "Create account & join" : "Sign in & join") : "Sign in"}
      </SmallButton>
      {onJoinInvite && (
        <button
          type="button"
          onClick={() => {
            setInviteOpen((v) => !v);
            setError(null);
          }}
          className="block w-full cursor-pointer pt-0.5 text-center text-[11px] font-medium text-accent hover:underline"
        >
          {inviteOpen ? "Back to regular sign in" : "Have an invite? Join with link or token"}
        </button>
      )}
    </form>
  );
}
