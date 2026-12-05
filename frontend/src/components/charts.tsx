import type { ReactNode } from "react";
import { TOOLS, type ToolKey } from "../lib/tools";
import { ToolBadgeSvg, ToolIcon } from "./ToolIcon";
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
  /** Key of the lane (commander's unit) this task belongs to. Only used when lanes are passed to TaskGraph. */
  lane?: string;
  /** Key of the row (agent) inside the lane that does this task. */
  row?: string;
  /** Tool the doing agent runs on; draws that tool's badge on the node. */
  tool?: ToolKey | null;
}

/** One agent's row inside a lane. */
export interface GraphRow {
  key: string;
  name: string;
  role?: string;
  tool?: ToolKey | null;
  commander?: boolean;
}

/** One swimlane: a commander's unit, holding a row per agent (the commander first). */
export interface GraphLane {
  key: string;
  label: string;
  rows?: GraphRow[];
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

const NODE_W = 184;
const NODE_H = 42;
const GAP_X = 40;
const GAP_Y = 10;
const LANE_HEAD = 28;
const LANE_PAD = 12;
const LANE_GAP = 14;
const LABEL_W = 196;
const ROW_PAD = 6;
const ROW_GAP = 6;

function clip(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export interface PlacedRow {
  lane: string;
  row: GraphRow;
  y: number;
  height: number;
}

export interface Placed {
  pos: Map<string, { x: number; y: number }>;
  bands: { lane: GraphLane; y: number; height: number }[];
  rows: PlacedRow[];
  labelled: boolean;
  width: number;
  height: number;
}

const ANON_ROW: GraphRow = { key: "*", name: "" };

/** Positions every node. With lanes, each commander gets a band and each agent a row in it; columns stay shared so lines read left to right. */
export function placeNodes(tasks: GraphTask[], lanes?: GraphLane[]): Placed & { nodes: GraphNode[]; edges: [string, string][]; columns: number } {
  const { nodes, edges, columns, rows } = layoutTasks(tasks);
  const flatWidth = columns * NODE_W + (columns - 1) * GAP_X;
  const laned = !!lanes && lanes.length > 0 && (lanes.length >= 2 || lanes.some((l) => (l.rows?.length ?? 0) > 0));
  if (!laned) {
    const pos = new Map(nodes.map((n) => [n.id, { x: n.level * (NODE_W + GAP_X), y: n.row * (NODE_H + GAP_Y) }]));
    return { nodes, edges, columns, pos, bands: [], rows: [], labelled: false, width: flatWidth, height: rows * NODE_H + (rows - 1) * GAP_Y };
  }
  const labelled = lanes!.some((l) => l.rows?.some((r) => r.name));
  const x0 = LANE_PAD + (labelled ? LABEL_W : 0);
  const laneOf = new Map(tasks.map((t) => [t.id, t.lane]));
  const rowOf = new Map(tasks.map((t) => [t.id, t.row ?? ANON_ROW.key]));
  const pos = new Map<string, { x: number; y: number }>();
  const bands: Placed["bands"] = [];
  const placedRows: PlacedRow[] = [];
  let top = 0;
  for (const lane of lanes!) {
    const inLane = nodes.filter((n) => laneOf.get(n.id) === lane.key);
    if (inLane.length === 0) continue;
    const defs = lane.rows?.length ? lane.rows : [ANON_ROW];
    let y = top + LANE_HEAD;
    for (const def of defs) {
      const mine = inLane.filter((n) => rowOf.get(n.id) === def.key);
      const used = new Map<number, number>();
      for (const n of mine) {
        const r = used.get(n.level) ?? 0;
        used.set(n.level, r + 1);
        pos.set(n.id, { x: x0 + n.level * (NODE_W + GAP_X), y: y + ROW_PAD + r * (NODE_H + GAP_Y) });
      }
      const stack = Math.max(1, ...used.values());
      const height = stack * NODE_H + (stack - 1) * GAP_Y + 2 * ROW_PAD;
      placedRows.push({ lane: lane.key, row: def, y, height });
      y += height + ROW_GAP;
    }
    const height = y - ROW_GAP - top + LANE_PAD;
    bands.push({ lane, y: top, height });
    top += height + LANE_GAP;
  }
  const kept = nodes.filter((n) => pos.has(n.id));
  return { nodes: kept, edges: edges.filter(([a, b]) => pos.has(a) && pos.has(b)), columns, pos, bands, rows: placedRows, labelled, width: flatWidth + x0 + LANE_PAD, height: top - LANE_GAP };
}

/** Dependency flow, left to right. Each node carries its number, a short title and its status as text and colour. */
export function TaskGraph({ tasks, lanes, caption }: { tasks: GraphTask[]; lanes?: GraphLane[]; caption?: ReactNode }) {
  if (tasks.length === 0) return null;
  const { nodes, edges, columns, pos, bands, rows, width, height } = placeNodes(tasks, lanes);
  const laned = bands.length > 0;
  const toolOf = new Map(tasks.map((t) => [t.id, t.tool ?? null]));
  const laneOf = new Map(tasks.map((t) => [t.id, t.lane]));
  const rowOf = new Map(tasks.map((t) => [t.id, t.row]));
  const hasEdges = edges.length > 0;
  const legend = [...new Set(laned ? rows.map((r) => r.row.tool).filter((t): t is ToolKey => !!t) : [])];
  return (
    <figure className="m-0">
      <div className="overflow-x-auto pb-1">
        <svg style={{ minWidth: Math.min(width, 1100) }}
          role="img"
          aria-label={`Task dependency graph: ${nodes.length} tasks in ${columns} step${columns === 1 ? "" : "s"}, ${edges.length} dependenc${edges.length === 1 ? "y" : "ies"}${laned ? `, in ${bands.length} lane${bands.length === 1 ? "" : "s"}` : ""}`}
          viewBox={`0 0 ${width} ${height}`}
          className="block h-auto w-full"
        >
          {bands.map(({ lane, y, height: h }) => (
            <g key={lane.key} data-testid={`lane-${lane.key}`}>
              <rect x={0} y={y} width={width} height={h} rx={10} fill="var(--color-surface)" fillOpacity={0.55} stroke="var(--color-line)" />
              <text x={LANE_PAD} y={y + 19} fontSize={12.5} fontWeight={700} fill="var(--color-ink)">{lane.label}</text>
            </g>
          ))}
          {rows.map(({ lane, row, y, height: h }) => {
            const color = row.tool ? TOOLS[row.tool].color : "var(--color-faint)";
            return (
              <g key={`${lane}/${row.key}`} data-testid={row.name ? `row-${row.key}` : undefined}>
                <rect x={LANE_PAD} y={y} width={width - 2 * LANE_PAD} height={h} rx={8} fill={color} fillOpacity={0.07} />
                <rect x={LANE_PAD} y={y} width={3} height={h} rx={1.5} fill={color} />
                {row.name && (
                  <>
                    {row.tool && <ToolBadgeSvg tool={row.tool} cx={LANE_PAD + 24} cy={y + h / 2} r={13} />}
                    <text x={LANE_PAD + 46} y={y + h / 2 - 3} fontSize={11.5} fontWeight={600} fill="var(--color-ink)">{clip(row.name, 23)}</text>
                    <text x={LANE_PAD + 46} y={y + h / 2 + 11} fontSize={10.5} fill="var(--color-muted)">
                      {clip([row.commander ? "COMMANDER" : "", row.role ?? ""].filter(Boolean).join(" · "), 26)}
                    </text>
                  </>
                )}
              </g>
            );
          })}
          {edges.map(([from, to]) => {
            const a = pos.get(from)!;
            const b = pos.get(to)!;
            const x1 = a.x + NODE_W;
            const y1 = a.y + NODE_H / 2;
            const x2 = b.x;
            const y2 = b.y + NODE_H / 2;
            const mid = (x1 + x2) / 2;
            const cross = laned && laneOf.get(from) !== laneOf.get(to);
            return <path key={`${from}-${to}`} d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`} fill="none"
              stroke={cross ? "var(--color-accent)" : "var(--color-line2)"} strokeWidth={1.5} strokeLinecap="round" strokeDasharray={cross ? "5 4" : undefined} />;
          })}
          {nodes.map((n) => {
            const p = pos.get(n.id)!;
            const color = toneColor(toneFor(n.status));
            const tool = laned ? toolOf.get(n.id) : null;
            const status = n.status.replace(/_/g, " ");
            const who = laned ? rowOf.get(n.id) : undefined;
            return (
              <g key={n.id} transform={`translate(${p.x},${p.y})`} tabIndex={0} aria-label={`T${n.index} ${n.title}, ${status}${who ? `, ${who}` : ""}`}>
                <title>{`T${n.index}: ${n.title} (${status})${who ? ` — ${who}` : ""}`}</title>
                <rect width={NODE_W} height={NODE_H} rx={8} fill="var(--color-surface2)" stroke="var(--color-line2)" />
                <rect x={0} y={0} width={4} height={NODE_H} rx={2} fill={color} />
                <text x={14} y={17} fontSize={11} fill="var(--color-ink)" fontWeight={600}>{`T${n.index}  ${clip(n.title, tool ? 19 : 24)}`}</text>
                <text x={14} y={33} fontSize={10.5} fill="var(--color-muted)">{status}</text>
                {tool && <ToolBadgeSvg tool={tool} cx={NODE_W - 16} cy={NODE_H / 2} r={10} />}
              </g>
            );
          })}
        </svg>
      </div>
      {(caption || hasEdges || laned) && (
        <figcaption className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-faint">
          <span>{caption ?? (laned ? "Each lane is a commander's unit; each row is one agent. Dashed lines cross from one unit to another." : "Reads left to right: a task starts after the ones linked into it.")}</span>
          {legend.length > 0 && (
            <ul className="m-0 flex list-none items-center gap-3 p-0" aria-label="Tools">
              {legend.map((t) => (
                <li key={t} className="flex items-center gap-1.5"><ToolIcon tool={t} size={16} /><span>{TOOLS[t].label}</span></li>
              ))}
            </ul>
          )}
        </figcaption>
      )}
    </figure>
  );
}
