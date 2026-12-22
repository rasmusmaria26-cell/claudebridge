import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { Button, Field, Input, LoadingRows, PageHeader, Panel, Select } from "../components/ui";
import { useWorkspace } from "../context/WorkspaceContext";
import { agoText, buildLoopbackUrl, normalizeCode, redirector } from "../lib/pairing";
import { api, ApiError } from "../services/api";
import type { HostPairLookup } from "../types/api";

type Phase = "lookup" | "notfound" | "review" | "approving" | "approved" | "denied" | "error";

function CodeEntry({ initial = "" }: { initial?: string }) {
  const [, setParams] = useSearchParams();
  const [value, setValue] = useState(initial);
  function submit(e: FormEvent) {
    e.preventDefault();
    const code = normalizeCode(value);
    if (code.length > 0) setParams({ code: value.trim() });
  }
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2" aria-label="Enter pairing code">
      <div className="min-w-44 flex-1">
        <Field label="Code from the runner" hint="Shown on the computer you are pairing, like ABCD-EFGH.">
          {(id) => <Input id={id} value={value} onChange={(e) => setValue(e.target.value)} placeholder="ABCD-EFGH" maxLength={16} autoComplete="off" autoCapitalize="characters" spellCheck={false} />}
        </Field>
      </div>
      <Button type="submit" variant="primary" disabled={normalizeCode(value).length === 0}>Continue</Button>
    </form>
  );
}

