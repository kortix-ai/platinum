'use client';

// /brand — 3D models: the brand's objects as live, orbitable CAD wireframes
// (drag to turn), each downloadable as a GLB or a 2400 × 1350 PNG. Kept apart
// from Imagery: models are objects you place and light; imagery is flat
// texture for covers and backgrounds.

import { useEffect, useRef } from 'react';
import { MODELS } from '../_kit/models/models';
import { HARDWARE_MODELS } from '../_kit/models/hardware';
import { mountViewer } from '../_kit/models/viewer';

type Handle = ReturnType<typeof mountViewer>;

function Card({ m }: { m: (typeof MODELS)[number] | (typeof HARDWARE_MODELS)[number] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const handle = useRef<Handle | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    const h = mountViewer(ref.current, m.model);
    handle.current = h;
    return () => { h.dispose(); handle.current = null; };
  }, [m]);
  return (
    <figure style={{ margin: 0 }}>
      <div style={{ position: 'relative', height: 300, background: 'var(--ink)' }}>
        <canvas ref={ref} style={{ display: 'block', width: '100%', height: '100%', cursor: 'grab', touchAction: 'pan-y' }} aria-label={`${m.name}, a 3D model you can drag to turn`} />
        <span className="hud" style={{ position: 'absolute', top: 12, left: 14, color: 'var(--mute)', pointerEvents: 'none' }}>Drag to turn</span>
      </div>
      <figcaption style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '12px 14px', borderTop: '1px solid var(--hair)' }}>
        <span style={{ minWidth: 0 }}>
          <span style={{ fontSize: 13, display: 'block' }}>{m.name}</span>
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>{m.line}</span>
        </span>
        <span style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
          <button type="button" className="tag" style={{ cursor: 'pointer', border: 0 }} onClick={() => handle.current?.glb(`platinum-${m.id}.glb`)}>GLB ↓</button>
          <button type="button" className="tag" style={{ cursor: 'pointer', border: 0 }} onClick={() => handle.current?.png(`platinum-${m.id}.png`)}>PNG ↓</button>
        </span>
      </figcaption>
    </figure>
  );
}

export default function Models({ n = '04' }: { n?: string }) {
  return (
    <section>
      <div id="models" style={{ scrollMarginTop: 72, display: 'flex', alignItems: 'baseline', gap: 16, padding: '72px 0 18px', borderBottom: '1px solid var(--hair)', marginBottom: 20 }}>
        <span className="mono" style={{ fontSize: 11, color: 'var(--mute)' }}>{n}</span>
        <h2 className="h-mono" style={{ fontSize: 26, margin: 0 }}>3D models</h2>
        <span className="hud bb-note" style={{ marginLeft: 'auto', color: 'var(--mute)' }}>Live · GLB + PNG 2400 × 1350</span>
      </div>
      <p style={{ fontSize: 13, color: 'var(--dim)', margin: '0 0 16px', maxWidth: 640, lineHeight: 1.6 }}>
        The objects of the brand, drawn as CAD wireframes: platinum edges over dark fills, one violet light each.
        Use them for launches, talks and motion; place and light them as you like.
      </p>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))' }}>
        {MODELS.map((m) => <Card key={m.id} m={m} />)}
      </div>
      <div className="hud" style={{ margin: '28px 0 12px', color: 'var(--mute)' }}>Hardware · the compute under every sandbox</div>
      <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))' }}>
        {HARDWARE_MODELS.map((m) => <Card key={m.id} m={m} />)}
      </div>
    </section>
  );
}
