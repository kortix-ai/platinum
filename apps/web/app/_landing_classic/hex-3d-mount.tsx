'use client';

// Tiny client wrapper that does the dynamic({ ssr: false }) load. Lives in
// its own file because Next 16 forbids `ssr: false` inside Server Components,
// and we want the parent landing page to stay a Server Component so the
// static content streams without client JS.

import dynamic from 'next/dynamic';

const Hex3D = dynamic(() => import('./hex-3d'), {
  ssr: false,
  loading: () => <div style={{ flex: '1 1 auto', minHeight: 0 }} />,
});

export default function Hex3DMount() {
  return <Hex3D />;
}
