'use client';

// Orbital Lab cover: a plate with a big centred mono title, a FIG. number and
// the mark in the corner. Static (one frame), redrawn on resize and once the
// webfonts arrive.

import { useEffect, useRef } from 'react';
import { GENERATORS, INK, PAPER, cssFamily, rgba, type GenId } from '../../_kit/gen';

export type LabCoverSpec = { gen: GenId; seed: number; accent: string; title: string; sub?: string; fig: string; kicker?: string; boxed?: boolean };

type LS = CanvasRenderingContext2D & { letterSpacing: string };

export function drawLabCover(ctx: CanvasRenderingContext2D, w: number, h: number, c: LabCoverSpec) {
  GENERATORS[c.gen].draw({ ctx, w, h, seed: c.seed, t: 4, accent: c.accent });
  const vg = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.15, w / 2, h / 2, Math.max(w, h) * 0.7);
  vg.addColorStop(0, 'rgba(11,11,13,0.25)');
  vg.addColorStop(1, 'rgba(11,11,13,0.7)');
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, w, h);

  const mono = cssFamily('--font-jetbrains', "'JetBrains Mono', ui-monospace, monospace");
  const lines = c.title.toUpperCase().split('\n');
  const longest = Math.max(...lines.map((l) => l.length));
  const size = Math.min(w / (longest * 0.7), h / (lines.length * 2.1), w * 0.08);
  const lh = size * 1.1;
  const total = lh * lines.length + (c.sub ? size * 0.85 : 0);
  let y = h / 2 - total / 2 + lh / 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `600 ${size}px ${mono}`;
  (ctx as LS).letterSpacing = `${size * 0.05}px`;
  if (c.boxed) {
    const bw = Math.max(...lines.map((l) => ctx.measureText(l).width)) + size * 1.2;
    const bh = total + size * 0.6;
    ctx.fillStyle = 'rgba(11,11,13,0.92)';
    ctx.fillRect(w / 2 - bw / 2, y - lh / 2 - size * 0.3, bw, bh);
    ctx.strokeStyle = c.accent;
    ctx.lineWidth = Math.max(1, size * 0.04);
    ctx.strokeRect(w / 2 - bw / 2, y - lh / 2 - size * 0.3, bw, bh);
  }
  ctx.shadowColor = 'rgba(0,0,0,0.9)';
  ctx.shadowBlur = size * 0.45;
  ctx.fillStyle = PAPER;
  for (const l of lines) { ctx.fillText(l, w / 2, y); y += lh; }
  if (c.sub) {
    ctx.font = `500 ${size * 0.34}px ${mono}`;
    (ctx as LS).letterSpacing = `${size * 0.1}px`;
    ctx.shadowBlur = 0;
    const sw = ctx.measureText(c.sub.toUpperCase()).width + size * 0.6;
    ctx.fillStyle = 'rgba(11,11,13,0.88)';
    ctx.fillRect(w / 2 - sw / 2, y - size * 0.3, sw, size * 0.62);
    ctx.fillStyle = c.accent;
    ctx.fillText(c.sub.toUpperCase(), w / 2, y + size * 0.02);
  }
  ctx.shadowBlur = 0;

  // furniture: mark top-left, FIG. top-right, kicker bottom-left
  const k = Math.max(9, Math.min(w, h) * 0.022);
  const m = k * 1.15, px = k * 2.2;
  ctx.fillStyle = PAPER;
  ctx.fillRect(px, px, m, m);
  ctx.fillStyle = INK;
  ctx.fillRect(px + (m * 5) / 12, px + (m * 5) / 12, m / 6, m / 6);
  ctx.font = `500 ${k}px ${mono}`;
  (ctx as LS).letterSpacing = `${k * 0.14}px`;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'right';
  ctx.fillStyle = rgba('#e8e8ec', 0.75);
  ctx.fillText(c.fig, w - px, px + m * 0.05);
  if (c.kicker) {
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(c.kicker.toUpperCase(), px, h - px);
    ctx.textAlign = 'right';
    ctx.fillStyle = c.accent;
    ctx.fillText('■', w - px, h - px);
  }
  (ctx as LS).letterSpacing = '0px';
}

export default function LabCover({ spec, style }: { spec: LabCoverSpec; style?: React.CSSProperties }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const key = JSON.stringify(spec);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    const draw = () => {
      const r = c.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(r.width)), h = Math.max(1, Math.round(r.height));
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawLabCover(ctx, w, h, spec);
    };
    const ro = new ResizeObserver(draw);
    ro.observe(c);
    document.fonts?.ready.then(draw);
    return () => ro.disconnect();
    // spec is captured by value through `key`
     
  }, [key]);
  return <canvas ref={ref} aria-hidden style={{ display: 'block', width: '100%', height: '100%', ...style }} />;
}