export default function PairPage() {
  const [params] = useSearchParams();
  const code = (params.get("code") ?? "").trim();
  const { workspace, workspaces } = useWorkspace();

  const [phase, setPhase] = useState<Phase>("lookup");
  const [lookup, setLookup] = useState<HostPairLookup | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [workspaceId, setWorkspaceId] = useState(workspace.id);
  const [hostName, setHostName] = useState("");
  const [replace, setReplace] = useState(true);
  const [typed, setTyped] = useState("");

  const load = useCallback(() => {
    if (!code) return () => undefined;
    let cancelled = false;
    setPhase("lookup");
    setMessage(null);
    api
      .hostPairLookup(code)
      .then((res) => {
        if (cancelled) return;
        if (res.status !== "pending") {
          setPhase("notfound");
          return;
        }
        setLookup(res);
        setHostName((res.client.requested_host_name ?? "").slice(0, 120));
        setTyped("");
        setReplace(true);
        setPhase("review");
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) setPhase("notfound");
        else {
          setMessage(err instanceof ApiError ? err.message : "Could not look up that code.");
          setPhase("error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [code]);

  useEffect(() => load(), [load]);

  const name = hostName.trim();
  const existing = useMemo(
    () => lookup?.hosts.find((h) => h.workspace_id === workspaceId && h.name === name) ?? null,
    [lookup, workspaceId, name],
  );
  const loopback = lookup?.loopback_port ?? null;
  const typedOk = loopback !== null || (lookup !== null && normalizeCode(typed) === normalizeCode(lookup.user_code));
  const canApprove = phase === "review" && lookup !== null && name.length > 0 && name.length <= 120 && workspaceId !== "" && typedOk;

  async function approve() {
    if (!lookup || !canApprove) return;
    setPhase("approving");
    setMessage(null);
    try {
      const res = await api.hostPairApprove({
        user_code: lookup.user_code,
        workspace_id: workspaceId,
        host_name: name,
        ...(existing && replace ? { replace_host_id: existing.id } : {}),
      });
      const url = buildLoopbackUrl(lookup.loopback_port, res.bind_token);
      setPhase("approved");
      if (url) redirector.go(url);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === "name_taken") {
        setMessage("That host name is already in use in this workspace. Pick another name, or choose to replace the existing host.");
        setPhase("review");
      } else {
        setMessage(err instanceof ApiError ? err.message : "Could not approve this computer.");
        setPhase("error");
      }
    }
  }

  async function deny() {
    if (!lookup) return;
    setPhase("approving");
    setMessage(null);
    try {
      await api.hostPairDeny(lookup.user_code);
      setPhase("denied");
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : "Could not deny this request.");
      setPhase("error");
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Pair a computer" subtitle="Approve a computer that is running the ClaudeBridge runner." />
      <Panel>
        {!code ? (
          <CodeEntry />
        ) : phase === "lookup" ? (
          <LoadingRows rows={3} label="Looking up code" />
        ) : phase === "notfound" ? (
          <div className="space-y-4" role="alert">
            <p className="text-sm text-ink">This code was not found. It may have expired, been used, or been typed wrong.</p>
            <p className="text-xs text-faint">Start pairing again on the computer to get a new code, or enter a different one:</p>
            <CodeEntry />
          </div>
        ) : phase === "approved" ? (
          <div className="space-y-2" role="status">
            <p className="font-display text-lg font-semibold text-ink">Computer approved</p>
            <p className="text-sm text-muted">Return to the runner window; you can close this tab.</p>
          </div>
        ) : phase === "denied" ? (
          <div className="space-y-2" role="status">
            <p className="font-display text-lg font-semibold text-ink">Request denied</p>
            <p className="text-sm text-muted">Nothing was paired. You can close this tab.</p>
          </div>
        ) : phase === "error" ? (
          <div className="space-y-4">
            <p role="alert" className="text-sm text-bad">{message ?? "Something went wrong."}</p>
            <Button onClick={() => (lookup ? (setMessage(null), setPhase("review")) : load())}>{lookup ? "Back to review" : "Try again"}</Button>
          </div>
        ) : lookup ? (
          <div className="space-y-6">
            <div className="space-y-1">
              <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-accent">Verification code</p>
              <p aria-label="Verification code" className="font-mono text-4xl font-semibold tracking-[0.2em] text-ink">{lookup.user_code}</p>
              <p className="text-sm text-warn">Only approve if this code matches the one on your computer.</p>
            </div>

            <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm" aria-label="Request details">
              <dt className="text-muted">Requested name</dt>
              <dd className="break-words text-ink">{lookup.client.requested_host_name ?? "none"}</dd>
              <dt className="text-muted">Computer</dt>
              <dd className="break-words text-ink">{lookup.client.client_name ?? "unknown"}</dd>
              <dt className="text-muted">System</dt>
              <dd className="break-words text-ink">{lookup.client.os ?? "unknown"}</dd>
              <dt className="text-muted">Runner version</dt>
              <dd className="break-words text-ink">{lookup.client.runner_version ?? "unknown"}</dd>
              <dt className="text-muted">IP address</dt>
              <dd className="break-words text-ink">{lookup.client.ip ?? "unknown"}</dd>
              <dt className="text-muted">Requested</dt>
              <dd className="text-ink">{agoText(lookup.client.created_at)}</dd>
            </dl>

            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Workspace">
                {(id) => (
                  <Select id={id} value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} disabled={phase !== "review"}>
                    {workspaces.map((w) => (
                      <option key={w.id} value={w.id}>{w.name}</option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label="Host name">
                {(id) => <Input id={id} value={hostName} onChange={(e) => setHostName(e.target.value)} maxLength={120} placeholder="my-laptop" required />}
              </Field>
            </div>

            {existing && (
              <label className="flex items-start gap-2 text-sm text-ink">
                <input type="checkbox" className="mt-0.5" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
                <span>Replace existing host &lsquo;{existing.name}&rsquo; (it is revoked and this computer takes its place)</span>
              </label>
            )}

            {loopback === null && (
              <div className="space-y-2">
                <p className="text-sm text-warn">
                  This request did not come from a runner on this computer. Approve only a code shown on your own screen, and type it below to confirm.
                </p>
                <Field label="Type the code to confirm">
                  {(id) => <Input id={id} value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="ABCD-EFGH" autoComplete="off" spellCheck={false} />}
                </Field>
              </div>
            )}

            {message && <p role="alert" className="text-sm text-bad">{message}</p>}

            <div className="flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => void approve()} disabled={!canApprove}>
                {phase === "approving" ? "Approving…" : "Approve"}
              </Button>
              <Button variant="danger" onClick={() => void deny()} disabled={phase !== "review"}>Deny</Button>
            </div>
          </div>
        ) : null}
      </Panel>
    </div>
  );
}
