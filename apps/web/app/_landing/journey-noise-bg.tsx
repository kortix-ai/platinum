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
import { fieldOpacity } from './journey/bands';
import { prefersReducedMotion } from './motion';
import WebGLOnly from './webgl-only';

const GrainGradient = dynamic(
  () => import('@paper-design/shaders-react').then((m) => m.GrainGradient),
  { ssr: false },
);

/** `follow` (the landing) fades the field with the journey's progress; the product pages keep it at full. */
export default function JourneyNoiseBg({ follow = true }: { follow?: boolean } = {}) {
  const ref = useRef<HTMLDivElement | null>(null);
  // null until the first effect, like WebGLOnly: the server and the first paint render no backdrop either way.
  const [moving, setMoving] = useState<boolean | null>(null);
  useEffect(() => setMoving(!prefersReducedMotion()), []);

  useEffect(() => {
    if (!follow) return;
    return subscribeProgress((p) => {
      // hide the backdrop while in the atom band; at full fade also drop it
      // from compositing entirely so the shader canvas stops costing GPU
      const op = fieldOpacity(p);
      if (ref.current) {
        ref.current.style.opacity = String(op);
        ref.current.style.visibility = op < 0.02 ? 'hidden' : 'visible';
      }
    });
  }, [follow]);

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
