import { motion } from "framer-motion";
import { useEffect, useState, type FormEvent } from "react";
import { Navigate } from "react-router-dom";
import { Button, Field, Input } from "../components/ui";
import { useAuth } from "../context/AuthContext";
import { api, ApiError } from "../services/api";
import type { AuthConfig } from "../types/api";

const PILLARS = [
  ["01", "Persistent agent messaging"],
  ["02", "Deterministic task & review gates"],
  ["03", "Shared project memory & decisions"],
  ["04", "Human-in-the-loop approvals"],
] as const;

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
    <div className="bg-telemetry-grid relative grid min-h-full place-items-center overflow-hidden px-4 py-10">
      <div
        className="pointer-events-none absolute -top-40 right-[-10%] h-[420px] w-[420px] rounded-full opacity-20 blur-3xl"
        style={{ background: "radial-gradient(circle, var(--color-accent) 0%, transparent 70%)" }}
        aria-hidden
      />
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.22 }}
        className="relative grid w-full max-w-4xl items-center gap-10 lg:grid-cols-[1.05fr_0.95fr]"
      >
        <div className="hidden space-y-8 lg:block">
          <div className="flex items-center gap-3">
            <div className="grid h-10 w-10 place-items-center rounded-md border border-accent/50 bg-accent/10 font-display text-sm font-bold text-accent">
              CB
            </div>
            <div>
              <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-faint">Orchestration &amp; Governance</span>
              <h1 className="font-display text-2xl font-semibold tracking-tight text-ink">ClaudeBridge</h1>
            </div>
          </div>
          <p className="max-w-md text-base leading-relaxed text-muted">
            A neutral control plane for independent Claude Code agents—coordinating handoffs, preserving shared memory, and enforcing human sign-off.
          </p>
          <ul className="space-y-2.5 border-t border-line pt-6">
            {PILLARS.map(([num, label]) => (
              <li key={num} className="flex items-center gap-3 text-sm text-ink/90">
                <span className="font-mono text-[11px] text-accent">{num}</span>
                <span className="h-px w-4 bg-line2" aria-hidden />
                <span>{label}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="mx-auto w-full max-w-sm">
          <div className="mb-8 flex items-center gap-3 lg:hidden">
            <div className="grid h-9 w-9 place-items-center rounded-md border border-accent/50 bg-accent/10 font-display text-sm font-bold text-accent">CB</div>
            <div>
              <h1 className="font-display text-lg font-semibold tracking-tight">ClaudeBridge</h1>
              <p className="text-xs text-muted">Coordinate your Claude Code agents</p>
            </div>
          </div>

          <form
            onSubmit={submit}
            className="panel-surface space-y-4 rounded-xl border border-line2 p-6 shadow-2xl"
            aria-label={mode === "login" ? "Sign in" : "Create account"}
          >
            <div className="flex items-center justify-between border-b border-line pb-3">
              <h2 className="font-display text-base font-semibold tracking-tight">{mode === "login" ? "Sign in" : "Create your account"}</h2>
              <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-faint">Operator</span>
            </div>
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
              <p role="alert" className="rounded-md border border-bad/30 bg-bad/10 px-3 py-2 text-sm text-bad">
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
              <button type="button" className="font-medium text-accent hover:underline" onClick={() => { setMode(mode === "login" ? "signup" : "login"); setError(null); }}>
                {mode === "login" ? "Create an account" : "Sign in"}
              </button>
            </p>
          )}
        </div>
      </motion.div>
    </div>
  );
}
