import { useState } from "react";

/** A small built-in emoji set (no dependency, no network): grouped, searchable by name. */
export const EMOJI_GROUPS: { id: string; icon: string; label: string; items: [string, string][] }[] = [
  {
    id: "smileys",
    icon: "😀",
    label: "Smileys",
    items: [
      ["😀", "grinning"], ["😄", "smile"], ["😁", "beaming"], ["😂", "joy"], ["🤣", "rofl"], ["😊", "blush"],
      ["😉", "wink"], ["😍", "heart eyes"], ["😘", "kiss"], ["😎", "cool"], ["🤔", "thinking"], ["😅", "sweat smile"],
      ["😐", "neutral"], ["🙄", "eye roll"], ["😴", "sleepy"], ["😢", "cry"], ["😭", "sob"], ["😡", "angry"],
      ["😱", "scream"], ["🥳", "party"], ["🤯", "mind blown"], ["😇", "angel"], ["🙃", "upside down"], ["🤗", "hug"],
    ],
  },
  {
    id: "gestures",
    icon: "👍",
    label: "Gestures",
    items: [
      ["👍", "thumbs up"], ["👎", "thumbs down"], ["👏", "clap"], ["🙌", "raised hands"], ["🙏", "thanks pray"], ["💪", "strong"],
      ["👋", "wave"], ["🤝", "handshake"], ["✌️", "peace"], ["🤞", "fingers crossed"], ["👀", "eyes"], ["🫡", "salute"],
      ["👌", "ok"], ["🤷", "shrug"], ["🤦", "facepalm"], ["🫶", "heart hands"],
    ],
  },
  {
    id: "work",
    icon: "🚀",
    label: "Work",
    items: [
      ["🚀", "ship launch"], ["✅", "done check"], ["❌", "no cross"], ["⚠️", "warning"], ["🔥", "fire"], ["💡", "idea"],
      ["🐛", "bug"], ["🔧", "fix wrench"], ["🔒", "lock"], ["🔑", "key"], ["📌", "pin"], ["📎", "attach"],
      ["📝", "note"], ["📈", "up chart"], ["📉", "down chart"], ["⏳", "waiting"], ["⏰", "alarm"], ["🎯", "target"],
      ["🧪", "test"], ["🧹", "cleanup"], ["🤖", "robot agent"], ["💻", "laptop"], ["🛑", "stop"], ["🏁", "finish"],
    ],
  },
  {
    id: "hearts",
    icon: "❤️",
    label: "Hearts & fun",
    items: [
      ["❤️", "heart"], ["🧡", "orange heart"], ["💛", "yellow heart"], ["💚", "green heart"], ["💙", "blue heart"], ["💜", "purple heart"],
      ["💯", "hundred"], ["✨", "sparkles"], ["🎉", "tada"], ["🎊", "confetti"], ["⭐", "star"], ["🌈", "rainbow"],
      ["☕", "coffee"], ["🍕", "pizza"], ["🍺", "beer"], ["🎂", "cake"],
    ],
  },
];

/** Compact picker for a ~220px sidebar: category tabs, a six-column grid that scrolls vertically, and a name filter. */
export default function EmojiPicker({ onPick, className = "" }: { onPick: (emoji: string) => void; className?: string }) {
  const [group, setGroup] = useState(EMOJI_GROUPS[0].id);
  const [q, setQ] = useState("");
  const query = q.trim().toLowerCase();
  const shown = query
    ? EMOJI_GROUPS.flatMap((g) => g.items).filter(([, name]) => name.includes(query))
    : (EMOJI_GROUPS.find((g) => g.id === group) ?? EMOJI_GROUPS[0]).items;
  return (
    <div role="group" aria-label="Emoji" className={`min-w-0 space-y-1 rounded-lg border border-line2 bg-canvas p-1.5 ${className}`}>
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        aria-label="Search emoji"
        placeholder="Search emoji"
        className="w-full min-w-0 rounded-md border border-line2 bg-canvas/70 px-1.5 py-1 text-[10.5px] text-ink placeholder:text-faint"
      />
      {!query && (
        <div role="tablist" aria-label="Emoji categories" className="flex min-w-0 gap-0.5">
          {EMOJI_GROUPS.map((g) => (
            <button
              key={g.id}
              type="button"
              role="tab"
              aria-selected={g.id === group}
              aria-label={g.label}
              title={g.label}
              onClick={() => setGroup(g.id)}
              className={`h-6 min-w-0 flex-1 cursor-pointer rounded-md text-[13px] ${g.id === group ? "bg-accent/20" : "hover:bg-surface2"}`}
            >
              {g.icon}
            </button>
          ))}
        </div>
      )}
      <div className="grid max-h-28 min-w-0 grid-cols-6 gap-0.5 overflow-y-auto overflow-x-hidden">
        {shown.map(([char, name]) => (
          <button
            key={char + name}
            type="button"
            aria-label={name}
            title={name}
            // Keep focus (and the caret) in the message box.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(char)}
            className="h-7 min-w-0 cursor-pointer rounded-md text-[16px] leading-none hover:bg-surface2"
          >
            {char}
          </button>
        ))}
        {shown.length === 0 && <p className="col-span-6 py-1 text-center text-[10.5px] text-muted">No emoji match.</p>}
      </div>
    </div>
  );
}
