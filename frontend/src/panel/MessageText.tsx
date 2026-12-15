import { handleOfName, type Mention } from "./chatTypes";

const TOKEN_RE = /(@[A-Za-z0-9._-]+)/g;

type Kind = "you" | "all" | "other";

function find(handle: string, mentions: readonly Mention[]): Mention | undefined {
  return mentions.find((m) => {
    if (m.kind === "all") return handle === "channel" || handle === "everyone";
    return handleOfName(m.name) === handle || m.name.toLowerCase() === handle;
  });
}

/** Message text as plain text, with the server-resolved @mentions highlighted. Never HTML. */
export default function MessageText({ text, mentions, meId }: { text: string; mentions: readonly Mention[]; meId: string | null }) {
  const parts = text.split(TOKEN_RE);
  return (
    <span className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
      {parts.map((part, i) => {
        if (!part.startsWith("@") || part.length < 2) return part;
        let handle = part.slice(1).toLowerCase();
        let m = find(handle, mentions);
        let tail = "";
        if (!m) {
          const trimmed = handle.replace(/[._-]+$/, "");
          if (trimmed !== handle && trimmed) {
            m = find(trimmed, mentions);
            if (m) {
              tail = part.slice(1 + trimmed.length);
              handle = trimmed;
            }
          }
        }
        if (!m) return part;
        const kind: Kind = m.kind === "all" ? "all" : m.id !== null && m.id === meId ? "you" : "other";
        const cls =
          kind === "you"
            ? "rounded bg-accent/35 px-0.5 font-semibold text-ink"
            : kind === "all"
              ? "rounded bg-warn/20 px-0.5 font-semibold text-warn"
              : "rounded bg-accent/12 px-0.5 font-medium text-ink";
        return (
          <span key={i}>
            <span data-mention={kind} className={cls}>
              {part.slice(0, part.length - tail.length)}
            </span>
            {tail}
          </span>
        );
      })}
    </span>
  );
}
