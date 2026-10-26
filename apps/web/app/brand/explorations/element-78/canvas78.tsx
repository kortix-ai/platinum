'use client';

// A static Element 78 canvas: draws once per size (and after fonts load).
// The plates are still lifes, so there is no animation loop.

import { useEffect, useRef } from 'react';

type Props = { draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void; deps: unknown[]; style?: React.CSSProperties };

export default function Canvas78({ draw, deps, style }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const key = JSON.stringify(deps);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    let last = '';
    const paint = () => {
      const r = c.getBoundingClientRect();
      const w = Math.max(1, Math.round(r.width)), h = Math.max(1, Math.round(r.height));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const sig = `${w}x${h}@${dpr}`;
      if (sig === last) return;
      last = sig;
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw(ctx, w, h);
    };
    const ro = new ResizeObserver(paint);
    ro.observe(c);
    paint();
    document.fonts?.ready.then(() => { last = ''; paint(); });
    return () => ro.disconnect();
    // `draw` is recreated each render; `key` captures what it depends on
     
  }, [key]);
  return <canvas ref={ref} aria-hidden style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block', ...style }} />;
}
