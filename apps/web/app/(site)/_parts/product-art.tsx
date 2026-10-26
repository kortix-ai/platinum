'use client';

// The product banners' visuals, one per product, each explaining the product
// rather than decorating it. Canvas 2D at devicePixelRatio (≤ 2), sized to the
// element on every resize, animated only on screen and frozen to a still
// frame under prefers-reduced-motion. Edges fade out through a CSS mask on
// the wrapper (.pa), so nothing ends in a hard panel cut.
//   volumes    one volume seen from above, the fleet tiled around it in square
//              rings: a sync wave ripples out, commits hop in, a fork slides off
//   sandboxes  a field of cells cold-starting in calm waves
//   inference  token streams: columns of tokens flowing out, phosphor heads

import { useEffect, useRef } from 'react';
import { drawVolumes } from './volumes-art';

type Kind = 'volumes' | 'sandboxes' | 'inference';
type Draw = (c: CanvasRenderingContext2D, w: number, h: number, t: number, light: string) => void;

const INK = '#0a0a0c', LINE = '232,232,236';

function rgba(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
function hash(i: number) { let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; }

// ── volumes: one volume, the shared floor of the fleet (volumes-art.ts) ────
const volumes: Draw = (c, w, h, t, light) =>
  drawVolumes(c, w, h, t, light, getComputedStyle(document.body).getPropertyValue('--font-plex-mono') || 'ui-monospace');

// ── sandboxes: cells cold-starting in calm waves ───────────────────────────
const sandboxes: Draw = (c, w, h, t, light) => {
  c.fillStyle = INK; c.fillRect(0, 0, w, h);
  const cell = Math.max(8, Math.round(h / 30)), gap = Math.round(cell * 0.5), p = cell + gap;
  const cols = Math.ceil(w / p) + 1, rows = Math.ceil(h / p) + 1;
  const origins = [[cols * 0.7, rows * 0.35], [cols * 0.4, rows * 0.75], [cols * 0.9, rows * 0.85]];
  for (let r = 0; r < rows; r++) for (let k = 0; k < cols; k++) {
    const x = k * p, y = r * p, i = r * cols + k;
    let e = 0;
    origins.forEach(([ox, oy], j) => {
      const d = Math.hypot(k - ox, r - oy), wv = ((t * 0.7 + j * 1.7) * 7 - d) % 26;
      if (wv > 0 && wv < 3) e = Math.max(e, 1 - wv / 3);
    });
    const running = hash(i) < 0.12;
    if (running) { c.fillStyle = rgba(light, 0.55 + e * 0.45); c.fillRect(x, y, cell, cell); }
    else if (e > 0.02) { c.fillStyle = `rgba(${LINE},${0.06 + e * 0.6})`; c.fillRect(x, y, cell, cell); }
    else { c.strokeStyle = `rgba(${LINE},.1)`; c.strokeRect(x + 0.5, y + 0.5, cell - 1, cell - 1); }
  }
};

// ── inference: token streams ───────────────────────────────────────────────
const GLYPHS = 'abcdefghijklmnopqrstuvwxyz0123456789{}<>=_./';
const inference: Draw = (c, w, h, t, light) => {
  c.fillStyle = INK; c.fillRect(0, 0, w, h);
  const fs = Math.max(11, Math.round(h / 26)), cw = fs * 1.1, cols = Math.ceil(w / cw);
  c.font = `500 ${fs}px ${getComputedStyle(document.body).getPropertyValue('--font-plex-mono') || 'ui-monospace'}, monospace`;
  c.textAlign = 'center';
  for (let k = 0; k < cols; k++) {
    const speed = 0.35 + hash(k) * 0.9, len = 6 + Math.floor(hash(k + 7) * 14);
    const head = ((t * speed * 6 + hash(k + 3) * 40) % (h / fs + len)) | 0;
    for (let j = 0; j < len; j++) {
      const row = head - j;
      if (row < 0 || row * fs > h + fs) continue;
      const g = GLYPHS[(hash(k * 131 + row * 17 + Math.floor(t * 2 * (j === 0 ? 1 : 0))) * GLYPHS.length) | 0];
      c.fillStyle = j === 0 ? light : `rgba(${LINE},${Math.max(0, 0.5 - j / len * 0.5)})`;
      c.fillText(g, k * cw + cw / 2, row * fs);
    }
  }
};

const DRAW: Record<Kind, Draw> = { volumes, sandboxes, inference };

export default function ProductArt({ kind, light }: { kind: Kind; light: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current; if (!cv) return;
    const ctx = cv.getContext('2d'); if (!ctx) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let w = 0, h = 0, raf = 0, on = false, last = 0;
    const t0 = performance.now();
    const size = () => {
      const r = cv.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
      w = Math.max(1, r.width); h = Math.max(1, r.height);
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      DRAW[kind](ctx, w, h, 4, light);
    };
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (!on || still || now - last < 33) return;
      last = now; DRAW[kind](ctx, w, h, 4 + (now - t0) / 1000, light);
    };
    const ro = new ResizeObserver(size); ro.observe(cv);
    const io = new IntersectionObserver(([e]) => { on = e.isIntersecting; }); io.observe(cv);
    size(); raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); };
  }, [kind, light]);
  return <div className="pa"><canvas ref={ref} aria-hidden /></div>;
}
