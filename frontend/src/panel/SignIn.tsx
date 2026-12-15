import { useState, type FormEvent } from "react";
import { toPanelError } from "./client";
import { ErrorBox, SmallButton } from "./parts";

const inputCls =
  "mt-1 h-8 w-full min-w-0 rounded-lg border border-line2 bg-canvas/70 px-2.5 text-xs placeholder:text-faint transition-colors focus:border-accent/60";

/** The password lives only in the DOM input: it is read once on submit and the field is cleared straight away. */
export default function SignIn({
  servers,
  onSignIn,
}: {
  servers: { local: string; hosted: string | null; current: string | null };
  onSignIn: (input: { email: string; password: string; serverUrl?: string }) => Promise<void>;
}) {
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  // Start on whichever server was used last; with nothing remembered, local.
  const [target, setTarget] = useState<"local" | "hosted">(servers.hosted && servers.current === servers.hosted ? "hosted" : "local");

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const email = String(data.get("email") ?? "").trim();
    const password = String(data.get("password") ?? "");
    const serverUrl = target === "local" ? servers.local : String(data.get("server") ?? "").trim();
    (form.elements.namedItem("password") as HTMLInputElement).value = "";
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
        <h2 className="text-[13px] font-semibold text-ink">Sign in</h2>
        <p className="text-[11px] text-muted">Connect to your local or hosted ClaudeBridge server.</p>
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
      <label className="block min-w-0 text-[11px] font-medium text-muted">
        Email
        <input name="email" type="email" autoComplete="username" className={inputCls} />
      </label>
      <label className="block min-w-0 text-[11px] font-medium text-muted">
        Password
        <input name="password" type="password" autoComplete="current-password" className={inputCls} />
      </label>
      {error && <ErrorBox error={error} />}
      <SmallButton type="submit" variant="primary" disabled={busy} className="h-8 w-full font-semibold">
        {busy ? "Signing in…" : "Sign in"}
      </SmallButton>
    </form>
  );
}
