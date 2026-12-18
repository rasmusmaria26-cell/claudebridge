import { useState } from "react";
import HeroAvatarPicker from "../components/HeroAvatarPicker";
import { toPanelError } from "./client";
import { ErrorBox, SubHeader } from "./parts";

export default function ProfileAvatarView({
  displayName,
  avatar,
  previewManager,
  onSelect,
  onBack,
}: {
  displayName: string;
  avatar?: string | null;
  previewManager?: boolean;
  onSelect: (avatar: string | null) => Promise<void>;
  onBack: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [savedLabel, setSavedLabel] = useState<string | null>(null);

  async function pick(next: string | null) {
    if (busy || previewManager) return;
    setBusy(true);
    setError(null);
    setSavedLabel(null);
    try {
      await onSelect(next);
      setSavedLabel(next ? "Hero PFP saved" : "Reset to default initials");
    } catch (err) {
      setError(toPanelError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-2.5">
      <SubHeader title="Profile picture" onBack={onBack} />
      {error && <ErrorBox error={error} />}
      {previewManager && (
        <div className="panel-card rounded-xl p-2.5 text-[11px] text-muted">
          Turn off Preview as Manager to change your profile picture.
        </div>
      )}
      <div className="panel-card min-w-0 rounded-xl p-2.5">
        <HeroAvatarPicker
          displayName={displayName}
          selectedAvatar={avatar}
          busy={busy}
          disabled={!!previewManager}
          compact
          onSelect={(next) => void pick(next)}
        />
        {savedLabel && (
          <p role="status" className="mt-2 text-[11px] font-medium text-ok">
            {savedLabel}
          </p>
        )}
      </div>
    </div>
  );
}
