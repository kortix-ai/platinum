'use client';

// Client wrapper doing the dynamic({ ssr: false }) load — same pattern as the
// old hex-3d-mount.tsx. Keeps page.tsx a Server Component (Next 16 forbids
// ssr:false inside Server Components) so the static landing streams without
// pulling three.js into the initial bundle. WebGLOnly keeps a browser without
// WebGL from loading it at all (the scene used to throw and take the page down).

import dynamic from 'next/dynamic';
import WebGLOnly from './webgl-only';

const JourneyCanvas = dynamic(() => import('./journey-canvas'), {
  ssr: false,
  loading: () => <div className="pt-journey-stage" style={{ position: 'absolute', inset: 0 }} />,
});

export default function JourneyMount() {
  return <WebGLOnly><JourneyCanvas /></WebGLOnly>;
}
