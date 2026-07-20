'use client';

// Scale-readout HUD overlaid on the journey canvas. Subscribes to the master
// scroll progress and shows the current physical scale (piecewise log-interp
// between each scene's anchor) ticking from ~1 m down to the Planck length,
// plus a thin vertical progress rail. Pure overlay — no WebGL.

import { useEffect, useState } from 'react';
import { subscribeProgress } from './journey-store';

// log10(metres) anchor at each scene band edge (7 points → 6 bands)
const ANCHORS = [0, -1, -9, -10.1, -18, -34.79, -34.79];

function format(metres: number): { mant: string; exp: number } {
  const e = Math.floor(Math.log10(metres));
  const mant = metres / Math.pow(10, e);
  return { mant: mant.toFixed(1), exp: e };
}

export default function ScaleHud() {
  const [p, setP] = useState(0);
  // quantize before setState: identical values bail out of rendering, so the
  // HUD re-renders ~250×/band instead of on every Lenis frame. 1/1500 is far
  // below the readout's 0.1-mantissa display precision.
  useEffect(() => subscribeProgress((v) => setP(Math.round(v * 1500) / 1500)), []);

  const seg = Math.min(p, 0.999999) * 6;
  const i = Math.min(5, Math.floor(seg));
  const f = seg - i;
  const logm = ANCHORS[i] + (ANCHORS[i + 1] - ANCHORS[i]) * f;
  const metres = Math.pow(10, logm);
  const { mant, exp } = format(metres);

  return (
    <div className="pt-hud" aria-hidden>
      <div className="pt-hud-readout">
        <div className="pt-label" style={{ marginBottom: 4 }}>Scale</div>
        <div className="pt-hud-value">
          {exp === 0 ? '1.0' : <>{mant} × 10<sup className="pt-hud-exp">{String(exp).replace('-', '−')}</sup></>} <span className="pt-hud-unit">m</span>
        </div>
      </div>
    </div>
  );
}
