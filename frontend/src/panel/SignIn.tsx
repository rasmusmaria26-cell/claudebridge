import { useEffect, useRef, useState, type FormEvent } from "react";
import type { WorkspaceInvitePreview } from "../types/api";
import { panelClient, toPanelError } from "./client";
import { ErrorBox, SmallButton } from "./parts";

const inputCls =
  "mt-1 h-8 w-full min-w-0 rounded-lg border border-line2 bg-canvas/70 px-2.5 text-xs placeholder:text-faint transition-colors focus:border-accent/60";

/** The public hosted server offered as a one-click preset. It is never filled in or used without the user clicking it. */
export const OFFICIAL_HOSTED_SERVER = "https://claudebridge-backend-sg.onrender.com";

interface AuthConfigAnswer {
  signup_enabled: boolean;
  invite_code_required: boolean;
  unknown?: boolean;
}

/** A server address worth asking about: https anywhere, http only for localhost. Anything else is not sent to the worker yet. */
function askableServer(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.username || u.password || u.search || u.hash || !u.hostname) return null;
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    return u.protocol === "https:" || (u.protocol === "http:" && local) ? u.origin : null;
  } catch {
    return null;
  }
}

type Mode = "signin" | "signup" | "invite";

/** The password lives only in the DOM input: it is read once on submit and the field is cleared straight away. */
export default function SignIn({
  servers,
  onSignIn,
  onJoinInvite,
  onSignUp,
}: {
  servers: { local: string; hosted: string | null; current: string | null };
  onSignIn: (input: { email: string; password: string; serverUrl?: string }) => Promise<void>;
  onSignUp?: (input: { email: string; password: string; displayName: string; inviteCode?: string; serverUrl?: string }) => Promise<void>;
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
  const [mode, setMode] = useState<Mode>("signin");
  const inviteOpen = mode === "invite";
  const [hostedUrl, setHostedUrl] = useState(servers.hosted ?? "");
  const [config, setConfig] = useState<AuthConfigAnswer | null>(null);
  const configSeq = useRef(0);
  const targetUrl = target === "local" ? servers.local : askableServer(hostedUrl);
  const [inviteMode, setInviteMode] = useState<"signup" | "login">("signup");
  const [token, setToken] = useState("");
  const [preview, setPreview] = useState<WorkspaceInvitePreview | null>(null);
  const [checking, setChecking] = useState(false);

  // Ask the server which sign-up fields it needs whenever the target changes. A late answer for an earlier
  // target is dropped, and any failure leaves the form usable (the server still enforces its own rules).
  useEffect(() => {
    setConfig(null);
    if (!onSignUp || !targetUrl) return;
    const mine = ++configSeq.current;
    const timer = setTimeout(() => {
      panelClient
        .request<AuthConfigAnswer>("cb.authConfig", { serverUrl: targetUrl })
        .then((c) => {
          if (mine === configSeq.current) setConfig(c);
        })
        .catch(() => {
          if (mine === configSeq.current) setConfig({ signup_enabled: true, invite_code_required: false, unknown: true });
        });
    }, 400);
    return () => clearTimeout(timer);
  }, [targetUrl, onSignUp]);

  const signupOpen = mode === "signup";
  const signupClosed = signupOpen && config?.signup_enabled === false;
  const needsInviteCode = signupOpen && config?.invite_code_required === true;

  function describe(err: unknown): Error {
    const e = toPanelError(err);
    const friendly: Record<string, string> = {
      signup_disabled: "Sign-ups are closed on this server. Ask a workspace owner for an invite link.",
      invalid_invite_code: "That invite code is not valid.",
      email_taken: "An account with this email already exists. Try signing in instead.",
      validation_error: "Use a valid email and a password of at least 12 characters.",
      upstream_unreachable: "Can't reach the server. Check the address and your connection.",
    };
    return friendly[e.code] ? new Error(friendly[e.code]) : e;
  }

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

    if (signupOpen) {
      const inviteCode = String(data.get("inviteCode") ?? "").trim();
      if (signupClosed) return setError(describe({ code: "signup_disabled", message: "" }));
      if (!displayName) return setError(new Error("Enter your name"));
      if (!email) return setError(new Error("Enter your email"));
      if (password.length < 12) return setError(new Error("Use a password of at least 12 characters"));
      if (needsInviteCode && !inviteCode) return setError(new Error("This server needs an invite code to sign up"));
      if (target === "hosted" && !serverUrl) return setError(new Error("Enter the hosted server address, or use the official server"));
      setBusy(true);
      setError(null);
      try {
        await onSignUp?.({ email, password, displayName, ...(inviteCode ? { inviteCode } : {}), ...(serverUrl ? { serverUrl } : {}) });
      } catch (err) {
        setError(describe(err));
      } finally {
        setBusy(false);
      }
      return;
    }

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
    if (target === "hosted" && !serverUrl) {
      setError(new Error("Enter the hosted server address, or use the official server"));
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
        <h2 className="text-[13px] font-semibold text-ink">{inviteOpen ? "Join with invite" : signupOpen ? "Create an account" : "Sign in"}</h2>
        <p className="text-[11px] text-muted">
          {inviteOpen
            ? "Paste a shareable workspace invite link or cbwi_ token."
            : signupOpen
              ? "Create your ClaudeBridge account and workspace without leaving ORCA."
              : "Connect to your local or hosted ClaudeBridge server."}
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
          <input
            name="server"
            type="url"
            value={hostedUrl}
            onChange={(e) => setHostedUrl(e.target.value)}
            placeholder={OFFICIAL_HOSTED_SERVER}
            className={inputCls}
          />
          {hostedUrl.trim() !== OFFICIAL_HOSTED_SERVER && (
            <button
              type="button"
              onClick={() => setHostedUrl(OFFICIAL_HOSTED_SERVER)}
              className="mt-1 cursor-pointer text-[11px] font-medium text-accent hover:underline"
            >
              Use the official hosted server
            </button>
          )}
        </label>
      )}
      {signupClosed && (
        <p role="status" className="rounded-lg border border-warn/35 bg-warn/10 px-2.5 py-1.5 text-[11px] text-ink">
          Sign-ups are closed on this server. Ask a workspace owner for an invite link, then use "Have an invite?" below.
        </p>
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
      {signupOpen && !signupClosed && (
        <label className="block min-w-0 text-[11px] font-medium text-muted">
          Name
          <input name="displayName" autoComplete="name" className={inputCls} />
        </label>
      )}
      <label className="block min-w-0 text-[11px] font-medium text-muted">
        Email
        <input name="email" type="email" autoComplete="username" className={inputCls} />
      </label>
      <label className="block min-w-0 text-[11px] font-medium text-muted">
        Password{(inviteOpen && inviteMode === "signup") || signupOpen ? " (12+ chars)" : ""}
        <input
          name="password"
          type="password"
          autoComplete={(inviteOpen && inviteMode === "signup") || signupOpen ? "new-password" : "current-password"}
          className={inputCls}
        />
      </label>
      {needsInviteCode && !signupClosed && (
        <label className="block min-w-0 text-[11px] font-medium text-muted">
          Invite code (required by this server)
          <input name="inviteCode" autoComplete="off" className={inputCls} />
        </label>
      )}
      {error && <ErrorBox error={error} />}
      <SmallButton type="submit" variant="primary" disabled={busy || signupClosed} className="h-8 w-full font-semibold">
        {busy
          ? inviteOpen
            ? "Joining…"
            : signupOpen
              ? "Creating account…"
              : "Signing in…"
          : inviteOpen
            ? inviteMode === "signup"
              ? "Create account & join"
              : "Sign in & join"
            : signupOpen
              ? "Create account"
              : "Sign in"}
      </SmallButton>
      {onSignUp && !inviteOpen && (
        <button
          type="button"
          onClick={() => {
            setMode(signupOpen ? "signin" : "signup");
            setError(null);
          }}
          className="block w-full cursor-pointer pt-0.5 text-center text-[11px] font-medium text-accent hover:underline"
        >
          {signupOpen ? "Already have an account? Sign in" : "New here? Create an account"}
        </button>
      )}
      {onJoinInvite && (
        <button
          type="button"
          onClick={() => {
            setMode(inviteOpen ? "signin" : "invite");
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
