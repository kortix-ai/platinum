'use client';

// A canvas that fills its parent and runs one Cold Chrome renderer. Draws a
// still frame when idle, animates only on screen (and never under
// prefers-reduced-motion), at ~24 fps.

import { useEffect, useRef } from 'react';

export type Render = (ctx: CanvasRenderingContext2D, w: number, h: number, t: number) => void;

export function fam(varName: string, fallback: string) {
  if (typeof document === 'undefined') return fallback;
  const el = document.querySelector('.cc') ?? document.body;
  const v = getComputedStyle(el).getPropertyValue(varName).trim();
  return v ? `${v}, ${fallback}` : fallback;
}

export default function MetalCanvas({ render, animate = false, deps = [] }: { render: Render; animate?: boolean; deps?: unknown[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const renderRef = useRef(render);
  renderRef.current = render;
  const key = JSON.stringify(deps);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const live = animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let w = 0, h = 0, raf = 0, visible = false, last = 0, dirty = true, drawn = false;
    const start = performance.now();
    const draw = (t: number) => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderRef.current(ctx, w, h, t);
    };
    const resize = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = Math.max(1, Math.round(r.width)); h = Math.max(1, Math.round(r.height));
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      dirty = true;
    };
    const ric = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 250));
    const cic = window.cancelIdleCallback ?? window.clearTimeout;
    let idle = 0;
    const scheduleIdle = () => { idle = ric(() => { if (!drawn) { drawn = true; dirty = false; draw(3); } }) as number; };
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (!visible) return;
      if (!live && !dirty) return;
      if (live && !dirty && now - last < 42) return;
      last = now; dirty = false; drawn = true;
      draw(live ? 3 + (now - start) / 1000 : 3);
    };
    const ro = new ResizeObserver(() => { resize(); drawn = false; scheduleIdle(); });
    ro.observe(canvas);
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) dirty = true; }, { rootMargin: '200px' });
    io.observe(canvas);
    resize();
    scheduleIdle();
    document.fonts?.ready.then(() => { dirty = true; drawn = false; scheduleIdle(); });
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); cic(idle); };
  }, [animate, key]);

  return <canvas ref={ref} aria-hidden style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }} />;
}
