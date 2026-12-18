import { useState, type FormEvent } from "react";
import { panelClient, toPanelError } from "./client";
import { ErrorBox, SmallButton, SubHeader } from "./parts";

const MIN_PASSWORD = 12;
const fieldCls =
  "h-7 w-full min-w-0 rounded-lg border border-line2 bg-canvas/75 px-2 text-[11.5px] text-ink placeholder:text-faint focus:border-accent/60";

/** Change your own password and sign out every device. Both work for any role; Preview as Manager is read-only. */
export default function AccountSecurityView({
  previewManager,
  onBack,
  onSignOutAll,
}: {
  previewManager?: boolean;
  onBack: () => void;
  /** Asks the worker to sign out everywhere and applies the signed-out session. */
  onSignOutAll: () => Promise<void>;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [done, setDone] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [allBusy, setAllBusy] = useState(false);
  const [allError, setAllError] = useState<Error | null>(null);

  const tooShort = next.length > 0 && next.length < MIN_PASSWORD;
  const mismatch = confirm.length > 0 && confirm !== next;
  const canSubmit = !previewManager && !busy && current.length > 0 && next.length >= MIN_PASSWORD && next === confirm;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await panelClient.request("cb.changePassword", { currentPassword: current, newPassword: next });
      setCurrent("");
      setNext("");
      setConfirm("");
      setDone(true);
    } catch (err) {
      setError(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  async function signOutAll() {
    setAllBusy(true);
    setAllError(null);
    try {
      await onSignOutAll(); // the signed-out session replaces this view
    } catch (err) {
      setAllError(toPanelError(err));
      setAllBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="Account security" onBack={onBack} />
      {previewManager && (
        <p role="note" className="rounded-lg border border-warn/35 bg-warn/10 p-2 text-[11px] text-warn">
          Turn off Preview as Manager to change your password or sign out devices.
        </p>
      )}

      <form onSubmit={submit} aria-label="Change password" className="panel-card min-w-0 space-y-2 rounded-xl p-2.5">
        <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">Change password</p>
        <label className="block min-w-0 text-[11px] text-muted">
          Current password
          <input type="password" autoComplete="current-password" className={fieldCls} value={current} onChange={(e) => setCurrent(e.target.value)} />
        </label>
        <label className="block min-w-0 text-[11px] text-muted">
          New password
          <input type="password" autoComplete="new-password" maxLength={128} className={fieldCls} value={next} onChange={(e) => setNext(e.target.value)} />
        </label>
        <label className="block min-w-0 text-[11px] text-muted">
          Confirm new password
          <input type="password" autoComplete="new-password" maxLength={128} className={fieldCls} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </label>
        {tooShort && <p className="text-[10.5px] text-warn">At least {MIN_PASSWORD} characters.</p>}
        {mismatch && <p className="text-[10.5px] text-warn">The two new passwords do not match.</p>}
        {error && <ErrorBox error={error} />}
        {done && (
          <p role="status" className="text-[11px] text-ok">
            Password changed. Other devices were signed out; this one stays signed in.
          </p>
        )}
        <SmallButton type="submit" variant="primary" className="w-full" disabled={!canSubmit}>
          {busy ? "Changing…" : "Change password"}
        </SmallButton>
      </form>

      <div className="panel-card min-w-0 space-y-2 rounded-xl p-2.5">
        <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">Devices</p>
        {!confirmAll ? (
          <>
            <p className="text-[10.5px] text-muted">Ends every session on every device, including this one.</p>
            <SmallButton variant="danger" className="w-full" disabled={previewManager} onClick={() => setConfirmAll(true)}>
              Sign out all devices
            </SmallButton>
          </>
        ) : (
          <div role="group" aria-label="Confirm sign out all devices" className="space-y-2">
            <p className="text-[11px] text-ink">Sign out of all devices now? You will need your password to sign in again.</p>
            {allError && <ErrorBox error={allError} />}
            <div className="flex gap-1.5">
              <SmallButton className="flex-1" disabled={allBusy} onClick={() => setConfirmAll(false)}>
                Cancel
              </SmallButton>
              <SmallButton variant="danger" className="flex-1 whitespace-nowrap" disabled={allBusy} onClick={() => void signOutAll()}>
                {allBusy ? "Signing out…" : "Sign out everywhere"}
              </SmallButton>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
