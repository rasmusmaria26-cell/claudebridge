import { TOOLS, toolIconUrl, type ToolKey } from "../lib/tools";

/** Brand marks can be dark or coloured, so they sit on a light disc that works on any theme. */
const DISC = "#f4f0ea";

/** Round badge with the tool's official mark and a ring in the tool's colour. For use in normal page layout. */
export function ToolIcon({ tool, size = 20, className }: { tool: ToolKey; size?: number; className?: string }) {
  const { label, color, fill } = TOOLS[tool];
  const url = toolIconUrl(tool);
  return (
    <span
      className={className}
      role="img"
      aria-label={label}
      title={label}
      style={{ width: size, height: size, background: DISC, boxShadow: `0 0 0 1.5px ${color}`, display: "inline-grid", placeItems: "center", borderRadius: "9999px", flexShrink: 0, overflow: "hidden" }}
    >
      {url ? (
        <img src={url} alt="" style={{ width: size * fill, height: size * fill, maxWidth: "none" }} />
      ) : (
        <span aria-hidden style={{ color, fontSize: size * 0.5, fontWeight: 700, lineHeight: 1 }}>{label[0]}</span>
      )}
    </span>
  );
}

/** The same badge for use inside an <svg>, centred on (cx, cy). */
export function ToolBadgeSvg({ tool, cx, cy, r }: { tool: ToolKey; cx: number; cy: number; r: number }) {
  const { label, color, fill } = TOOLS[tool];
  const url = toolIconUrl(tool);
  const s = r * 2 * fill;
  const clipId = `tool-clip-${tool}-${Math.round(cx)}-${Math.round(cy)}`;
  return (
    <g data-testid={`tool-${tool}`}>
      <title>{label}</title>
      <clipPath id={clipId}><circle cx={cx} cy={cy} r={r} /></clipPath>
      <circle cx={cx} cy={cy} r={r} fill={DISC} />
      {url ? (
        <image href={url} x={cx - s / 2} y={cy - s / 2} width={s} height={s} clipPath={`url(#${clipId})`} />
      ) : (
        <text x={cx} y={cy + r * 0.36} textAnchor="middle" fontSize={r * 1.05} fontWeight={700} fill={color}>{label[0]}</text>
      )}
      <circle cx={cx} cy={cy} r={r} fill="none" stroke={color} strokeWidth={1.6} />
    </g>
  );
}
