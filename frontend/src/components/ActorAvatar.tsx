import { useId } from "react";
import { heroPresetOf, humanColorsFor, initialsOf, type HeroMotif, type HeroPreset } from "../lib/avatars";
import type { ToolKey } from "../lib/tools";
import { ToolIcon } from "./ToolIcon";

function HeroMotifShapes({ motif, primary, accent, detail }: Pick<HeroPreset, "motif" | "primary" | "accent" | "detail">) {
  switch (motif as HeroMotif) {
    case "visor":
      return (
        <>
          <path d="M10 10 L16 7 L22 10 L24 20 L16 25 L8 20 Z" fill={primary} stroke={detail} strokeOpacity="0.45" strokeWidth="1" />
          <path d="M10.5 14 H21.5 L20 17.2 H12 Z" fill={detail} />
          <path d="M11.5 14.8 H20.5" stroke={accent} strokeWidth="1.4" strokeLinecap="round" />
        </>
      );
    case "shield":
      return (
        <>
          <circle cx="16" cy="16" r="10.5" fill={accent} />
          <circle cx="16" cy="16" r="7.5" fill={detail} />
          <circle cx="16" cy="16" r="4.8" fill={primary} />
          <path d="M16 12 L17.1 14.8 L20 15 L17.8 16.9 L18.5 19.7 L16 18.2 L13.5 19.7 L14.2 16.9 L12 15 L14.9 14.8 Z" fill={detail} />
        </>
      );
    case "web":
      return (
        <>
          <path d="M16 6.5 C21.5 6.5 24 11 23.5 18 C23 23 19.5 25.5 16 25.5 C12.5 25.5 9 23 8.5 18 C8 11 10.5 6.5 16 6.5 Z" fill={primary} />
          <path d="M16 6.5 V25.5 M9 15 H23 M10.5 10 L21.5 22 M21.5 10 L10.5 22" stroke="#0f172a" strokeOpacity="0.45" strokeWidth="0.9" />
          <path d="M10.5 13.5 C12 12.2 14.2 13 14.8 15.5 C13.2 16.5 11.2 15.8 10.5 13.5 Z" fill={detail} stroke="#0f172a" strokeWidth="1" />
          <path d="M21.5 13.5 C20 12.2 17.8 13 17.2 15.5 C18.8 16.5 20.8 15.8 21.5 13.5 Z" fill={detail} stroke="#0f172a" strokeWidth="1" />
        </>
      );
    case "thunder":
      return (
        <>
          <path d="M9 12 L16 8 L23 12 L22 22 L16 25 L10 22 Z" fill={primary} />
          <path d="M6.5 12.5 L10 9.5 L10.5 15 Z M25.5 12.5 L22 9.5 L21.5 15 Z" fill={detail} />
          <path d="M17.5 10.5 L13.2 16.5 H16.3 L14.8 22.5 L19.5 15.5 H16.3 Z" fill={accent} stroke={detail} strokeWidth="0.7" />
        </>
      );
    case "flame":
      return (
        <>
          <path d="M16 6 C19 10 23 12 22.5 18.5 C22 23 19 25.5 16 25.5 C13 25.5 10 23 9.5 18.5 C9 12 13 10 16 6 Z" fill={primary} />
          <path d="M16 11 C18 14 19.5 16 18.5 19.5 C17.8 21.5 14.2 21.5 13.5 19.5 C12.5 16 14 14 16 11 Z" fill={accent} />
          <path d="M11.5 15.2 L14.5 16.4 L12.2 17 Z M20.5 15.2 L17.5 16.4 L19.8 17 Z" fill={detail} />
        </>
      );
    case "sigil":
      return (
        <>
          <path d="M16 6.5 L24 13 L21.5 24 H10.5 L8 13 Z" fill={primary} fillOpacity="0.6" stroke={accent} strokeWidth="1.2" />
          <circle cx="16" cy="16.5" r="5.5" fill="none" stroke={accent} strokeWidth="1.2" />
          <path d="M16 11 L20.5 19 H11.5 Z M16 22 L11.5 14 H20.5 Z" fill="none" stroke={detail} strokeWidth="1" />
        </>
      );
    case "claw":
      return (
        <>
          <path d="M10 10 L13 7 L16 11 L19 7 L22 10 L23 20 L16 25 L9 20 Z" fill={primary} stroke={accent} strokeWidth="1.1" />
          <path d="M11.5 15 L14.8 16.2 L12.5 17.5 Z M20.5 15 L17.2 16.2 L19.5 17.5 Z" fill={detail} />
          <path d="M11 20.5 L16 22.5 L21 20.5" stroke={accent} strokeWidth="1.3" fill="none" strokeLinecap="round" />
        </>
      );
    case "star":
      return (
        <>
          <circle cx="16" cy="16" r="9.5" fill={primary} fillOpacity="0.28" stroke={primary} strokeWidth="1.3" />
          <path d="M16 7.5 L18.4 13.6 L24.5 16 L18.4 18.4 L16 24.5 L13.6 18.4 L7.5 16 L13.6 13.6 Z" fill={accent} stroke={detail} strokeWidth="0.9" />
          <circle cx="16" cy="16" r="2.2" fill={detail} />
        </>
      );
    case "crown":
      return (
        <>
          <path d="M8.5 18 L10 10 L13.5 14.5 L16 8.5 L18.5 14.5 L22 10 L23.5 18 L21 23 H11 Z" fill={primary} stroke={detail} strokeWidth="1" />
          <circle cx="16" cy="18.5" r="2.5" fill={accent} />
        </>
      );
    case "ant":
      return (
        <>
          <path d="M10.5 12 C10.5 8.5 21.5 8.5 21.5 12 L22.5 20.5 L16 24.5 L9.5 20.5 Z" fill={accent} stroke="#09090b" strokeWidth="0.9" />
          <circle cx="13" cy="15.5" r="2.2" fill={primary} />
          <circle cx="19" cy="15.5" r="2.2" fill={primary} />
          <path d="M13 21 H19" stroke={primary} strokeWidth="1.5" strokeLinecap="round" />
        </>
      );
    case "wings":
      return (
        <>
          <path d="M6.5 11.5 L13.5 14 L13.5 21 L8 18.5 Z M25.5 11.5 L18.5 14 L18.5 21 L24 18.5 Z" fill={primary} />
          <path d="M12 12.5 L20 12.5 L21 19.5 L16 24 L11 19.5 Z" fill={accent} />
          <path d="M12.5 15.2 H15.2 V17.4 H12.5 Z M16.8 15.2 H19.5 V17.4 H16.8 Z" fill={detail} />
        </>
      );
    case "crest":
      return (
        <>
          <path d="M16 7 L23.5 11.5 V19.5 L16 25 L8.5 19.5 V11.5 Z" fill={primary} stroke={detail} strokeWidth="1" />
          <circle cx="16" cy="15.5" r="4.2" fill={accent} />
          <circle cx="16" cy="15.5" r="1.8" fill={detail} />
        </>
      );
    case "crystal":
      return (
        <>
          <path d="M16 6.5 L23 13 L19 24.5 H13 L9 13 Z" fill={primary} stroke={detail} strokeWidth="1" />
          <path d="M16 6.5 V24.5 M9 13 L23 13" stroke={accent} strokeWidth="1" />
        </>
      );
    case "hood":
      return (
        <>
          <path d="M8.5 16 C8.5 9.5 23.5 9.5 23.5 16 L22 24 H10 Z" fill={primary} stroke={accent} strokeWidth="1.2" />
          <path d="M10.5 15.5 H21.5 L19.5 19 H12.5 Z" fill="#09090b" />
          <path d="M12.2 16.8 L14.5 17.4 L12.5 17.8 Z M19.8 16.8 L17.5 17.4 L19.5 17.8 Z" fill={accent} />
        </>
      );
    case "bolt":
      return (
        <>
          <circle cx="16" cy="16" r="10" fill={accent} fillOpacity="0.22" stroke={accent} strokeWidth="1.2" />
          <path d="M18 7.5 L11.5 17 H15.8 L14 24.5 L21 15 H16.5 Z" fill={primary} stroke={detail} strokeWidth="0.9" />
        </>
      );
    case "nova":
      return (
        <>
          <path d="M16 7 L19 13 L25 16 L19 19 L16 25 L13 19 L7 16 L13 13 Z" fill={primary} />
          <circle cx="16" cy="16" r="4" fill={accent} stroke={detail} strokeWidth="1" />
        </>
      );
    case "forge":
      return (
        <>
          <path d="M9.5 11.5 H22.5 L24 20.5 L16 24.5 L8 20.5 Z" fill={primary} stroke={detail} strokeWidth="0.9" />
          <path d="M11 15 H21 V17.8 H11 Z" fill={detail} />
          <path d="M13 19.5 L16 21.8 L19 19.5" stroke={accent} strokeWidth="1.6" fill="none" strokeLinecap="round" />
        </>
      );
    case "arrow":
      return (
        <>
          <path d="M9.5 15 C9.5 9.5 22.5 9.5 22.5 15 L21 23.5 H11 Z" fill={primary} />
          <path d="M16 8.5 L20.5 17 H17.4 V23.5 H14.6 V17 H11.5 Z" fill={accent} stroke={detail} strokeWidth="0.7" />
        </>
      );
    case "magnet":
      return (
        <>
          <path d="M9.5 12 C9.5 8 22.5 8 22.5 12 V21.5 L19 24 V16 H13 V24 L9.5 21.5 Z" fill={primary} stroke={detail} strokeWidth="1" />
          <path d="M12.5 12.2 H19.5 V14.6 H12.5 Z" fill={accent} />
        </>
      );
    case "prism":
      return (
        <>
          <path d="M16 7 L24.5 22.5 H7.5 Z" fill={primary} stroke={detail} strokeWidth="1.1" />
          <path d="M16 11.5 L20.5 20 H11.5 Z" fill={accent} />
        </>
      );
    case "armor":
      return (
        <>
          <path d="M9.5 10 H22.5 L23.5 18 L19.5 24 H12.5 L8.5 18 Z" fill={primary} stroke={detail} strokeWidth="1" />
          <path d="M11 14 H14.5 V16.5 H11 Z M17.5 14 H21 V16.5 H17.5 Z" fill={accent} />
          <path d="M13 20 H19" stroke={detail} strokeWidth="1.3" strokeLinecap="round" />
        </>
      );
    case "moon":
      return (
        <>
          <circle cx="16" cy="16" r="10" fill="#0f172a" stroke={primary} strokeWidth="1.2" />
          <path d="M18.5 9.5 C13.5 9.5 10.5 13.5 11.5 18.2 C12.5 22 16.5 23.5 20.5 21.5 C16.5 21.5 14.2 19 14.2 15.8 C14.2 12.8 16 10.8 18.5 9.5 Z" fill={detail} />
        </>
      );
    case "phoenix":
      return (
        <>
          <path d="M7.5 12 C11 10.5 14 13 16 17 C18 13 21 10.5 24.5 12 C23 17 20.5 20 16 24.5 C11.5 20 9 17 7.5 12 Z" fill={primary} />
          <path d="M16 8.5 L18.5 14.5 L16 20 L13.5 14.5 Z" fill={accent} stroke={detail} strokeWidth="0.8" />
        </>
      );
    case "knight":
      return (
        <>
          <path d="M10.5 9.5 L16 7.5 L21.5 9.5 L22.5 19.5 L16 24.5 L9.5 19.5 Z" fill={primary} stroke={accent} strokeWidth="1.1" />
          <path d="M11.5 14.5 L16 16 L20.5 14.5 L19.5 17.5 L16 18.5 L12.5 17.5 Z" fill={accent} />
          <path d="M16 9.5 V23" stroke={detail} strokeOpacity="0.65" strokeWidth="1" />
        </>
      );
  }
}

