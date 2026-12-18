import { motion, useMotionValue, useSpring } from "framer-motion";
import { NavLink, Outlet } from "react-router-dom";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import BrandMark from "../components/BrandMark";
import { Dot, LoadingRows, Select, cx } from "../components/ui";
import {
  IconActivity,
  IconAgents,
  IconApprovals,
  IconMessages,
  IconOverview,
  IconProjects,
  IconSettings,
  IconTasks,
} from "../components/icons";
import { useAuth } from "../context/AuthContext";
import { useRealtime } from "../context/RealtimeContext";
import { useWorkspace } from "../context/WorkspaceContext";
import { useResource } from "../hooks/useResource";
import { api } from "../services/api";

const NAV = [
  { to: "/", label: "Overview", icon: IconOverview, end: true },
  { to: "/agents", label: "Agents", icon: IconAgents },
  { to: "/messages", label: "Messages", icon: IconMessages },
  { to: "/tasks", label: "Tasks", icon: IconTasks },
  { to: "/projects", label: "Projects", icon: IconProjects },
  { to: "/approvals", label: "Approvals", icon: IconApprovals, badge: true },
  { to: "/activity", label: "Activity", icon: IconActivity },
  { to: "/settings", label: "Settings", icon: IconSettings },
];

type NavItem = (typeof NAV)[number];

const BAR_HEIGHT = 40;
const PAD_Y = 7;
const TOTAL_HEIGHT = BAR_HEIGHT + PAD_Y * 2;
const BUMP_HALF_W = 58;
const MAX_BUMP = 5;

/** Builds a single continuous stadium pill path whose top & bottom edges swell smoothly around `cxPos`. */
function buildBulgePath(width: number, cxPos: number, amp: number): string {
  const top = PAD_Y;
  const bottom = PAD_Y + BAR_HEIGHT;
  const r = BAR_HEIGHT / 2;

  if (width <= r * 2 + 4) {
    return `M ${r} ${top} L ${Math.max(r, width - r)} ${top} A ${r} ${r} 0 0 1 ${Math.max(r, width - r)} ${bottom} L ${r} ${bottom} A ${r} ${r} 0 0 1 ${r} ${top} Z`;
  }

  const minCenter = r + BUMP_HALF_W;
  const maxCenter = width - r - BUMP_HALF_W;
  const safeAmp = maxCenter <= minCenter ? 0 : amp;
  const c = Math.max(minCenter, Math.min(maxCenter, cxPos));
  const x0 = c - BUMP_HALF_W;
  const x1 = c + BUMP_HALF_W;

  if (safeAmp <= 0.05) {
    return `M ${r} ${top} L ${width - r} ${top} A ${r} ${r} 0 0 1 ${width - r} ${bottom} L ${r} ${bottom} A ${r} ${r} 0 0 1 ${r} ${top} Z`;
  }

  const topPeak = top - safeAmp;
  const botPeak = bottom + safeAmp;
  const handleOut = BUMP_HALF_W * 0.48;
  const handleIn = BUMP_HALF_W * 0.42;

  return [
    `M ${r} ${top}`,
    `L ${x0} ${top}`,
    `C ${x0 + handleOut} ${top}, ${c - handleIn} ${topPeak}, ${c} ${topPeak}`,
    `C ${c + handleIn} ${topPeak}, ${x1 - handleOut} ${top}, ${x1} ${top}`,
    `L ${width - r} ${top}`,
    `A ${r} ${r} 0 0 1 ${width - r} ${bottom}`,
    `L ${x1} ${bottom}`,
    `C ${x1 - handleOut} ${bottom}, ${c + handleIn} ${botPeak}, ${c} ${botPeak}`,
    `C ${c - handleIn} ${botPeak}, ${x0 + handleOut} ${bottom}, ${x0} ${bottom}`,
    `L ${r} ${bottom}`,
    `A ${r} ${r} 0 0 1 ${r} ${top}`,
    "Z",
  ].join(" ");
}

