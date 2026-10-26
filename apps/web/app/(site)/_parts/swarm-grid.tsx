'use client';

// Hero A's backdrop: the fleet as an infinite floor of agent cells on a
// tilted plane, receding steadily into a fogged horizon. A sparse few cells
// glow in the product lights. Nothing else moves. Canvas 2D at devicePixelRatio, ~30 fps,
// paused offscreen and under prefers-reduced-motion (one still frame).

import { useEffect, useRef } from 'react';

const LIGHTS = ['#8b7bff', '#3d6bff', '#4dff9a'];

// deterministic hash so a cell keeps its state as it scrolls past
const hash = (x: number, z: number) => {
  let h = (x * 374761393 + z * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

export default function SwarmGrid() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let w = 0, h = 0, dpr = 1, raf = 0, last = 0, visible = true;
    const t0 = performance.now();

    const resize = () => {
      const r = cv.getBoundingClientRect();
      dpr = Math.min(2, window.devicePixelRatio || 1);
      w = Math.max(1, r.width); h = Math.max(1, r.height);
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      draw(still ? 6 : (performance.now() - t0) / 1000);
    };

    // A tilted plane in true perspective (crawl-style), receding steadily
    // into the horizon. Cells keep their identity by (column, row) as they
    // move; a sparse few glow in the product lights and fade with distance.
    const draw = (t: number) => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const horizon = h * 0.3, cx = w / 2;
      const cam = h * 0.42, focal = Math.max(w, 720) * 0.85;   // width-based: phones get smaller cells
      const speed = 0.5;                          // rows per second, away from the viewer
      const frac = (t * speed) % 1, base = Math.floor(t * speed);
      const S = 0.32, rows = 380, zNear = 0.45, hl = 1 / dpr;   // world row spacing, row count
      ctx.lineWidth = hl;
      for (let zi = rows; zi >= 0; zi--) {
        const z = zNear + (zi + frac) * S;        // + frac: the plane moves away
        const k = focal / z;
        const y = horizon + (cam * k) / focal;
        if (y > h + 40) continue;
        const pitch = k * S * 0.85;
        const dy = (cam * k) / focal - (cam * (focal / (z + S))) / focal; // gap to the next row back
        const size = Math.min(260, pitch * 0.72), hy = Math.min(size * 0.55, dy * 0.72);
        // far rows dissolve into the glow instead of piling into a bright band
        const nearH = Math.min(1, Math.max(0, (y - horizon) / (h * 0.16)));
        const fog = Math.pow(1 - zi / rows, 1.4) * Math.min(1, Math.max(0, (pitch - 5) / 18)) * nearH;
        if (fog < 0.01) continue;
        const row = zi - base;
        const span = Math.ceil((w * 0.55) / pitch) + 1;
        for (let col = -span; col <= span; col++) {
          const x = cx + col * pitch;
          const r = hash(col, row);
          if (r < 0.014) {
            // a lit cell: a soft fill and a crisp outline in its product light
            const c = LIGHTS[Math.floor(r * 300) % 3], p = 0.55 + 0.45 * Math.sin(t * 1.4 + r * 900);
            ctx.globalAlpha = fog * p * 0.42; ctx.fillStyle = c;
            ctx.fillRect(x - size / 2, y - hy / 2, size, hy);
            ctx.globalAlpha = fog * p; ctx.strokeStyle = c;
            ctx.strokeRect(Math.round((x - size / 2) * dpr) / dpr + hl / 2, Math.round((y - hy / 2) * dpr) / dpr + hl / 2, size, hy);
          } else if (size < 2.5) {
            ctx.globalAlpha = fog * 0.32;
            ctx.fillStyle = '#e8e8ec';
            ctx.fillRect(x - size / 2, y - hy / 2, Math.max(hl, size), Math.max(hl, hy));
          } else {
            ctx.globalAlpha = fog * (0.2 + 0.18 * r);
            ctx.strokeStyle = '#e8e8ec';
            ctx.strokeRect(Math.round((x - size / 2) * dpr) / dpr + hl / 2, Math.round((y - hy / 2) * dpr) / dpr + hl / 2, size, hy);
          }
        }
      }
      ctx.globalAlpha = 1;
    };

    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (!visible || now - last < 33) return;
      last = now;
      draw((now - t0) / 1000);
    };

    const ro = new ResizeObserver(resize);
    ro.observe(cv);
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; });
    io.observe(cv);
    resize();
    if (!still) raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); };
  }, []);

  return <canvas ref={ref} aria-hidden style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }} />;
}

/** The orbit motif: the plain square mark with one tilted orbit and a phosphor square riding it. */
export function OrbitMark({ size = 220, still = false }: { size?: number; still?: boolean }) {
  const s = size, m = s * 0.26, c = (s - m) / 2, sw = Math.max(1, s / 170);
  const rx = s * 0.46, ry = s * 0.15, cx = s / 2, cy = s / 2;
  const ring = `M${cx + rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx - rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx + rx} ${cy}`;
  const id = `om-front-${s}`;
  return (
    <svg width={s} height={s * 0.62} viewBox={`0 ${s * 0.19} ${s} ${s * 0.62}`} aria-hidden className="om">
      <defs><clipPath id={id}><rect x={0} y={cy} width={s} height={s} /></clipPath></defs>
      <g transform={`rotate(-9 ${cx} ${cy})`}><path d={ring} fill="none" stroke="#f4f4f7" strokeWidth={sw} /></g>
      <path fill="#f4f4f7" d={`M${c} ${c}h${m}v${m}h-${m}Z`} />
      {/* the near half of the orbit passes in front of the mark */}
      <g transform={`rotate(-9 ${cx} ${cy})`}>
        <path d={ring} fill="none" stroke="#f4f4f7" strokeWidth={sw} clipPath={`url(#${id})`} />
        <rect width={s * 0.05} height={s * 0.05} x={-s * 0.025} y={-s * 0.025} fill="#4dff9a">
          {still
            ? <set attributeName="transform" to={`translate(${cx + rx * 0.82} ${cy + ry * 0.57})`} />
            : <animateMotion dur="10s" repeatCount="indefinite" path={ring} />}
        </rect>
      </g>
    </svg>
  );
}
