'use client';

// A live generative plate. Draws one GENERATORS entry into a canvas that
// fills its parent; animates only while on screen (and never under
// prefers-reduced-motion), at ~24 fps so a page of eight plates stays cheap.

import { useEffect, useRef } from 'react';
import { GENERATORS, drawCover, type CoverSpec, type GenId } from './gen';

type Props = {
  gen: GenId;
  seed?: number;
  accent?: string;
  animate?: boolean;
  cover?: Omit<CoverSpec, 'gen' | 'seed' | 'accent'>;
  className?: string;
  style?: React.CSSProperties;
  t0?: number;
};

export default function Plate({ gen, seed = 78, accent = '#8b7bff', animate = true, cover, className, style, t0 = 3 }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const coverKey = cover ? JSON.stringify(cover) : '';

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const g = GENERATORS[gen];
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const live = animate && g.animated && !reduce;
    let w = 0, h = 0, raf = 0, visible = false, last = 0, dirty = true;
    const start = performance.now();

    const render = (t: number) => {
      ctx.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
      if (cover) drawCover(ctx, w, h, { ...cover, gen, seed, accent, t });
      else g.draw({ ctx, w, h, seed, t, accent });
    };
    const resize = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = Math.max(1, Math.round(r.width)); h = Math.max(1, Math.round(r.height));
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      dirty = true;
    };
    let drawn = false;
    // Offscreen plates still get one still frame (when the browser is idle),
    // so full-page captures and fast scrolls never show an empty plate.
    const idle = (window.requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 200)))(() => {
      if (!drawn) { drawn = true; dirty = false; render(t0); }
    });
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (!visible) return;
      if (!live && !dirty) return;
      drawn = true;
      if (live && now - last < 42 && !dirty) return;
      last = now; dirty = false;
      render(live ? t0 + (now - start) / 1000 : t0);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) dirty = true; }, { rootMargin: '120px' });
    io.observe(canvas);
    resize();
    document.fonts?.ready.then(() => { dirty = true; });
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf); ro.disconnect(); io.disconnect();
      (window.cancelIdleCallback ?? clearTimeout)(idle as number);
    };
  }, [gen, seed, accent, animate, coverKey, t0]);

  return <canvas ref={ref} className={className} style={{ display: 'block', width: '100%', height: '100%', ...style }} aria-hidden />;
}

/** Render a plate (or cover) offscreen at an exact size and download it. */
export function exportPng(spec: CoverSpec & { plain?: boolean }, w: number, h: number, name: string) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d')!;
  if (spec.plain) GENERATORS[spec.gen].draw({ ctx, w, h, seed: spec.seed, t: spec.t ?? 4, accent: spec.accent });
  else drawCover(ctx, w, h, spec);
  c.toBlob((b) => {
    if (!b) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(b);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }, 'image/png');
}
