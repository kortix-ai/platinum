'use client';

// The journey's last frame: the Planck square becomes the platinum element tile (Paper poster "07 Hallmark":
// 78, Pt, Platinum, 195.08 on brushed metal). A DOM overlay, not WebGL: it sits exactly on the foam's final
// square (scene6-planck.ts: centred in the pane, side = 2·HS = a quarter of the pane height) and fades in over
// it once the square has formed. The sheen across the metal follows the scroll. Opacity and a 4 px rise only.

import { useEffect, useRef } from 'react';
import { subscribeProgress } from './journey-store';

// The pixel border: 24 cells per side, laid against the plate's edge, corners open. These cells stay empty, so the
// ring reads as built from pixels; fixed, so every load draws the same frame.
const CELLS = 24;
const GAPS: Record<'top' | 'right' | 'bottom' | 'left', number[]> = {
  top: [4, 9], right: [11, 18], bottom: [7, 17], left: [12],
};
const STEP = 100 / CELLS;

function PixelFrame() {
  const cells: { k: string; left: number; top: number }[] = [];
  for (let i = 0; i < CELLS; i++) {
    if (!GAPS.top.includes(i)) cells.push({ k: `t${i}`, left: i * STEP, top: -STEP });
    if (!GAPS.bottom.includes(i)) cells.push({ k: `b${i}`, left: i * STEP, top: 100 });
    if (!GAPS.left.includes(i)) cells.push({ k: `l${i}`, left: -STEP, top: i * STEP });
    if (!GAPS.right.includes(i)) cells.push({ k: `r${i}`, left: 100, top: i * STEP });
  }
  return <>{cells.map((c) => <span key={c.k} className="pt-element-px" style={{ left: `${c.left}%`, top: `${c.top}%` }} />)}</>;
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export default function PlanckTile() {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => subscribeProgress((p) => {
    const el = ref.current;
    if (!el) return;
    const f = Math.min(1, Math.max(0, p * 6 - 5));      // progress through the Planck band
    const op = p < 5 / 6 ? 0 : smoothstep(0.6, 0.74, f);
    el.style.opacity = String(op);
    el.style.visibility = op < 0.001 ? 'hidden' : 'visible';
    el.style.transform = `translate(-50%, calc(-50% + ${((1 - op) * 4).toFixed(2)}px))`;
    el.style.setProperty('--sheen', `${(f * 100).toFixed(1)}%`);
  }), []);

  return (
    <div ref={ref} className="pt-element" aria-hidden style={{ opacity: 0, visibility: 'hidden' }}>
      <PixelFrame />
      <div className="pt-element-in">
        <span className="pt-element-n">78</span>
        <span className="pt-element-sym">Pt</span>
        <span className="pt-element-name">Platinum</span>
        <span className="pt-element-w">195.08</span>
      </div>
    </div>
  );
}
