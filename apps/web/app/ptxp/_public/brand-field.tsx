'use client';

// The hero band: field.ts (the CLI's brand field, frame for frame) on a
// canvas. The box's height is fixed in CSS, so nothing shifts; the grid is
// derived from it: the cell width is chosen so the scaled mark spans a set
// share of the band, a cell is two square pixels tall, and the half-block
// mark (and a landing particle's spark) is drawn as crisp rects rather than
// glyphs that seam between rows. Inks are brand.rs's, dark or light with the
// page theme.
//
// It plays from frame 0 (the cloud condenses into the mark) at the CLI's
// 120 ms tick, only while on screen and the tab is visible. Reduced motion
// draws the still field once.

import { useEffect, useRef } from 'react';
import { CONDENSE, INKS, Layer, TICK_MS, field, inkOf, pixels, scaleMark, type Band, type Inks } from './field';

interface Grid { cw: number; chh: number; W: number; band: Band; font: string }

function grid(width: number, height: number, gutter: number, family: string, ctx: CanvasRenderingContext2D): Grid {
  const s = width >= 900 ? 3 : 2;
  const frac = width >= 900 ? 0.5 : 0.7;
  const cw = (width * frac) / (36 * s);
  const chh = cw * 2;
  const W = Math.ceil(width / cw);
  const H = Math.max(6 * s, Math.ceil(height / chh));
  const mark = scaleMark(s);
  const indent = Math.max(3, Math.round(gutter / cw));
  // centred, but always a row of air above the horizon
  const top = Math.min(Math.floor((H - mark.length) / 2), H - 2 - mark.length);
  ctx.font = `100px ${family}`;
  const adv = ctx.measureText('M').width / 100 || 0.6;
  return { cw, chh, W, band: { h: H, indent, top, mark }, font: `${(cw / adv).toFixed(2)}px ${family}` };
}

const light = () => document.documentElement.getAttribute('data-pt-theme') === 'light';

export default function BrandField() {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const box = boxRef.current;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!box || !canvas || !ctx) return;

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const family = getComputedStyle(canvas).fontFamily || 'monospace';
    let inks: Inks = light() ? INKS.light : INKS.dark;
    let g: Grid | null = null;
    let dpr = 1;
    let cssW = 0;
    let cssH = 0;
    let frame = reduced ? CONDENSE : 0;
    let pointer: { x: number; y: number } | null = null;

    const size = () => {
      const r = box.getBoundingClientRect();
      cssW = Math.max(1, Math.round(r.width));
      cssH = Math.max(1, Math.round(r.height));
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      const gutter = parseFloat(getComputedStyle(box).getPropertyValue('--ptxp-gutter')) || 24;
      g = grid(cssW, cssH, gutter, family, ctx);
    };

    const draw = () => {
      if (!g) return;
      const { cw, chh, W, band, font } = g;
      const fr = field(frame, W, band, reduced);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);
      ctx.font = font;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const snap = (v: number) => Math.round(v * dpr) / dpr;
      const near = (x: number, y: number) => {
        if (!pointer) return false;
        const dx = (x + 0.5) * cw - pointer.x;
        const dy = ((y + 0.5) * chh - pointer.y) * 1.5;
        return dx * dx + dy * dy < 110 * 110;
      };
      let last = '';
      for (let y = 0; y < band.h; y++) {
        for (let x = 0; x < W; x++) {
          const k = y * W + x;
          const l = fr.layer[k];
          if (l === Layer.Empty) continue;
          let ink = inkOf(fr, x, y, frame, band, inks, !reduced);
          if (!ink) continue;
          // the pointer stirs the cloud: its grains brighten where it passes
          if ((l === Layer.Cloud || l === Layer.Dust) && near(x, y)) ink = inks.cloudHi;
          if (ink !== last) { ctx.fillStyle = ink; last = ink; }
          const c = fr.ch[k];
          if (l === Layer.Mark || l === Layer.Spark) {
            const [a, b] = pixels(c);
            const px = snap(x * cw);
            const pw = snap((x + 1) * cw) - px;
            const py = y * chh;
            if (a) { const y0 = snap(py); ctx.fillRect(px, y0, pw, snap(py + chh / 2) - y0); }
            if (b) { const y0 = snap(py + chh / 2); ctx.fillRect(px, y0, pw, snap(py + chh) - y0); }
          } else {
            ctx.fillText(c, (x + 0.5) * cw, (y + 0.5) * chh);
          }
        }
      }
    };

    size();
    draw();
    box.dataset.ready = 'true';

    let raf = 0;
    let lastTick = 0;
    let visible = true;
    let dirty = false;
    const loop = (now: number) => {
      raf = 0;
      if (!visible || document.hidden) return;
      if (!lastTick) lastTick = now;
      if (now - lastTick >= TICK_MS) {
        frame += Math.min(3, Math.floor((now - lastTick) / TICK_MS));
        lastTick = now;
        dirty = true;
      }
      if (dirty) { draw(); dirty = false; }
      raf = requestAnimationFrame(loop);
    };
    const play = () => { if (!reduced && !raf) { lastTick = 0; raf = requestAnimationFrame(loop); } };

    const ro = new ResizeObserver(() => { size(); draw(); });
    ro.observe(box);
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) play(); });
    io.observe(box);
    const onVis = () => { if (!document.hidden) play(); };
    document.addEventListener('visibilitychange', onVis);
    const mo = new MutationObserver(() => { inks = light() ? INKS.light : INKS.dark; draw(); });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-pt-theme'] });
    const onMove = (e: PointerEvent) => {
      const r = box.getBoundingClientRect();
      pointer = { x: e.clientX - r.left, y: e.clientY - r.top };
      dirty = true;
    };
    const onLeave = () => { pointer = null; dirty = true; };
    const fine = window.matchMedia('(pointer: fine)').matches;
    if (fine && !reduced) {
      box.addEventListener('pointermove', onMove);
      box.addEventListener('pointerleave', onLeave);
    }
    // the webfont can land after the first draw: re-measure once it does
    document.fonts?.ready.then(() => { size(); draw(); });
    play();

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      mo.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      box.removeEventListener('pointermove', onMove);
      box.removeEventListener('pointerleave', onLeave);
    };
  }, []);

  return (
    <div ref={boxRef} className="ptxp-field" aria-hidden>
      <canvas ref={canvasRef} className="ptxp-field-canvas" />
    </div>
  );
}
