import { useEffect, useRef } from "react";

const FALLBACK_BEVEL_SVG =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" preserveAspectRatio="none">
      <rect width="128" height="128" fill="rgb(128,128,128)"/>
      <rect x="2" y="2" width="124" height="124" rx="62" fill="none" stroke="rgb(148,148,128)" stroke-width="4"/>
    </svg>`,
  );

/**
 * Generates a subtle 160x160 rounded-pill bevel map where the central 74% is completely neutral
 * (128, 128) for razor-sharp UI text, refracting gently only at the curved outer edge.
 */
function buildCrystalBevelMap(): string | null {
  if (typeof document === "undefined") return null;
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return null;

  const size = 160;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const img = ctx.createImageData(size, size);
  const data = img.data;
  const half = size / 2;
  const radius = size * 0.48;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5 - half) / radius;
      const ny = (y + 0.5 - half) / radius;
      const d = Math.hypot(nx, ny);

      let rx = 128;
      let gy = 128;
      if (d > 0.74 && d > 0.0001) {
        const t = Math.min(1, (d - 0.74) / 0.26);
        const rim = t * t * (3 - 2 * t);
        const strength = 24 * rim;
        rx = Math.round(128 - (nx / d) * strength);
        gy = Math.round(128 - (ny / d) * strength);
      }

      const idx = (y * size + x) * 4;
      data[idx] = Math.max(0, Math.min(255, rx));
      data[idx + 1] = Math.max(0, Math.min(255, gy));
      data[idx + 2] = 128;
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL("image/png");
}

/**
 * Global SVG #glass filter reserved for floating pills, buttons, and overlays so workspace
 * panels remain crisp and high-contrast.
 */
export default function LiquidGlassDefs() {
  const mapRef = useRef<SVGFEImageElement | null>(null);

  useEffect(() => {
    const url = buildCrystalBevelMap();
    if (!url) return;
    mapRef.current?.setAttribute("href", url);
  }, []);

  return (
    <svg
      aria-hidden="true"
      style={{ position: "absolute", width: 0, height: 0, pointerEvents: "none" }}
      width="0"
      height="0"
    >
      <defs>
        <filter
          id="glass"
          x="-25%"
          y="-25%"
          width="150%"
          height="150%"
          primitiveUnits="objectBoundingBox"
          colorInterpolationFilters="sRGB"
        >
          <feImage
            ref={mapRef}
            href={FALLBACK_BEVEL_SVG}
            x="-25%"
            y="-25%"
            width="150%"
            height="150%"
            preserveAspectRatio="none"
            result="map"
          />
          <feGaussianBlur in="SourceGraphic" stdDeviation="0.01" result="blur" />
          <feDisplacementMap
            id="disp"
            in="blur"
            in2="map"
            scale="0.35"
            xChannelSelector="R"
            yChannelSelector="G"
          />
        </filter>
      </defs>
    </svg>
  );
}
