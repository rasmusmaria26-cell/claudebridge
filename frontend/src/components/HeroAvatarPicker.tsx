import { HERO_AVATARS, heroPresetOf } from "../lib/avatars";
import ActorAvatar from "./ActorAvatar";

export default function HeroAvatarPicker({
  displayName,
  selectedAvatar,
  busy = false,
  disabled = false,
  compact = false,
  onSelect,
}: {
  displayName: string;
  selectedAvatar: string | null | undefined;
  busy?: boolean;
  disabled?: boolean;
  compact?: boolean;
  onSelect: (avatar: string | null) => void;
}) {
  const current = heroPresetOf(selectedAvatar);

  return (
    <div className={compact ? "space-y-2.5" : "space-y-4"}>
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <ActorAvatar kind="user" name={displayName} avatar={selectedAvatar} size={compact ? 36 : 48} />
          <div className="min-w-0">
            <p className={`truncate font-medium text-ink ${compact ? "text-[12px]" : "text-sm"}`}>
              {displayName}
            </p>
            <p className={`truncate text-muted ${compact ? "text-[10.5px]" : "text-xs"}`}>
              {current ? `${current.label} · Human circle PFP` : "Default colored initials · Human circle PFP"}
            </p>
          </div>
        </div>
        {current && (
          <button
            type="button"
            disabled={busy || disabled}
            onClick={() => onSelect(null)}
            className="cursor-pointer rounded-lg border border-line2 bg-surface2 px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:bg-white/10 disabled:opacity-50"
          >
            Reset to default
          </button>
        )}
      </div>

      <p className={`text-muted ${compact ? "text-[10.5px]" : "text-xs"}`}>
        Humans always appear as circles (custom hero PFP or initials). Bots appear as rounded squares with AI tool icons.
      </p>

      <div
        role="group"
        aria-label="Hero avatar presets"
        className={compact ? "grid grid-cols-4 gap-1.5" : "grid grid-cols-6 gap-2.5 sm:grid-cols-8"}
      >
        {HERO_AVATARS.map((preset) => {
          const active = selectedAvatar === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              disabled={busy || disabled}
              aria-label={preset.label}
              aria-pressed={active}
              title={preset.label}
              onClick={() => onSelect(preset.id)}
              className={`flex cursor-pointer items-center justify-center rounded-xl border p-1.5 transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
                active
                  ? "border-accent bg-accent/20 ring-2 ring-accent/50"
                  : "border-white/10 bg-white/[0.03] hover:border-white/25 hover:bg-white/[0.08]"
              }`}
            >
              <ActorAvatar kind="user" name={displayName} avatar={preset.id} size={compact ? 32 : 40} />
            </button>
          );
        })}
      </div>
    </div>
  );
}