function DockNavItem({ item, pending }: { item: NavItem; pending: number }) {
  const [hovered, setHovered] = useState(false);
  const { to, label, icon: Icon, end, badge } = item;

  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="relative z-10 shrink-0"
    >
      <NavLink
        to={to}
        end={end}
        className={({ isActive }) =>
          cx(
            "relative flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] transition-all duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] hover:scale-[1.06] active:scale-[0.97]",
            isActive ? "font-medium text-ink" : "text-muted hover:text-ink",
          )
        }
      >
        {({ isActive }) => (
          <>
            {isActive && (
              <motion.span
                layoutId="nav-active-pill"
                transition={{ type: "spring", stiffness: 420, damping: 32 }}
                className="absolute inset-0 rounded-full border border-white/16 bg-white/[0.1] shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]"
                aria-hidden
              />
            )}
            <span className={cx("relative z-10 transition-colors duration-200", isActive || hovered ? "text-accent" : "opacity-85")}>
              <Icon />
            </span>
            <span className="relative z-10">{label}</span>
            {badge && pending > 0 && (
              <span
                data-testid="approvals-badge"
                className="relative z-10 rounded-full bg-accent px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none text-accent-ink"
              >
                {pending}
              </span>
            )}
          </>
        )}
      </NavLink>
    </div>
  );
}

export function ConnectionBadge() {
  const { state } = useRealtime();
  const live = state === "open";
  const label = live ? "Live" : state === "closed" ? "Offline" : "Reconnecting…";
  return (
    <span
      data-testid="connection-badge"
      data-state={state}
      className={cx(
        "inline-flex items-center gap-2 rounded-full border px-2.5 py-0.5 font-mono text-[11px] backdrop-blur-md",
        live ? "border-ok/35 bg-ok/12 text-ink" : state === "closed" ? "border-bad/40 bg-bad/15 text-bad" : "border-warn/40 bg-warn/15 text-warn",
      )}
    >
      <Dot tone={live ? "ok" : state === "closed" ? "bad" : "warn"} pulse={live} />
      {label}
    </span>
  );
}

function DisconnectedBanner() {
  const { state } = useRealtime();
  if (state === "open" || state === "idle" || state === "connecting") return null;
  return (
    <div role="status" data-testid="disconnected-banner" className="mx-auto mt-3 max-w-[1720px] rounded-2xl border border-warn/40 bg-warn/15 px-5 py-2 text-center text-xs text-warn backdrop-blur-md">
      {state === "closed"
        ? "Live updates are off for this workspace. Data may be out of date until you refresh."
        : "Live connection lost. Reconnecting — what you see may be out of date."}
    </div>
  );
}

