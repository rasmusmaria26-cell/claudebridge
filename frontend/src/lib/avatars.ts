export type HeroMotif =
  | "visor"
  | "shield"
  | "web"
  | "thunder"
  | "flame"
  | "sigil"
  | "claw"
  | "star"
  | "crown"
  | "ant"
  | "wings"
  | "crest"
  | "crystal"
  | "hood"
  | "bolt"
  | "nova"
  | "forge"
  | "arrow"
  | "magnet"
  | "prism"
  | "armor"
  | "moon"
  | "phoenix"
  | "knight";

export interface HeroPreset {
  id: string;
  label: string;
  bgFrom: string;
  bgTo: string;
  primary: string;
  accent: string;
  detail: string;
  motif: HeroMotif;
}

export const HERO_AVATARS: readonly HeroPreset[] = [
  { id: "hero:crimson-visor", label: "Crimson Visor", bgFrom: "#4c0519", bgTo: "#881337", primary: "#e11d48", accent: "#fbbf24", detail: "#fef08a", motif: "visor" },
  { id: "hero:star-shield", label: "Star Shield", bgFrom: "#0f172a", bgTo: "#1e3a8a", primary: "#2563eb", accent: "#ef4444", detail: "#f8fafc", motif: "shield" },
  { id: "hero:arachnid-pulse", label: "Arachnid Pulse", bgFrom: "#1e1b4b", bgTo: "#7f1d1d", primary: "#dc2626", accent: "#2563eb", detail: "#f8fafc", motif: "web" },
  { id: "hero:thunder-helm", label: "Thunder Helm", bgFrom: "#422006", bgTo: "#713f12", primary: "#eab308", accent: "#ef4444", detail: "#fef9c3", motif: "thunder" },
  { id: "hero:jade-warden", label: "Jade Warden", bgFrom: "#052e16", bgTo: "#14532d", primary: "#10b981", accent: "#a7f3d0", detail: "#ecfdf5", motif: "flame" },
  { id: "hero:mystic-sigil", label: "Mystic Sigil", bgFrom: "#2e1065", bgTo: "#4c1d95", primary: "#7c3aed", accent: "#c084fc", detail: "#f3e8ff", motif: "sigil" },
  { id: "hero:panther-claw", label: "Panther Claw", bgFrom: "#09090b", bgTo: "#27272a", primary: "#52525b", accent: "#a855f7", detail: "#e9d5ff", motif: "claw" },
  { id: "hero:photon-core", label: "Photon Core", bgFrom: "#083344", bgTo: "#164e63", primary: "#06b6d4", accent: "#fbbf24", detail: "#cffafe", motif: "star" },
  { id: "hero:scarlet-hex", label: "Scarlet Hex", bgFrom: "#450a0a", bgTo: "#701a75", primary: "#f43f5e", accent: "#fb7185", detail: "#ffe4e6", motif: "crown" },
  { id: "hero:quantum-ant", label: "Quantum Ant", bgFrom: "#18181b", bgTo: "#450a0a", primary: "#ef4444", accent: "#cbd5e1", detail: "#f1f5f9", motif: "ant" },
  { id: "hero:falcon-wing", label: "Falcon Wing", bgFrom: "#1e293b", bgTo: "#7f1d1d", primary: "#dc2626", accent: "#94a3b8", detail: "#f8fafc", motif: "wings" },
  { id: "hero:solar-sentinel", label: "Solar Sentinel", bgFrom: "#134e4a", bgTo: "#854d0e", primary: "#f59e0b", accent: "#2dd4bf", detail: "#fef3c7", motif: "crest" },
  { id: "hero:frost-comet", label: "Frost Comet", bgFrom: "#0c4a6e", bgTo: "#1e3a8a", primary: "#38bdf8", accent: "#bae6fd", detail: "#f0f9ff", motif: "crystal" },
  { id: "hero:shadow-ronin", label: "Shadow Ronin", bgFrom: "#171717", bgTo: "#3f1d28", primary: "#404040", accent: "#f43f5e", detail: "#fda4af", motif: "hood" },
  { id: "hero:volt-striker", label: "Volt Striker", bgFrom: "#1e1b4b", bgTo: "#312e81", primary: "#facc15", accent: "#38bdf8", detail: "#fef9c3", motif: "bolt" },
  { id: "hero:nebula-nova", label: "Nebula Nova", bgFrom: "#3b0764", bgTo: "#831843", primary: "#ec4899", accent: "#818cf8", detail: "#fce7f3", motif: "nova" },
  { id: "hero:magma-forge", label: "Magma Forge", bgFrom: "#292524", bgTo: "#7c2d12", primary: "#ea580c", accent: "#fb923c", detail: "#ffedd5", motif: "forge" },
  { id: "hero:emerald-arrow", label: "Emerald Arrow", bgFrom: "#064e3b", bgTo: "#166534", primary: "#22c55e", accent: "#eab308", detail: "#dcfce7", motif: "arrow" },
  { id: "hero:cobalt-magnet", label: "Cobalt Magnet", bgFrom: "#172554", bgTo: "#334155", primary: "#3b82f6", accent: "#cbd5e1", detail: "#eff6ff", motif: "magnet" },
  { id: "hero:aurora-prism", label: "Aurora Prism", bgFrom: "#0f766e", bgTo: "#701a75", primary: "#14b8a6", accent: "#f472b6", detail: "#f0fdfa", motif: "prism" },
  { id: "hero:titan-armor", label: "Titan Armor", bgFrom: "#27272a", bgTo: "#52525b", primary: "#64748b", accent: "#f59e0b", detail: "#fef3c7", motif: "armor" },
  { id: "hero:spectre-moon", label: "Spectre Moon", bgFrom: "#0f172a", bgTo: "#1e1b4b", primary: "#94a3b8", accent: "#e2e8f0", detail: "#ffffff", motif: "moon" },
  { id: "hero:plasma-phoenix", label: "Plasma Phoenix", bgFrom: "#7c2d12", bgTo: "#9f1239", primary: "#fb7185", accent: "#fbbf24", detail: "#fff1f2", motif: "phoenix" },
  { id: "hero:cyber-knight", label: "Cyber Knight", bgFrom: "#1e1b4b", bgTo: "#0f172a", primary: "#6366f1", accent: "#22d3ee", detail: "#e0e7ff", motif: "knight" },
] as const;

const BY_ID = new Map<string, HeroPreset>(HERO_AVATARS.map((h) => [h.id, h]));

export function heroPresetOf(avatar?: string | null): HeroPreset | null {
  return avatar ? (BY_ID.get(avatar) ?? null) : null;
}

const HUMAN_GRADIENTS: readonly [string, string][] = [
  ["#e11d48", "#9f1239"],
  ["#2563eb", "#1e40af"],
  ["#059669", "#065f46"],
  ["#7c3aed", "#5b21b6"],
  ["#d97706", "#92400e"],
  ["#0891b2", "#155e75"],
  ["#db2777", "#9d174d"],
  ["#4f46e5", "#3730a3"],
];

function hashName(raw: string): number {
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function humanColorsFor(name: string): { from: string; to: string } {
  const idx = hashName(name.trim().toLowerCase() || "user") % HUMAN_GRADIENTS.length;
  const [from, to] = HUMAN_GRADIENTS[idx];
  return { from, to };
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}
