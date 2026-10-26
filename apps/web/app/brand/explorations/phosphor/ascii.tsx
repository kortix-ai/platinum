'use client';

// The phosphor renderers. Every Platinum plate (the compute unit, the
// launch, the swarm…) is drawn offscreen by the shared generator, sampled
// per character cell and re-set as glyphs in a single phosphor. The brightest
// cells burn white-hot; nothing else gets a second colour. Animates at
// ~12 fps only while on screen, and never under prefers-reduced-motion.

import { useEffect, useRef } from 'react';
import { GENERATORS, type GenId } from '../../_kit/gen';

export const RAMP_ASCII = ' .:-=+*#%@';
export const RAMP_BLOCK = ' ░▒▓█';
export const RAMP_DOTS = ' ·•●';

const MARKER = '#ff00ff';
// Space plates paint their grain field in the accent; hand them a dull grey
// so the field reads as faint dust, not a wall of glyphs.
const DUST = '#262626';
const SPACE: GenId[] = ['satellite', 'rocket', 'swarm', 'grain'];

type LoopFn = (t: number, w: number, h: number, ctx: CanvasRenderingContext2D) => void;

/** Shared canvas loop: DPR sizing, visibility gating, reduced motion, fps cap. */
export function useCanvasLoop(draw: LoopFn, deps: unknown[], fps = 12, still = 4) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let w = 1, h = 1, raf = 0, visible = false, last = 0, dirty = true;
    const t0 = performance.now();
    const resize = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = Math.max(1, Math.round(r.width)); h = Math.max(1, Math.round(r.height));
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      dirty = true;
    };
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (!visible) return;
      if (reduce && !dirty) return;
      if (!dirty && (fps === 0 || now - last < 1000 / fps)) return;
      last = now; dirty = false;
      draw(reduce ? still : still + (now - t0) / 1000, w, h, ctx);
    };
    // offscreen canvases still get one still frame, so long pages and
    // full-page captures never show an empty plate
    const ric = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 300));
    const idle = ric(() => { if (dirty) { dirty = false; draw(still, w, h, ctx); } }, { timeout: 1500 });
    const ro = new ResizeObserver(resize); ro.observe(canvas);
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; dirty = true; }, { rootMargin: '100px' });
    io.observe(canvas);
    resize();
    document.fonts?.ready.then(() => { dirty = true; });
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); (window.cancelIdleCallback ?? clearTimeout)(idle as number); };
     
  }, deps);
  return ref;
}

function family(el: Element) {
  const v = getComputedStyle(el).getPropertyValue('--font-plex').trim();
  return `${v ? v + ', ' : ''}ui-monospace, Menlo, monospace`;
}

let src: HTMLCanvasElement | null = null;

export type AsciiOpts = { gen: GenId; seed: number; color: string; cell: number; ramp?: string; gain?: number };

/** Draw one plate as phosphor glyphs into ctx (CSS-pixel space). */
export function drawAscii(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, o: AsciiOpts, font: string) {
  const ramp = o.ramp ?? RAMP_ASCII;
  const cw = o.cell * 0.6, ch = o.cell;
  const cols = Math.max(1, Math.floor(w / cw)), rows = Math.max(1, Math.floor(h / ch));
  const sx = 4, sy = 6;
  if (!src) src = document.createElement('canvas');
  const sw = cols * sx, sh = rows * sy;
  if (src.width !== sw || src.height !== sh) { src.width = sw; src.height = sh; }
  const s = src.getContext('2d', { willReadFrequently: true })!;
  s.setTransform(1, 0, 0, 1, 0, 0);
  const space = SPACE.includes(o.gen);
  GENERATORS[o.gen].draw({ ctx: s, w: sw, h: sh, seed: o.seed, t, accent: space ? DUST : MARKER });
  const d = s.getImageData(0, 0, sw, sh).data;
  ctx.fillStyle = '#050706';
  ctx.fillRect(0, 0, w, h);
  ctx.font = `400 ${ch * 0.92}px ${font}`;
  ctx.textBaseline = 'top';
  const ox = (w - cols * cw) / 2, oy = (h - rows * ch) / 2;
  const gain = o.gain ?? 1.15;
  // two passes: phosphor glyphs, then the white-hot ones on top
  const hot: [number, number, string][] = [];
  ctx.fillStyle = o.color;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    // line art is thin: weigh the brightest sample in the cell, not just the mean
    let sum = 0, max = 0, mag = 0;
    for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) {
      const i = ((r * sy + y) * sw + c * sx + x) * 4;
      const R = d[i], G = d[i + 1], B = d[i + 2];
      const l = (R * 0.3 + G * 0.55 + B * 0.15) / 255;
      sum += l; if (l > max) max = l;
      if (R > 150 && B > 150 && G < 90) mag++;
    }
    const mean = sum / (sx * sy);
    const lum = Math.min(1, (max * 0.55 + mean * 0.45 - 0.07) * gain * 1.3);
    if (lum <= 0.06 && !mag) continue;
    const k = Math.min(ramp.length - 1, Math.max(1, Math.round(lum * (ramp.length - 1))));
    const chr = ramp[mag ? ramp.length - 1 : k];
    if (mag || lum > 0.86) { hot.push([ox + c * cw, oy + r * ch, chr]); continue; }
    ctx.globalAlpha = 0.28 + lum * 0.72;
    ctx.fillText(chr, ox + c * cw, oy + r * ch);
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#f2fff7';
  for (const [x, y, chr] of hot) ctx.fillText(chr, x, y);
}

