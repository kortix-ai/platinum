// /v2-og-scroller — the /v2 content beside the upstream landing's journey. The left pane is "/"'s WebGL journey
// (noise field, scene, scale readout), narrowed to a strip, and carries the section index so it does a job; the
// right pane scrolls the /v2 content and drives the journey. The header runs full width over both. Same content as /v2 (./v2/content.tsx), not indexed.

import '../_landing_classic/landing.css';
import '../v2/v2.css';
import './og.css';
import type { Metadata } from 'next';
import JourneyMount from '../_landing_classic/journey-mount';
import JourneyNoiseBg from '../_landing_classic/journey-noise-bg';
import ScaleHud from '../_landing_classic/scale-hud';
import WheelForwarder from '../_landing_classic/wheel-forwarder';
import { V2Footer, V2Header } from '../v2/chrome';
import { SECTIONS, V2Main } from '../v2/content';
import { SectionIndex } from '../v2/parts';
import OgPane from './pane';

export const metadata: Metadata = {
  title: 'The AI agent cloud',
  alternates: { canonical: '/' },
  robots: { index: false, follow: true },
};

export default function V2OgScroller() {
  return (
    <div className="v2 v2-og">
      <V2Header />
      <div className="v2-og-row">
      <aside className="landing-root v2-og-left">
        <div className="pt-left v2-og-scene">
          <JourneyNoiseBg />
          <JourneyMount />
          <div className="pt-vignette" style={{ position: 'absolute', inset: 0, zIndex: 2, pointerEvents: 'none' }} />
          <ScaleHud />
        </div>
        <div className="v2-og-index">
          <SectionIndex items={SECTIONS} />
        </div>
        <WheelForwarder />
      </aside>
      <OgPane>
        <V2Main scroller />
        <V2Footer />
      </OgPane>
      </div>
    </div>
  );
}
