'use client';

// The journey's last frame: the Planck square becomes the platinum element tile (Paper poster "07 Hallmark":
// 78, Pt, Platinum, 195.08 on brushed metal). A DOM overlay, not WebGL: it sits exactly on the foam's final
// square (scene6-planck.ts: centred in the pane, side = 2·HS = a quarter of the pane height) and fades in over
// it once the square has formed. The sheen across the metal follows the scroll. Opacity and a 4 px rise only.

import { useEffect, useRef } from 'react';
import { subscribeProgress } from './journey-store';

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
      <div className="pt-element-in">
        <span className="pt-element-n">78</span>
        <span className="pt-element-sym">Pt</span>
        <span className="pt-element-name">Platinum</span>
        <span className="pt-element-w">195.08</span>
      </div>
    </div>
  );
}
