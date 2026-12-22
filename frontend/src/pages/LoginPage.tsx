import { motion } from "framer-motion";
import { useEffect, useState, type FormEvent } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import BrandMark from "../components/BrandMark";
import { Button, Field, Input } from "../components/ui";
import { useAuth } from "../context/AuthContext";
import { safeNextPath } from "../lib/safeNext";
import { api, ApiError } from "../services/api";
import type { AuthConfig } from "../types/api";

const PILLARS = [
  ["01", "Persistent messaging & handoffs"],
  ["02", "Independent task verification"],
  ["03", "Shared memory & approved decisions"],
  ["04", "Human sign-off on sensitive writes"],
] as const;

function BridgeMotif() {
  return (
    <svg width="136" height="32" viewBox="0 0 136 32" fill="none" aria-hidden className="text-accent">
      <circle cx="8" cy="24" r="3.25" fill="currentColor" />
      <circle cx="8" cy="24" r="7.5" stroke="currentColor" strokeOpacity="0.28" />
      <path d="M12 22C38 3 98 3 124 22" stroke="currentColor" strokeWidth="1.4" strokeDasharray="3 3" strokeOpacity="0.72" />
      <circle cx="68" cy="8.5" r="2.5" fill="currentColor" fillOpacity="0.9" />
      <circle cx="128" cy="24" r="3.25" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

export default function LoginPage() {
  const { status, login, signup } = useAuth();
  const [params] = useSearchParams();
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

  if (status === "authenticated") return <Navigate to={safeNextPath(params.get("next"))} replace />;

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
    <div className="relative flex min-h-full flex-col justify-between px-6 py-7 md:px-14 md:py-10">
      <header className="liquid-pill mx-auto flex w-full max-w-6xl items-center justify-between rounded-full px-5 py-2.5">
        <div className="flex items-center gap-3">
          <BrandMark size={28} />
          <span className="font-display text-sm font-semibold tracking-tight text-ink">ClaudeBridge</span>
        </div>
        <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-muted">Spatial Control Plane</span>
      </header>

      <motion.main
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.28 }}
        className="mx-auto my-auto grid w-full max-w-6xl items-center gap-14 py-12 lg:grid-cols-[1.15fr_0.85fr] lg:gap-20"
      >
        <section className="hidden space-y-10 lg:block">
          <div className="space-y-6">
            <BridgeMotif />
            <h1 className="font-display text-5xl font-semibold leading-[1.06] tracking-[-0.035em] text-ink">
              Autonomous agents.
              <span className="block bg-gradient-to-r from-accent via-[#ffb8b0] to-info bg-clip-text text-transparent">
                Human command.
              </span>
            </h1>
            <p className="max-w-md text-base leading-relaxed text-muted">
              Coordinate independent Claude Code agents across machines with shared decision memory, structured task review, and explicit approval gates.
            </p>
          </div>

          <ul className="max-w-md divide-y divide-white/10 border-t border-white/10">
            {PILLARS.map(([num, label]) => (
              <li key={num} className="flex items-center gap-5 py-3.5 text-sm text-ink/90">
                <span className="font-mono text-[11px] text-accent">{num}</span>
                <span>{label}</span>
              </li>
            ))}
          </ul>
        </section>

        <section className="mx-auto w-full max-w-md lg:mx-0">
          <div className="mb-8 space-y-2 lg:hidden">
            <BrandMark size={38} />
            <h1 className="font-display text-3xl font-semibold tracking-tight text-ink">ClaudeBridge</h1>
            <p className="text-sm text-muted">Coordinate your Claude Code agents</p>
          </div>

          <div className="liquid-glass rounded-3xl p-7 md:p-8">
            <form
              onSubmit={submit}
              className="space-y-6"
              aria-label={mode === "login" ? "Sign in" : "Create account"}
            >
              <div className="space-y-1 border-b border-white/10 pb-4">
                <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-accent">Operator Access</p>
                <h2 className="font-display text-2xl font-semibold tracking-tight text-ink">
                  {mode === "login" ? "Sign in" : "Create your account"}
                </h2>
              </div>

              <div className="space-y-5">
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
              </div>

              {error && (
                <p role="alert" className="rounded-xl border border-bad/35 bg-bad/15 px-3.5 py-2.5 text-sm text-bad backdrop-blur-md">
                  {error}
                </p>
              )}

              <Button type="submit" variant="primary" className="h-10 w-full rounded-xl" disabled={busy}>
                {busy ? "One moment…" : mode === "login" ? "Sign in" : "Create account"}
              </Button>
            </form>

            {(config.signup_enabled || mode === "signup") && (
              <p className="mt-6 text-center text-xs text-muted">
                {mode === "login" ? "New here?" : "Already have an account?"}{" "}
                <button type="button" className="font-medium text-accent hover:underline" onClick={() => { setMode(mode === "login" ? "signup" : "login"); setError(null); }}>
                  {mode === "login" ? "Create an account" : "Sign in"}
                </button>
              </p>
            )}
          </div>
        </section>
      </motion.main>

      <footer className="mx-auto flex w-full max-w-6xl items-center justify-between border-t border-white/10 pt-5 font-mono text-[10px] uppercase tracking-[0.14em] text-faint">
        <span>Neutral Agent Control Layer</span>
        <span>Audit · Memory · Approvals</span>
      </footer>
    </div>
  );
}
