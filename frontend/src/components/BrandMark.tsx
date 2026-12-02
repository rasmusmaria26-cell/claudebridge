import { useId } from "react";
import { cx } from "./ui";

/**
 * Geometric ClaudeBridge mark: two autonomous agent nodes linked across an arched span
 * through a central human-governance keystone diamond.
 */
export default function BrandMark({
  size = 28,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const uid = useId();
  const arcGrad = `cb-arc-${uid}`;
  const bgGrad = `cb-bg-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={cx("shrink-0", className)}
    >
      <defs>
        <linearGradient id={bgGrad} x1="2" y1="2" x2="30" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="rgba(255, 99, 99, 0.22)" />
          <stop offset="55%" stopColor="rgba(255, 255, 255, 0.06)" />
          <stop offset="100%" stopColor="rgba(167, 139, 250, 0.22)" />
        </linearGradient>
        <linearGradient id={arcGrad} x1="6" y1="21" x2="26" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ff6363" />
          <stop offset="50%" stopColor="#ff9b8e" />
          <stop offset="100%" stopColor="#a78bfa" />
        </linearGradient>
      </defs>

      {/* Rounded glass badge housing */}
      <rect x="1" y="1" width="30" height="30" rx="9" fill={`url(#${bgGrad})`} />
      <rect x="1" y="1" width="30" height="30" rx="9" stroke="rgba(255,255,255,0.28)" strokeWidth="1" />

      {/* Lower deck span line */}
      <path
        d="M7.5 21.5H24.5"
        stroke="rgba(255,255,255,0.28)"
        strokeWidth="1.25"
        strokeLinecap="round"
      />

      {/* Luminous bridge arch connecting left & right agent nodes */}
      <path
        d="M7.5 21.5C9.2 12.2 22.8 12.2 24.5 21.5"
        stroke={`url(#${arcGrad})`}
        strokeWidth="2"
        strokeLinecap="round"
      />

      {/* Left agent terminal */}
      <circle cx="7.5" cy="21.5" r="2.35" fill="#ff6363" />
      <circle cx="7.5" cy="21.5" r="4.1" stroke="#ff6363" strokeOpacity="0.28" strokeWidth="1" />

      {/* Right agent terminal */}
      <circle cx="24.5" cy="21.5" r="2.35" fill="#a78bfa" />
      <circle cx="24.5" cy="21.5" r="4.1" stroke="#a78bfa" strokeOpacity="0.28" strokeWidth="1" />

      {/* Central human-governance keystone diamond */}
      <path
        d="M16 7.5L19.1 10.6L16 13.7L12.9 10.6L16 7.5Z"
        fill="#fafafa"
      />
      <path
        d="M16 13.7V21.5"
        stroke="rgba(250,250,250,0.45)"
        strokeWidth="1.15"
        strokeDasharray="1.8 1.8"
      />
    </svg>
  );
}
