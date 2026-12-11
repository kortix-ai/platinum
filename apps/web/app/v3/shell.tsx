// The /v3 frame, shared by /v3 and /v3/pricing: the home page's split 1:1 (the WebGL journey with its scene lines and
// scale readout on the left, driven by the right pane's scroll), and the /v3 bar over the right pane.

import '../_landing_classic/landing.css';
import './v3.css';
import type { ReactNode } from 'react';
import LandingCtaProbe from '../_landing_classic/cta-probe';
import JourneyMount from '../_landing_classic/journey-mount';
import JourneyNoiseBg from '../_landing_classic/journey-noise-bg';
import JourneyQuote from '../_landing_classic/journey-quote';
import ScaleHud from '../_landing_classic/scale-hud';
import RightPane from '../_landing_classic/right-pane';
import WheelForwarder from '../_landing_classic/wheel-forwarder';
import ThemeToggle from '../_landing_classic/theme-toggle';
import BrandMenu from '../_landing_classic/brand-menu';
import { jetbrainsStack, jetbrainsVariables } from '../_landing_classic/fonts/jetbrains-mono';
import { formatStars, kortixStars } from '@/lib/github-stars';
import V3Nav from './nav';

export default async function V3Shell({ current, children }: { current: 'readme' | 'pricing'; children: ReactNode }) {
  const stars = await kortixStars();
  return (
    <div
      // the home page's classic face: JetBrains Mono, scoped to this page (app/page.tsx does the same)
      className={`landing-root pt-v3 ${jetbrainsVariables}`}
      style={{
        display: 'flex', height: '100vh', overflow: 'hidden',
        ['--font-jetbrains' as string]: jetbrainsStack,
        ['--font-mono' as string]: "var(--font-jetbrains), 'IBM Plex Mono', ui-monospace, Menlo, monospace",
      }}
    >
      <aside
        className="pt-left pt-frame-r"
        style={{ position: 'relative', height: '100vh', display: 'flex', flexDirection: 'column', flexShrink: 0, overflow: 'hidden' }}
      >
        <JourneyNoiseBg />
        <JourneyMount />
        <div className="pt-vignette" style={{ position: 'absolute', inset: 0, zIndex: 2, pointerEvents: 'none' }} />
        <ScaleHud />
        <header className="flex items-center px-8" style={{ height: 60, flexShrink: 0, position: 'relative', zIndex: 3 }}>
          <BrandMenu style={{ color: 'var(--pt-100)' }} />
        </header>
        <div style={{ flex: '1 1 auto', minHeight: 0 }} />
        <div
          className="pt-pane-bar px-6 pb-8 sm:px-12 sm:pb-12 flex items-end justify-between"
          style={{ flexShrink: 0, position: 'relative', zIndex: 3, columnGap: '1.5rem' }}
        >
          <div>
            <a id="hero-cta-primary" href="/dashboard#login" className="pt-cta-quiet" style={{ whiteSpace: 'nowrap' }}>
              Get Started <span style={{ marginLeft: 5 }}>→</span>
            </a>
          </div>
          <div className="flex items-center gap-4" style={{ minWidth: 0 }}>
            <JourneyQuote />
            <ThemeToggle />
          </div>
        </div>
        <LandingCtaProbe />
        <WheelForwarder />
      </aside>

      <RightPane nav={<V3Nav stars={formatStars(stars)} current={current} />}>{children}</RightPane>
    </div>
  );
}

/** The /v3 frame without the journey: the bar across the top with the wordmark, the page in one centred column, and
 *  the window owns the scroll. For pages that are a reference, not a story (/v3/pricing). */
export async function V3Standalone({ current, children }: { current: 'readme' | 'pricing'; children: ReactNode }) {
  const stars = await kortixStars();
  return (
    <div
      className={`landing-root pt-v3 is-solo ${jetbrainsVariables}`}
      style={{
        minHeight: '100vh',
        ['--font-jetbrains' as string]: jetbrainsStack,
        ['--font-mono' as string]: "var(--font-jetbrains), 'IBM Plex Mono', ui-monospace, Menlo, monospace",
      }}
    >
      <div className="v3-solo-top pt-frame-b">
        <div className="v3-solo-mark pt-frame-r"><BrandMenu href="/v3" style={{ color: 'var(--pt-100)' }} /></div>
        <V3Nav stars={formatStars(stars)} current={current} />
      </div>
      <main className="v3-solo-main">{children}</main>
      <footer className="v3-solo-foot pt-frame-t">
        <span className="pt-label">Platinum · built by the Kortix team</span>
        <ThemeToggle />
      </footer>
      <LandingCtaProbe />
    </div>
  );
}
