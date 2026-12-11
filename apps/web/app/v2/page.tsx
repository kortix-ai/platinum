// /v2 — the light, panel-and-hairline homepage for the self-hostable infrastructure cloud. "/" keeps the dark
// split landing until this one replaces it. The body lives in ./content.tsx, shared with /v2-og-scroller.

import './v2.css';
import type { Metadata } from 'next';
import { V2Footer, V2Header } from './chrome';
import { V2Main } from './content';

export const metadata: Metadata = {
  title: 'The AI agent cloud',
  alternates: { canonical: '/' },
  robots: { index: false, follow: true },
};

export default function V2() {
  return (
    <div className="v2">
      <div className="v2-announce">
        <span className="v2-hide-sm">Platinum is self-hostable.</span>
        <a href="/docs/self-hosting">Read the self-hosting guide</a>
      </div>
      <V2Header />
      <V2Main />
      <V2Footer />
    </div>
  );
}