/** A plate re-set in phosphor glyphs, behind CRT glass. */
export function AsciiPlate({ gen, seed = 78, color = '#4dff88', cell = 12, ramp, gain, animate = true, className, style, children }: Partial<AsciiOpts> & { gen: GenId; animate?: boolean; className?: string; style?: React.CSSProperties; children?: React.ReactNode }) {
  const font = useRef('');
  const ref = useCanvasLoop((t, w, h, ctx) => {
    if (!font.current && ref.current) font.current = family(ref.current);
    drawAscii(ctx, w, h, animate && GENERATORS[gen].animated ? t : 4, { gen, seed, color, cell, ramp, gain }, font.current || 'monospace');
  }, [gen, seed, color, cell, ramp, gain, animate], animate && GENERATORS[gen].animated ? 12 : 0);
  return (
    <div className={`crt ${className ?? ''}`} style={{ ['--c' as string]: color, ...style }}>
      <canvas ref={ref} className="bloom" aria-hidden />
      {children}
    </div>
  );
}

/** Oscilloscope trace with phosphor persistence on a graticule. */
export function Scope({ color = '#4dff88', mode = 'wave', style, className }: { color?: string; mode?: 'wave' | 'lissajous'; style?: React.CSSProperties; className?: string }) {
  const ref = useCanvasLoop((t, w, h, ctx) => {
    ctx.fillStyle = 'rgba(5,7,6,0.22)';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(80,120,100,0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < 10; i++) { const x = Math.round((w * i) / 10) + 0.5; ctx.moveTo(x, 0); ctx.lineTo(x, h); }
    for (let i = 1; i < 8; i++) { const y = Math.round((h * i) / 8) + 0.5; ctx.moveTo(0, y); ctx.lineTo(w, y); }
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.shadowColor = color;
    ctx.shadowBlur = 10;
    ctx.beginPath();
    if (mode === 'lissajous') {
      for (let i = 0; i <= 600; i++) {
        const u = (i / 600) * Math.PI * 2;
        const x = w / 2 + Math.sin(3 * u + t * 0.7) * w * 0.36, y = h / 2 + Math.sin(2 * u) * h * 0.36;
        if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      }
    } else {
      // a boot: flat line, a 400 ms spike train, then a steady running hum
      for (let x = 0; x <= w; x += 2) {
        const u = x / w, ph = (u * 3 + t * 0.25) % 1;
        const spike = ph > 0.18 && ph < 0.24 ? Math.sin((ph - 0.18) / 0.06 * Math.PI) * 0.8 : 0;
        const hum = ph > 0.24 ? Math.sin(u * 90 + t * 6) * 0.06 * Math.min(1, (ph - 0.24) * 8) : 0;
        const y = h * 0.62 - (spike + hum) * h * 0.42;
        if (x) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      }
    }
    ctx.stroke();
    ctx.shadowBlur = 0;
  }, [color, mode], 30, 2);
  return (
    <div className={`crt ${className ?? ''}`} style={style}>
      <canvas ref={ref} aria-hidden />
    </div>
  );
}
