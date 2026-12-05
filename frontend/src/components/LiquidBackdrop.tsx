import { useEffect, useRef } from "react";

const VERTEX_SHADER = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Linear / Vercel-inspired architectural backdrop: pure Zinc-950 (#09090b), razor-sharp
// 40px hairline coordinate grid with subtle "+" intersection ticks illuminated only by a
// restrained top-edge studio spotlight and soft cursor proximity.
const FRAGMENT_SHADER = `
precision mediump float;
varying vec2 v_uv;
uniform float u_time;
uniform vec2 u_res;
uniform vec2 u_mouse;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

void main() {
  vec2 aspect = vec2(u_res.x / max(u_res.y, 1.0), 1.0);
  vec2 uv = (v_uv - 0.5) * aspect;
  vec2 m = (u_mouse - 0.5) * aspect;

  // Base Zinc-950 (#09090b)
  vec3 col = vec3(0.035, 0.035, 0.043);

  // Restrained top-center studio wash right behind the floating #glass header bar
  float topMask = exp(-max(0.0, 0.98 - v_uv.y) * 5.2);
  float emberSpot = exp(-length((uv - vec2(0.14 * aspect.x, 0.52)) * vec2(0.85, 1.5)) * 1.9);
  float violetSpot = exp(-length((uv - vec2(-0.18 * aspect.x, 0.52)) * vec2(0.85, 1.5)) * 1.9);

  col += vec3(0.45, 0.14, 0.16) * emberSpot * topMask * 0.28;
  col += vec3(0.24, 0.16, 0.52) * violetSpot * topMask * 0.28;

  // Precision 40px architectural grid + "+" ticks
  float stepPx = 40.0;
  vec2 p = gl_FragCoord.xy;
  vec2 cell = mod(p, stepPx);
  vec2 distToEdge = min(cell, stepPx - cell);

  float lineX = 1.0 - smoothstep(0.0, 1.0, distToEdge.x);
  float lineY = 1.0 - smoothstep(0.0, 1.0, distToEdge.y);
  float gridLine = max(lineX, lineY);

  // Tiny "+" crosshair ticks at grid intersections
  float crossArm = step(max(distToEdge.x, distToEdge.y), 3.5) * gridLine;

  float cursorGlow = exp(-length(uv - m) * 3.4);
  float visibility = clamp(topMask * 0.85 + cursorGlow * 0.95 + 0.18, 0.0, 1.0);

  // Ultra-subtle lines (2.4% base, up to ~7% under cursor/top edge)
  col += vec3(1.0, 1.0, 1.0) * gridLine * visibility * 0.026;
  col += mix(vec3(1.0), vec3(1.0, 0.45, 0.45), cursorGlow) * crossArm * visibility * 0.055;

  // Subtle neutral spotlight following cursor so crystal #glass bevels catch light cleanly
  col += vec3(0.14, 0.13, 0.19) * cursorGlow * 0.09;

  // Micro-dither to keep dark gradients completely band-free
  col += (hash(p + fract(u_time)) - 0.5) * (1.0 / 255.0);

  gl_FragColor = vec4(max(col, 0.0), 1.0);
}
`;

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export default function LiquidBackdrop() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return;

    let gl: WebGLRenderingContext | null = null;
    try {
      gl = canvas.getContext("webgl", { alpha: false, antialias: false, powerPreference: "low-power" });
    } catch {
      gl = null;
    }
    if (!gl) return;

    const vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    if (!vs || !fs) return;

    const program = gl.createProgram();
    if (!program) return;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const posLoc = gl.getAttribLocation(program, "a_pos");
    const timeLoc = gl.getUniformLocation(program, "u_time");
    const resLoc = gl.getUniformLocation(program, "u_res");
    const mouseLoc = gl.getUniformLocation(program, "u_mouse");

    gl.useProgram(program);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const targetMouse = { x: 0.5, y: 0.85 };
    const mouse = { x: 0.5, y: 0.85 };
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const width = Math.max(1, Math.floor(window.innerWidth * dpr));
      const height = Math.max(1, Math.floor(window.innerHeight * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl?.viewport(0, 0, width, height);
    };

    const onMove = (e: PointerEvent) => {
      targetMouse.x = e.clientX / Math.max(window.innerWidth, 1);
      targetMouse.y = 1 - e.clientY / Math.max(window.innerHeight, 1);
      wake();
    };

    resize();
    window.addEventListener("resize", resize);
    window.addEventListener("pointermove", onMove, { passive: true });

    let raf = 0;
    const start = performance.now();
    let lastMove = start;
    const IDLE_MS = 3000; // after this long without pointer movement (and once the glow has settled) stop drawing

    const schedule = () => {
      if (raf === 0 && !document.hidden) raf = window.requestAnimationFrame(draw);
    };

    const draw = (now: number) => {
      raf = 0;
      if (!gl) return;
      mouse.x += (targetMouse.x - mouse.x) * 0.08;
      mouse.y += (targetMouse.y - mouse.y) * 0.08;
      gl.uniform1f(timeLoc, (now - start) / 1000);
      gl.uniform2f(resLoc, canvas.width, canvas.height);
      gl.uniform2f(mouseLoc, mouse.x, mouse.y);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      const settled = Math.abs(targetMouse.x - mouse.x) < 0.001 && Math.abs(targetMouse.y - mouse.y) < 0.001;
      if (!reducedMotion && (!settled || now - lastMove < IDLE_MS)) schedule();
    };

    const wake = () => {
      lastMove = performance.now();
      schedule();
    };

    const onVisibility = () => {
      if (document.hidden && raf !== 0) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      } else if (!document.hidden) {
        wake();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("resize", wake);
    schedule();

    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      window.removeEventListener("resize", wake);
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("visibilitychange", onVisibility);
      gl?.deleteBuffer(buffer);
      gl?.deleteProgram(program);
      gl?.deleteShader(vs);
      gl?.deleteShader(fs);
    };
  }, []);

  return (
    <div className="pointer-events-none fixed inset-0 z-0 overflow-hidden bg-canvas" aria-hidden>
      <div
        className="absolute inset-0"
        style={{
          background:
            "radial-gradient(ellipse 55% 28% at 50% 0%, rgba(255, 99, 99, 0.08), transparent 72%)",
        }}
      />
      <canvas ref={canvasRef} className="h-full w-full" />
    </div>
  );
}
