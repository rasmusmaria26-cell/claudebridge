import { useEffect, useState, type FormEvent } from "react";
import { Navigate } from "react-router-dom";
import { Button, Field, Input } from "../components/ui";
import { useAuth } from "../context/AuthContext";
import { api, ApiError } from "../services/api";
import type { AuthConfig } from "../types/api";

export default function LoginPage() {
  const { status, login, signup } = useAuth();
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState("");
  // If the config cannot be fetched, assume the defaults; the server enforces the real rules.
  const [config, setConfig] = useState<AuthConfig>({ signup_enabled: true, invite_code_required: false });
  useEffect(() => {
    api.authConfig().then(setConfig).catch(() => undefined);
  }, []);

  if (status === "authenticated") return <Navigate to="/" replace />;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === "login") await login(email, password);
      else await signup(email, password, name, invite || undefined);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 0) setError("Can't reach the server. Check your connection and try again.");
      else if (apiErr.code === "invalid_credentials") setError("That email and password don't match.");
      else if (apiErr.code === "signup_disabled") setError("Sign-ups are closed on this server. Ask the workspace owner to add you.");
      else if (apiErr.code === "invalid_invite_code") setError("That invite code is not valid.");
      else if (apiErr.code === "email_taken") setError("An account with this email already exists.");
      else if (apiErr.code === "validation_error") setError("Use a valid email and a password of at least 12 characters.");
      else setError(apiErr.message || "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-full place-items-center px-4">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex items-center gap-3">
          <div className="grid h-9 w-9 place-items-center rounded-md border border-accent/40 text-sm font-semibold text-accent">CB</div>
          <div>
            <h1 className="text-lg font-semibold tracking-tight">ClaudeBridge</h1>
            <p className="text-xs text-muted">Coordinate your Claude Code agents</p>
          </div>
        </div>
        <form onSubmit={submit} className="space-y-4 rounded-xl border border-line bg-surface p-6" aria-label={mode === "login" ? "Sign in" : "Create account"}>
          <h2 className="text-sm font-semibold">{mode === "login" ? "Sign in" : "Create your account"}</h2>
          {mode === "signup" && (
            <Field label="Name">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required autoComplete="name" />}</Field>
          )}
          {mode === "signup" && config.invite_code_required && (
            <Field label="Invite code">{(id) => <Input id={id} value={invite} onChange={(e) => setInvite(e.target.value)} required autoComplete="off" />}</Field>
          )}
          <Field label="Email">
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
                autoComplete={mode === "login" ? "current-password" : "new-password"}
              />
            )}
          </Field>
          {error && (
            <p role="alert" className="text-sm text-bad">
              {error}
            </p>
          )}
          <Button type="submit" variant="primary" className="w-full" disabled={busy}>
            {busy ? "One moment…" : mode === "login" ? "Sign in" : "Create account"}
          </Button>
        </form>
        {(config.signup_enabled || mode === "signup") && (
        <p className="mt-4 text-center text-xs text-muted">
          {mode === "login" ? "New here?" : "Already have an account?"}{" "}
          <button type="button" className="text-accent hover:underline" onClick={() => { setMode(mode === "login" ? "signup" : "login"); setError(null); }}>
            {mode === "login" ? "Create an account" : "Sign in"}
          </button>
        </p>
        )}
      </div>
    </div>
  );
}
