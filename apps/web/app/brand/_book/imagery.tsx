'use client';

// /brand — Imagery: flat, editorial images for covers, backgrounds and social
// cards, drawn in code (app/brand/_kit/imagery/images.ts). One switch sets the
// light for the whole set; every image downloads as a 2400 × 1350 PNG.

import { useEffect, useRef, useState } from 'react';
import { IMAGES, type Draw } from '../_kit/imagery/images';
import { HARDWARE_IMAGES, HARDWARE_MARKS } from '../_kit/imagery/hardware';

const LIGHTS = [
  { id: 'violet', name: 'Violet', hex: '#8b7bff' },
  { id: 'cobalt', name: 'Cobalt', hex: '#3d6bff' },
  { id: 'phosphor', name: 'Phosphor', hex: '#4dff9a' },
  { id: 'bare', name: 'Bare metal', hex: '#e8e8ec' },
];

/** Draws one image into a canvas the first time it is near the viewport, and again on resize or a new light. */
function Still({ draw, accent, seed }: { draw: Draw; accent: string; seed: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    let shown = false, frame = 0;
    const paint = () => {
      const r = c.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      c.width = Math.max(1, Math.round(r.width * dpr)); c.height = Math.max(1, Math.round(r.height * dpr));
      const ctx = c.getContext('2d');
      if (ctx) draw(ctx, c.width, c.height, accent, seed);
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(paint); };
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting && !shown) { shown = true; schedule(); } }, { rootMargin: '200px' });
    io.observe(c);
    const ro = new ResizeObserver(() => { if (shown) schedule(); });
    ro.observe(c);
    document.fonts?.ready.then(() => { if (shown) schedule(); });
    return () => { io.disconnect(); ro.disconnect(); cancelAnimationFrame(frame); };
  }, [draw, accent, seed]);
  return <canvas ref={ref} style={{ display: 'block', width: '100%', height: '100%' }} aria-hidden />;
}

function exportPng(draw: Draw, accent: string, seed: number, name: string, square = false) {
  const c = document.createElement('canvas');
  c.width = square ? 1600 : 2400; c.height = square ? 1600 : 1350;
  const ctx = c.getContext('2d');
  if (!ctx) return;
  draw(ctx, c.width, c.height, accent, seed);
  c.toBlob((b) => {
    if (!b) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(b); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }, 'image/png');
}

type Item = { id: string; name: string; use: string; draw: Draw };

function Grid({ items, light, seed0, square }: { items: Item[]; light: (typeof LIGHTS)[number]; seed0: number; square?: boolean }) {
  return (
    <div className="cells" style={{ gridTemplateColumns: square ? 'repeat(auto-fill, minmax(min(100%, 220px), 280px))' : 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))' }}>
      {items.map((im, i) => (
        <figure key={im.id} style={{ margin: 0 }}>
          <div style={{ aspectRatio: square ? '1 / 1' : '16 / 9', background: 'var(--ink)' }}>
            <Still draw={im.draw} accent={light.hex} seed={seed0 + i * 13} />
          </div>
          <figcaption style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '12px 14px', borderTop: '1px solid var(--hair)' }}>
            <span style={{ minWidth: 0 }}>
              <span style={{ fontSize: 13, display: 'block' }}>{im.name}</span>
              <span style={{ fontSize: 12, color: 'var(--dim)' }}>{im.use}</span>
            </span>
            <button type="button" className="tag" style={{ cursor: 'pointer', border: 0, flexShrink: 0 }}
              onClick={() => exportPng(im.draw, light.hex, seed0 + i * 13, `platinum-${im.id}-${light.id}.png`, square)}>PNG ↓</button>
          </figcaption>
        </figure>
      ))}
    </div>
  );
}

export default function Imagery({ n = '05' }: { n?: string }) {
  const [light, setLight] = useState(LIGHTS[0]);
  return (
    <section>
      <div id="imagery" style={{ scrollMarginTop: 72, display: 'flex', alignItems: 'baseline', gap: 16, padding: '72px 0 18px', borderBottom: '1px solid var(--hair)', marginBottom: 20 }}>
        <span className="mono" style={{ fontSize: 11, color: 'var(--mute)' }}>{n}</span>
        <h2 className="h-mono" style={{ fontSize: 26, margin: 0 }}>Imagery</h2>
        <span className="hud bb-note" style={{ marginLeft: 'auto', color: 'var(--mute)' }}>Drawn in code · PNG 2400 × 1350</span>
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap', margin: '0 0 16px' }}>
        <p style={{ fontSize: 13, color: 'var(--dim)', margin: 0, maxWidth: 560, lineHeight: 1.6 }}>
          Flat images for covers, backgrounds and social cards. One idea each, density doing the work, one light per image.
        </p>
        <div role="radiogroup" aria-label="Light" style={{ display: 'flex', gap: 4 }}>
          {LIGHTS.map((l) => (
            <button key={l.id} type="button" role="radio" aria-checked={light.id === l.id} onClick={() => setLight(l)}
              className="tag" style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, border: light.id === l.id ? '1px solid var(--paper)' : '1px solid transparent', color: light.id === l.id ? 'var(--paper)' : undefined }}>
              <span style={{ width: 8, height: 8, background: l.hex }} />{l.name}
            </button>
          ))}
        </div>
      </div>
      <Grid items={IMAGES} light={light} seed0={41} />
      <div className="hud" style={{ margin: '28px 0 12px', color: 'var(--mute)' }}>Hardware · the compute under every sandbox</div>
      <Grid items={HARDWARE_IMAGES} light={light} seed0={211} />
      <div className="hud" style={{ margin: '28px 0 12px', color: 'var(--mute)' }}>Symbols · the mark as hardware, never the logo</div>
      <Grid items={HARDWARE_MARKS} light={light} seed0={7} square />
    </section>
  );
}
