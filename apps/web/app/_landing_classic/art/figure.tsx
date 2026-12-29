// One piece on its own, for a row or a card: a still of the 3D blocks (scripts/build-landing-art.mjs), so that a page
// that has not reached a moving picture yet downloads no 3D code. Hover only lifts it, in CSS.

import './art.css';

export type FigureId = 'sandboxes' | 'volumes' | 'browsers' | 'runners' | 'ai-gateway' | 'machines' | 'isolated' | 'surfaces';

export default function Figure({ id }: { id: FigureId }) {
  // eslint-disable-next-line @next/next/no-img-element -- already the size it is shown at
  return <span className="art-figure" aria-hidden><img src={`/landing/art/figure-${id}.webp`} alt="" loading="lazy" decoding="async" className="art-canvas" /></span>;
}