export default function AppShell() {
  const { me, logout } = useAuth();
  const { workspace, workspaces, select } = useWorkspace();
  const overview = useResource(
    useCallback(() => api.overview(workspace.id), [workspace.id]),
    [workspace.id],
    ["approval.", "workflow."],
  );
  const pending = overview.data?.pending_approvals ?? 0;

  const navRef = useRef<HTMLElement | null>(null);
  const glassClipRef = useRef<HTMLDivElement | null>(null);
  const strokePathRef = useRef<SVGPathElement | null>(null);
  const widthRef = useRef(0);
  const [hasShape, setHasShape] = useState(false);

  const rawX = useMotionValue(0);
  const rawAmp = useMotionValue(0);
  const springX = useSpring(rawX, { stiffness: 360, damping: 30, mass: 0.45 });
  const springAmp = useSpring(rawAmp, { stiffness: 340, damping: 26, mass: 0.45 });

  const syncShape = useCallback(() => {
    const w = widthRef.current;
    if (w <= 0) return;
    const d = buildBulgePath(w, springX.get(), springAmp.get());
    if (glassClipRef.current) {
      glassClipRef.current.style.clipPath = `path('${d}')`;
    }
    if (strokePathRef.current) {
      strokePathRef.current.setAttribute("d", d);
    }
  }, [springX, springAmp]);

  useEffect(() => {
    if (hasShape) syncShape();
  }, [hasShape, syncShape]);

  useEffect(() => {
    const unsubX = springX.on("change", syncShape);
    const unsubAmp = springAmp.on("change", syncShape);
    return () => {
      unsubX();
      unsubAmp();
    };
  }, [springX, springAmp, syncShape]);

  useEffect(() => {
    const el = navRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const w = el.getBoundingClientRect().width || el.offsetWidth;
      if (w > 0) {
        widthRef.current = w;
        setHasShape(true);
        syncShape();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncShape]);

  const handleNavMove = (e: React.MouseEvent<HTMLElement>) => {
    if (!navRef.current) return;
    const rect = navRef.current.getBoundingClientRect();
    rawX.set(e.clientX - rect.left);
    rawAmp.set(MAX_BUMP);
  };

  return (
    <div className="relative flex min-h-full flex-col">
      {/* Compact 3-island Liquid Glass top bar with continuous curved bulge */}
      <header className="sticky top-0 z-30 px-4 pt-3.5 md:px-6">
        <div className="mx-auto flex max-w-[1720px] flex-wrap items-center justify-between gap-3">
          {/* Left island — exact h-10 baseline */}
          <div className="liquid-pill flex h-10 min-w-0 items-center gap-3 rounded-full px-3.5">
            <div className="flex items-center gap-2.5">
              <BrandMark size={24} />
              <span className="font-display text-sm font-semibold tracking-tight text-ink">ClaudeBridge</span>
            </div>
            <span className="hidden h-3.5 w-px bg-white/12 sm:block" aria-hidden />
            {workspaces.length > 1 ? (
              <Select aria-label="Workspace" className="h-7 w-auto min-w-[115px] rounded-full border-white/12 bg-white/[0.05] py-0 text-xs" value={workspace.id} onChange={(e) => select(e.target.value)}>
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id} className="bg-surface text-ink">
                    {w.name}
                  </option>
                ))}
              </Select>
            ) : (
              <span className="hidden truncate font-mono text-[11px] text-muted sm:inline" title={workspace.name}>
                {workspace.name}
              </span>
            )}
          </div>

          {/* Center island: Continuous #glass-refracted bar that bulges smoothly around cursor */}
          <nav
            ref={navRef}
            aria-label="Main"
            onMouseMove={handleNavMove}
            onMouseEnter={handleNavMove}
            onMouseLeave={() => rawAmp.set(0)}
            className={cx(
              "relative order-3 flex h-10 w-full items-center gap-1 overflow-x-auto px-2.5 xl:order-2 xl:w-auto xl:overflow-visible",
              !hasShape && "liquid-pill rounded-full",
            )}
          >
            {hasShape && (
              <>
                <div
                  ref={glassClipRef}
                  aria-hidden
                  style={{ height: TOTAL_HEIGHT, top: -PAD_Y }}
                  className="liquid-pill pointer-events-none absolute inset-x-0 z-0 hidden border-0 shadow-none xl:block"
                />
                <svg
                  aria-hidden
                  style={{ height: TOTAL_HEIGHT, top: -PAD_Y }}
                  className="pointer-events-none absolute inset-x-0 z-0 hidden w-full overflow-visible xl:block"
                >
                  <defs>
                    <linearGradient id="cb-nav-rim" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="rgba(255,255,255,0.22)" />
                      <stop offset="50%" stopColor="rgba(255,255,255,0.08)" />
                      <stop offset="100%" stopColor="rgba(255,255,255,0.12)" />
                    </linearGradient>
                  </defs>
                  <path
                    ref={strokePathRef}
                    fill="none"
                    stroke="url(#cb-nav-rim)"
                    strokeWidth="1"
                  />
                </svg>
                <div aria-hidden className="liquid-pill pointer-events-none absolute inset-0 z-0 rounded-full xl:hidden" />
              </>
            )}
            {NAV.map((item) => (
              <DockNavItem key={item.to} item={item} pending={pending} />
            ))}
          </nav>

          {/* Right island — exact h-10 baseline */}
          <div className="liquid-pill order-2 flex h-10 items-center gap-2.5 rounded-full px-3 xl:order-3">
            <ConnectionBadge />
            <span className="hidden text-xs text-muted lg:inline">{me?.user.display_name}</span>
            <button
              type="button"
              onClick={() => void logout()}
              className="rounded-full border border-white/12 bg-white/[0.05] px-2.5 py-1 text-xs text-muted transition-colors hover:border-white/25 hover:bg-white/[0.1] hover:text-ink"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      <DisconnectedBanner />

      <main className="relative flex-1 px-4 py-5 md:px-6 md:py-5">
        <div className="mx-auto max-w-[1720px]">
          <Suspense fallback={<LoadingRows rows={4} label="Loading page" />}>
            <Outlet />
          </Suspense>
        </div>
      </main>
    </div>
  );
}
