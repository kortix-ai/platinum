'use client';

// Scale-readout HUD overlaid on the journey canvas. Subscribes to the master
// scroll progress and shows the current physical scale (piecewise log-interp
// between each scene's anchor) ticking from ~1 m down to the Planck length,
// plus a thin vertical progress rail. Pure overlay — no WebGL.

import { useEffect, useState } from 'react';
import { subscribeProgress } from './journey-store';
import { scaleAt } from './journey/bands';   // the band anchors and the readout, shared with /design-system

export default function ScaleHud() {
  const [p, setP] = useState(0);
  // quantize before setState: identical values bail out of rendering, so the
  // HUD re-renders ~250×/band instead of on every Lenis frame. 1/1500 is far
  // below the readout's 0.1-mantissa display precision.
  useEffect(() => subscribeProgress((v) => setP(Math.round(v * 1500) / 1500)), []);

  const { mant, exp } = scaleAt(p);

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
