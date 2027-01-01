// One 3D still of platinum.dev, at an exact pixel size: the landing pane rebuilt layer for layer. The violet field
// (journey-noise-bg.tsx's GrainGradient, frozen on frame 0) at the opacity the landing gives it at that point, the
// journey scene through app/_landing/journey/specimen.ts (the landing's SceneManager) on the stopped clock, and
// the pane's vignette. ?scene=launch renders the sign-in launch tower instead (app/dashboard/_launch/scene.ts).
// build-brand-3d.mjs bundles this, opens it headless at ?scene=&s=&w=&h= and screenshots it once
// window.__ready is set; nothing in the app imports it.
import { createRoot } from 'react-dom/client';
import { useEffect, useRef } from 'react';
import { GrainGradient } from '@paper-design/shaders-react';
import { fieldOpacity, sceneProgress, type SceneKey } from '../../app/_landing/journey/bands';

// A seeded Math.random before any scene is built: the quark scene scatters its particles at random, and a
// regenerated still should be the same picture.
let seed = 0x9e3779b9;
Math.random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const q = new URLSearchParams(location.search);
const scene = q.get('scene') ?? 'satellite';
const s = Number(q.get('s') ?? 0);
const w = Number(q.get('w')), h = Number(q.get('h'));
const ready = () => { (window as unknown as { __ready: boolean }).__ready = true; };
const frames = (n: number, then: () => void) => (n <= 0 ? then() : requestAnimationFrame(() => frames(n - 1, then)));

function Journey({ k }: { k: SceneKey }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    let disposed = false;
    import('../../app/_landing/journey/specimen').then(({ mountSpecimen }) => {
      if (disposed || !ref.current) return;
      // reduced: the stopped clock and no parallax, so the still is one settled moment; 90 frames covers the
      // 45 settle frames twice over.
      mountSpecimen(ref.current, k, { width: w, height: h, dpr: 1, s, reduced: true });
      frames(90, ready);
    });
    return () => { disposed = true; };
  }, [k]);
  const op = fieldOpacity(sceneProgress(k, s));
  return (
    <>
      <div style={{ position: 'absolute', inset: 0, opacity: op }}>
        <GrainGradient style={{ position: 'absolute', inset: 0 }} colors={['#6e5ac4', '#352766', '#15102a']} colorBack="#0a0a0c"
          softness={1} intensity={0.6} noise={0.55} speed={0} frame={0} shape="corners" minPixelRatio={1} maxPixelCount={w * h} />
      </div>
      <canvas ref={ref} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', zIndex: 1 }} />
      {/* landing.css .landing-root .pt-vignette */}
      <div style={{ position: 'absolute', inset: 0, zIndex: 2, background: 'radial-gradient(ellipse at 50% 45%, rgba(167, 139, 250, 0.06) 0%, transparent 55%), radial-gradient(ellipse at 50% 50%, rgba(255, 255, 255, 0.04) 0%, transparent 65%)' }} />
    </>
  );
}

function Launch() {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    import('../../app/dashboard/_launch/scene').then(({ mountLaunch }) => {
      if (!ref.current) return;
      const handle = mountLaunch(ref.current, { reducedMotion: false, onFirstFrame: () => frames(Number(q.get('frames') ?? 240), ready) });
      if (!handle) throw new Error('mountLaunch: no WebGL2 / EXT_color_buffer_float');
      handle.resize(w, h, 1);
      handle.setThrottle(s);
      handle.setRunning(true);
    });
  }, []);
  return <canvas ref={ref} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />;
}

createRoot(document.getElementById('root')!).render(
  <div style={{ position: 'fixed', left: 0, top: 0, width: w, height: h, background: '#0a0a0c', overflow: 'hidden' }}>
    {scene === 'launch' ? <Launch /> : <Journey k={scene as SceneKey} />}
  </div>,
);
