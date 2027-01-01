'use client';

// Loads the landing's two WebGL pieces only on the client, after hydration: three.js stays out of the page's
// first bundle. CubeFieldMount is the hero (the stream past the hidden square); ShaderWavesMount is the bare
// stream across the CTA row.
import dynamic from 'next/dynamic';

const CubeField = dynamic(() => import('./cube-field'), { ssr: false });
const ShaderWaves = dynamic(() => import('./shader-waves'), { ssr: false });

export default function CubeFieldMount() {
  return <CubeField className="pl-hero-canvas" />;
}

export function ShaderWavesMount() {
  return <ShaderWaves className="pl-wave-canvas" />;
}
