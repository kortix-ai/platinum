// The violet field of platinum.dev's landing pane (app/_landing/journey-noise-bg.tsx: same GrainGradient, same
// palette and settings), frozen on one frame at an exact pixel size. build-brand-wallpapers.mjs bundles this,
// opens it in headless Chromium at ?w=&h=&frame= and screenshots the canvas; nothing in the app imports it.
import { createRoot } from 'react-dom/client';
import { GrainGradient } from '@paper-design/shaders-react';

const q = new URLSearchParams(location.search);
const w = Number(q.get('w')), h = Number(q.get('h')), frame = Number(q.get('frame') ?? 0);

createRoot(document.getElementById('root')!).render(
  <div style={{ position: 'fixed', left: 0, top: 0, width: w, height: h, background: '#0a0a0c' }}>
    <GrainGradient
      style={{ position: 'absolute', inset: 0 }}
      colors={['#6e5ac4', '#352766', '#15102a']}
      colorBack="#0a0a0c"
      softness={1}
      intensity={0.6}
      noise={0.55}
      speed={0}
      frame={frame}
      shape="corners"
      minPixelRatio={1}
      maxPixelCount={w * h}
    />
  </div>,
);
