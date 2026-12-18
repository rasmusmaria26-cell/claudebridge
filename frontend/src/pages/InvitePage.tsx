import { motion } from "framer-motion";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import BrandMark from "../components/BrandMark";
import { Button, Field, Input, LoadingRows, Tag } from "../components/ui";
import { useAuth } from "../context/AuthContext";
import { api, ApiError } from "../services/api";
import type { AuthConfig, WorkspaceInvitePreview } from "../types/api";

const WORKSPACE_KEY = "claudebridge.workspace";

function saveSelectedWorkspace(id: string) {
  try {
    localStorage.setItem(WORKSPACE_KEY, id);
  } catch {
    /* ignore */
  }
}

export default function InvitePage() {
  const { token: paramToken } = useParams();
  const [inviteToken] = useState(paramToken ?? "");
  const navigate = useNavigate();
  const { status, me, login, signup, reloadMe } = useAuth();

  const [preview, setPreview] = useState<WorkspaceInvitePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [config, setConfig] = useState<AuthConfig>({ signup_enabled: true, invite_code_required: false });

  const [mode, setMode] = useState<"signup" | "login">("signup");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (inviteToken && typeof window !== "undefined" && window.location.pathname.includes(inviteToken)) {
      window.history.replaceState(null, "", "/invite");
    }
  }, [inviteToken]);

  useEffect(() => {
    let cancelled = false;
    api.authConfig().then((c) => {
      if (!cancelled) {
        setConfig(c);
        if (!c.signup_enabled) setMode("login");
      }
    }).catch(() => undefined);

    if (!inviteToken) {
      setPreviewError("This invite link is invalid or has expired.");
      setPreviewLoading(false);
      return;
    }

    setPreviewLoading(true);
    setPreviewError(null);
    api
      .previewInvite(inviteToken)
      .then((data) => {
        if (!cancelled) setPreview(data);
      })
      .catch((err) => {
        if (cancelled) return;
        const apiErr = err as ApiError;
        if (apiErr.status === 0) setPreviewError("Can't reach the server. Check your connection and try again.");
        else setPreviewError("This invite link is invalid, revoked, or has expired.");
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [inviteToken]);

  async function acceptExisting() {
    setError(null);
    setBusy(true);
    try {
      const ws = await api.acceptInvite(inviteToken);
      saveSelectedWorkspace(ws.id);
      await reloadMe();
      navigate("/", { replace: true, state: { inviteJoined: true, joinedRole: ws.role } });
    } catch (err) {
      const apiErr = err as ApiError;
      setError(apiErr.message || "Could not join this workspace.");
    } finally {
      setBusy(false);
    }
  }

  async function submitAuth(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      let joinedRole = preview?.role;
      if (mode === "signup") {
        await signup(email, password, name, undefined, inviteToken);
      } else {
        await login(email, password);
        const ws = await api.acceptInvite(inviteToken);
        joinedRole = ws.role;
        saveSelectedWorkspace(ws.id);
        await reloadMe();
      }
      navigate("/", { replace: true, state: { inviteJoined: true, joinedRole } });
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 0) setError("Can't reach the server. Check your connection and try again.");
      else if (apiErr.code === "invalid_credentials") setError("That email and password don't match.");
      else if (apiErr.code === "signup_disabled") setError("Sign-ups are closed on this server. Sign in with an existing account or ask the owner.");
      else if (apiErr.code === "email_taken") setError("An account with this email already exists. Switch to Sign in & join.");
      else if (apiErr.code === "validation_error") setError("Use a valid email and a password of at least 12 characters.");
      else setError(apiErr.message || "Could not accept this invite.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative flex min-h-full flex-col justify-between px-6 py-7 md:px-14 md:py-10">
      <header className="liquid-pill mx-auto flex w-full max-w-4xl items-center justify-between rounded-full px-5 py-2.5">
        <div className="flex items-center gap-3">
          <BrandMark size={28} />
          <span className="font-display text-sm font-semibold tracking-tight text-ink">ClaudeBridge</span>
        </div>
        <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-muted">Workspace Invite</span>
      </header>

      <motion.main
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.24 }}
        className="mx-auto my-auto w-full max-w-md py-10"
      >
        <div className="liquid-glass space-y-6 rounded-3xl p-7 md:p-8">
          {previewLoading ? (
            <LoadingRows rows={3} label="Checking invite" />
          ) : previewError || !preview ? (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-bad">Invite Unavailable</p>
                <h1 className="font-display text-2xl font-semibold tracking-tight text-ink">Invite link unavailable</h1>
                <p role="alert" className="text-sm text-muted">
                  {previewError ?? "This invite link is invalid or has expired."}
                </p>
              </div>
              <p className="text-xs text-faint">Ask a workspace owner or admin to generate a fresh invite link for you.</p>
              <Link
                to={status === "authenticated" ? "/" : "/login"}
                className="glass-button inline-flex h-10 w-full items-center justify-center rounded-xl text-sm font-medium text-ink"
              >
                {status === "authenticated" ? "Back to workspace" : "Go to sign in"}
              </Link>
            </div>
          ) : (
            <>
              <div className="space-y-2 border-b border-white/10 pb-4">
                <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-accent">You're Invited</p>
                <h1 className="font-display text-2xl font-semibold tracking-tight text-ink">
                  Join {preview.workspace_name}
                </h1>
                <p className="text-sm text-muted">
                  {preview.inviter_name ? `${preview.inviter_name} invited you` : "You were invited"} to join as{" "}
                  <Tag>{preview.role}</Tag>
                </p>
                <div className="flex flex-wrap gap-2 pt-1 text-xs text-faint">
                  {preview.allowed_domain && (
                    <span className="rounded-md border border-white/12 bg-white/[0.04] px-2 py-0.5 font-mono text-[11px] text-muted">
                      Requires @{preview.allowed_domain}
                    </span>
                  )}
                  <span>Expires {new Date(preview.expires_at).toLocaleDateString()}</span>
                </div>
              </div>

              {status === "authenticated" && me ? (
                <div className="space-y-4">
                  <div className="liquid-glass-soft rounded-xl p-3.5 text-sm">
                    <p className="text-xs text-muted">Signed in as</p>
                    <p className="font-medium text-ink">{me.user.display_name}</p>
                    <p className="text-xs text-muted">{me.user.email}</p>
                  </div>
                  {error && (
                    <p role="alert" className="rounded-xl border border-bad/35 bg-bad/15 px-3.5 py-2.5 text-sm text-bad">
                      {error}
                    </p>
                  )}
                  <Button type="button" variant="primary" className="h-10 w-full rounded-xl" disabled={busy} onClick={() => void acceptExisting()}>
                    {busy ? "Joining…" : `Join ${preview.workspace_name}`}
                  </Button>
                </div>
              ) : (
                <>
                  <form onSubmit={submitAuth} className="space-y-5" aria-label={mode === "signup" ? "Create account and join" : "Sign in and join"}>
                    <div className="space-y-4">
                      {mode === "signup" && (
                        <Field label="Name">
                          {(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required autoComplete="name" />}
                        </Field>
                      )}
                      <Field label="Email" hint={preview.allowed_domain ? `Must be an @${preview.allowed_domain} address.` : undefined}>
                        {(id) => <Input id={id} type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />}
                      </Field>
                      <Field label="Password" hint={mode === "signup" ? "At least 12 characters." : undefined}>
                        {(id) => (
                          <Input
                            id={id}
                            type="password"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            required
                            minLength={mode === "signup" ? 12 : undefined}
                            autoComplete={mode === "signup" ? "new-password" : "current-password"}
                          />
                        )}
                      </Field>
                    </div>

                    {error && (
                      <p role="alert" className="rounded-xl border border-bad/35 bg-bad/15 px-3.5 py-2.5 text-sm text-bad">
                        {error}
                      </p>
                    )}

                    <Button type="submit" variant="primary" className="h-10 w-full rounded-xl" disabled={busy}>
                      {busy ? "One moment…" : mode === "signup" ? "Create account & join" : "Sign in & join"}
                    </Button>
                  </form>

                  {config.signup_enabled && (
                    <p className="text-center text-xs text-muted">
                      {mode === "signup" ? "Already have an account?" : "Need a new account?"}{" "}
                      <button
                        type="button"
                        className="font-medium text-accent hover:underline"
                        onClick={() => {
                          setMode(mode === "signup" ? "login" : "signup");
                          setError(null);
                        }}
                      >
                        {mode === "signup" ? "Sign in & join" : "Create account & join"}
                      </button>
                    </p>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </motion.main>

      <footer className="mx-auto flex w-full max-w-4xl items-center justify-between border-t border-white/10 pt-5 font-mono text-[10px] uppercase tracking-[0.14em] text-faint">
        <span>Neutral Agent Control Layer</span>
        <span>Audit · Memory · Approvals</span>
      </footer>
    </div>
  );
}