export function BotChipIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="6" y="7" width="12" height="10" rx="2.5" />
      <path d="M12 4v3M9 17v3M15 17v3M4 10h2M4 14h2M18 10h2M18 14h2" />
      <circle cx="10" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="14" cy="12" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Shared profile picture component separating Humans (round circle with hero preset or unique colored initials)
 * from Bots/Agents (rounded square with AI tool icon or robot chip emblem).
 */
export default function ActorAvatar({
  kind,
  name,
  avatar,
  tool,
  size = 22,
  className = "",
}: {
  kind: "user" | "agent";
  name: string;
  avatar?: string | null;
  tool?: ToolKey | null;
  size?: number;
  className?: string;
}) {
  const uid = useId();
  if (kind === "agent") {
    const iconSize = Math.max(11, Math.round(size * 0.65));
    return (
      <span
        aria-hidden={tool ? undefined : true}
        data-actor-kind="agent"
        style={{ width: size, height: size }}
        className={`flex shrink-0 items-center justify-center rounded-md border border-line2 bg-surface2 text-muted shadow-xs ${className}`}
      >
        {tool ? <ToolIcon tool={tool} size={iconSize} /> : <BotChipIcon size={iconSize} />}
      </span>
    );
  }

  const preset = heroPresetOf(avatar);
  if (preset) {
    const gradId = `hero-${uid}`;
    return (
      <span
        aria-hidden="true"
        data-actor-kind="user"
        data-avatar={preset.id}
        style={{ width: size, height: size }}
        className={`inline-flex shrink-0 overflow-hidden rounded-full border border-white/25 shadow-xs ${className}`}
      >
        <svg width={size} height={size} viewBox="0 0 32 32">
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor={preset.bgFrom} />
              <stop offset="100%" stopColor={preset.bgTo} />
            </linearGradient>
          </defs>
          <circle cx="16" cy="16" r="16" fill={`url(#${gradId})`} />
          <HeroMotifShapes
            motif={preset.motif}
            primary={preset.primary}
            accent={preset.accent}
            detail={preset.detail}
          />
        </svg>
      </span>
    );
  }

  const colors = humanColorsFor(name);
  const fontSize = Math.max(9, Math.round(size * 0.42));
  return (
    <span
      aria-hidden="true"
      data-actor-kind="user"
      data-avatar="default"
      style={{
        width: size,
        height: size,
        fontSize,
        background: `linear-gradient(135deg, ${colors.from}, ${colors.to})`,
      }}
      className={`flex shrink-0 items-center justify-center rounded-full border border-white/25 font-semibold tracking-tight text-white ${className}`}
    >
      {initialsOf(name)}
    </span>
  );
}
