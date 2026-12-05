import type { ReactNode } from "react";
import { cx, toneFor } from "./ui";

/** Status colours come from the theme tokens, so charts follow the same palette as the pills. */
const TONE_VAR: Record<string, string> = {
  ok: "var(--color-ok)",
  warn: "var(--color-warn)",
  bad: "var(--color-bad)",
  info: "var(--color-info)",
  review: "var(--color-review)",
  accent: "var(--color-accent)",
  neutral: "var(--color-faint)",
};
const TONE_BG: Record<string, string> = {
  ok: "bg-ok", warn: "bg-warn", bad: "bg-bad", info: "bg-info", review: "bg-review", accent: "bg-accent", neutral: "bg-faint",
};

export const toneColor = (tone: string) => TONE_VAR[tone] ?? TONE_VAR.neutral;

export interface BarPart {
  key: string;
  label: string;
  value: number;
  tone: string;
}

/** One whole split into parts: thin, fully rounded, 2px gaps. The legend carries names and counts. */
export function SegmentedBar({ parts, ariaLabel }: { parts: BarPart[]; ariaLabel: string }) {
  const shown = parts.filter((p) => p.value > 0);
  const total = shown.reduce((n, p) => n + p.value, 0);
  if (total === 0) return null;
  const summary = shown.map((p) => `${p.label}: ${p.value}`).join(", ");
  return (
    <div>
      <div role="img" aria-label={`${ariaLabel}. ${summary}`} className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full">
        {shown.map((p) => (
          <div key={p.key} title={`${p.label}: ${p.value} (${Math.round((p.value / total) * 100)}%)`} className={cx("h-full first:rounded-l-full last:rounded-r-full", TONE_BG[p.tone] ?? "bg-faint")} style={{ width: `${(p.value / total) * 100}%` }} />
        ))}
      </div>
      <ul className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
        {shown.map((p) => (
          <li key={p.key} className="inline-flex items-center gap-1.5">
            <span className={cx("h-2 w-2 rounded-full", TONE_BG[p.tone] ?? "bg-faint")} aria-hidden />
            <span>{p.label}</span>
            <span className="font-medium text-ink">{p.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The one big number a view leads with. */
export function HeroStat({ value, of, label }: { value: number; of: number; label: string }) {
  return (
    <div>
      <p className="font-display text-5xl font-semibold leading-none text-ink">
        {value}
        <span className="ml-1.5 text-2xl font-medium text-faint">/ {of}</span>
      </p>
      <p className="mt-2 text-sm text-muted">{label}</p>
    </div>
  );
}

export interface BarRow {
  key: string;
  label: string;
  value: number;
}

/** Horizontal comparison of one measure across a few entities; value printed at the tip. */
export function BarList({ rows, ariaLabel }: { rows: BarRow[]; ariaLabel: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul aria-label={ariaLabel} className="space-y-2.5">
      {rows.map((r) => (
        <li key={r.key} className="grid grid-cols-[minmax(0,9rem)_1fr_2rem] items-center gap-3 text-sm">
          <span className="truncate text-muted" title={r.label}>{r.label}</span>
          <span className="h-2 rounded-full bg-white/[0.06]" aria-hidden>
            <span className="block h-full rounded-full bg-info" style={{ width: `${(r.value / max) * 100}%` }} />
          </span>
          <span className="text-right font-medium text-ink">{r.value}</span>
        </li>
      ))}
    </ul>
  );
}

export interface GraphTask {
  id: string;
  title: string;
  status: string;
  dependencies: string[];
}

export interface GraphNode {
  id: string;
  index: number;
  title: string;
  status: string;
  level: number;
  row: number;
}

/** Longest-path layering: a task sits one column right of its deepest dependency. */
export function layoutTasks(tasks: GraphTask[]): { nodes: GraphNode[]; edges: [string, string][]; columns: number; rows: number } {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const level = new Map<string, number>();
  const visit = (t: GraphTask, stack: Set<string>): number => {
    const known = level.get(t.id);
    if (known !== undefined) return known;
    if (stack.has(t.id)) return 0; // a cycle is a data error; do not recurse forever
    stack.add(t.id);
    const deps = t.dependencies.map((d) => byId.get(d)).filter((d): d is GraphTask => !!d);
    const l = deps.length ? 1 + Math.max(...deps.map((d) => visit(d, stack))) : 0;
    stack.delete(t.id);
    level.set(t.id, l);
    return l;
  };
  tasks.forEach((t) => visit(t, new Set()));
  const perLevel = new Map<number, number>();
  const nodes = tasks.map((t, i) => {
    const l = level.get(t.id) ?? 0;
    const row = perLevel.get(l) ?? 0;
    perLevel.set(l, row + 1);
    return { id: t.id, index: i + 1, title: t.title, status: t.status, level: l, row };
  });
  const edges: [string, string][] = tasks.flatMap((t) => t.dependencies.filter((d) => byId.has(d)).map((d): [string, string] => [d, t.id]));
  return { nodes, edges, columns: Math.max(0, ...nodes.map((n) => n.level)) + 1, rows: Math.max(0, ...perLevel.values()) };
}

const NODE_W = 176;
const NODE_H = 42;
const GAP_X = 52;
const GAP_Y = 12;

function clip(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Dependency flow, left to right. Each node carries its number, a short title and its status as text and colour. */
export function TaskGraph({ tasks, caption }: { tasks: GraphTask[]; caption?: ReactNode }) {
  if (tasks.length === 0) return null;
  const { nodes, edges, columns, rows } = layoutTasks(tasks);
  const width = columns * NODE_W + (columns - 1) * GAP_X;
  const height = rows * NODE_H + (rows - 1) * GAP_Y;
  const pos = new Map(nodes.map((n) => [n.id, { x: n.level * (NODE_W + GAP_X), y: n.row * (NODE_H + GAP_Y) }]));
  const hasEdges = edges.length > 0;
  return (
    <figure className="m-0">
      <div className="overflow-x-auto pb-1">
        <svg style={{ minWidth: Math.min(width, 720) }}
          role="img"
          aria-label={`Task dependency graph: ${nodes.length} tasks in ${columns} step${columns === 1 ? "" : "s"}, ${edges.length} dependenc${edges.length === 1 ? "y" : "ies"}`}
          viewBox={`0 0 ${width} ${height}`}
          className="block h-auto w-full"
        >
          {edges.map(([from, to]) => {
            const a = pos.get(from)!;
            const b = pos.get(to)!;
            const x1 = a.x + NODE_W;
            const y1 = a.y + NODE_H / 2;
            const x2 = b.x;
            const y2 = b.y + NODE_H / 2;
            const mid = (x1 + x2) / 2;
            return <path key={`${from}-${to}`} d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`} fill="none" stroke="var(--color-line2)" strokeWidth={1.5} strokeLinecap="round" />;
          })}
          {nodes.map((n) => {
            const p = pos.get(n.id)!;
            const color = toneColor(toneFor(n.status));
            return (
              <g key={n.id} transform={`translate(${p.x},${p.y})`} tabIndex={0} aria-label={`T${n.index} ${n.title}, ${n.status.replace(/_/g, " ")}`}>
                <title>{`T${n.index}: ${n.title} (${n.status.replace(/_/g, " ")})`}</title>
                <rect width={NODE_W} height={NODE_H} rx={8} fill="var(--color-surface2)" stroke="var(--color-line2)" />
                <rect x={0} y={0} width={4} height={NODE_H} rx={2} fill={color} />
                <text x={14} y={17} fontSize={11} fill="var(--color-ink)" fontWeight={600}>{`T${n.index}  ${clip(n.title, 20)}`}</text>
                <text x={14} y={33} fontSize={10.5} fill="var(--color-muted)">{n.status.replace(/_/g, " ")}</text>
              </g>
            );
          })}
        </svg>
      </div>
      {(caption || hasEdges) && (
        <figcaption className="mt-2 text-xs text-faint">{caption ?? "Reads left to right: a task starts after the ones linked into it."}</figcaption>
      )}
    </figure>
  );
}
