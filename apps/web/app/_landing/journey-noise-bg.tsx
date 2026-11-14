'use client';

// Frosted-glass noise backdrop (@paper-design GrainGradient), our violet
// palette. Fades OUT over scene 4's band so the atom scene is just the
// gradient-shader atoms with no backdrop behind. Driven from the progress
// store (no re-render). Without WebGL it shows the same field as a still
// (GROUNDS.field, rendered from this palette by scripts/build-brand-wallpapers.mjs), and so does
// prefers-reduced-motion: the grain drifts for as long as the page is open (motion.ts).

import dynamic from 'next/dynamic';
import { useEffect, useRef, useState } from 'react';
import { GROUNDS } from '@/lib/brand-kit';
import { subscribeProgress } from './journey-store';
import { prefersReducedMotion } from './motion';
import WebGLOnly from './webgl-only';

const GrainGradient = dynamic(
  () => import('@paper-design/shaders-react').then((m) => m.GrainGradient),
  { ssr: false },
);

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export default function JourneyNoiseBg() {
  const ref = useRef<HTMLDivElement | null>(null);
  // null until the first effect, like WebGLOnly: the server and the first paint render no backdrop either way.
  const [moving, setMoving] = useState<boolean | null>(null);
  useEffect(() => setMoving(!prefersReducedMotion()), []);

  useEffect(() => {
    return subscribeProgress((p) => {
      // hide the backdrop while in the atom band; at full fade also drop it
      // from compositing entirely so the shader canvas stops costing GPU
      const atom = smoothstep(0.45, 0.52, p) * (1 - smoothstep(0.64, 0.71, p));
      if (ref.current) {
        ref.current.style.opacity = String(1 - atom);
        ref.current.style.visibility = atom > 0.98 ? 'hidden' : 'visible';
      }
    });
  }, []);

  const still = <div className="pt-field-still" style={{ position: 'absolute', inset: 0, background: `#0a0a0c url(${GROUNDS.field}) center / cover no-repeat` }} />;

  return (
    <div ref={ref} style={{ position: 'absolute', inset: 0, zIndex: 0 }}>
      {moving === false && still}
      {moving && (
        <WebGLOnly fallback={still}>
          <GrainGradient
            style={{ position: 'absolute', inset: 0 }}
            colors={['#6e5ac4', '#352766', '#15102a']}
            colorBack="#0a0a0c"
            softness={1}
            intensity={0.6}
            noise={0.55}
            speed={0.5}
            shape="corners"
            minPixelRatio={1}
            maxPixelCount={1920 * 1080}
          />
        </WebGLOnly>
      )}
    </div>
  );
}
