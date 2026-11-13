// The landing's left pane: the satellite journey on violet grain, the wordmark, the scale HUD, the quiet CTA and
// the scene quote. One component so every page in the landing language (the homepage, a card's /cm page) renders
// the same art panel.

import LandingCtaProbe from './cta-probe';
import JourneyMount from './journey-mount';
import JourneyNoiseBg from './journey-noise-bg';
import JourneyQuote from './journey-quote';
import ScaleHud from './scale-hud';
import ThemeToggle from './theme-toggle';
import WheelForwarder from './wheel-forwarder';
import PtLogo from '@/components/pt-logo';

export default function LandingAside() {
  return (
      <aside
        className="pt-left pt-frame-r"
        style={{
          position: 'relative',
          width: '42%',
          height: '100vh',
          display: 'flex',
          flexDirection: 'column',
          flexShrink: 0,
          overflow: 'hidden',
        }}
      >
        {/* frosted-glass noise backdrop (ours, GrainGradient-based) */}
        <JourneyNoiseBg />
        {/* full-bleed WebGL journey — composites on top, transparent where empty */}
        <JourneyMount />
        {/* subtle depth vignette over the scene */}
        <div className="pt-vignette" style={{ position: 'absolute', inset: 0, zIndex: 2, pointerEvents: 'none' }} />

        {/* scale readout rail — the only on-canvas text */}
        <ScaleHud />

        {/* header: just the wordmark */}
        <header
          className="flex items-center px-8"
          style={{ height: 60, flexShrink: 0, position: 'relative', zIndex: 3 }}
        >
          <a href="/" style={{ color: 'var(--pt-100)' }}>
            <PtLogo />
          </a>
        </header>

        {/* the journey owns the whole pane */}
        <div style={{ flex: '1 1 auto', minHeight: 0 }} />

        {/* bottom bar — quiet CTA left, scene quote right (same baseline) */}
        <div
          className="px-6 pb-8 sm:px-12 sm:pb-12 flex items-end justify-between"
          style={{ flexShrink: 0, position: 'relative', zIndex: 3, gap: '1.5rem' }}
        >
          <div>
            <a id="hero-cta-primary" href="/dashboard#login" className="pt-cta-quiet" style={{ whiteSpace: 'nowrap' }}>
              Get Started <span style={{ marginLeft: 5 }}>→</span>
            </a>
            {/* probe-managed CTA swap target — kept hidden so the probe's
                classList toggle has something to grab without changing layout. */}
            <a id="hero-signup" href="/dashboard#signup" className="hidden" />
          </div>
          <div className="flex items-center gap-4" style={{ minWidth: 0 }}>
            <JourneyQuote />
            <ThemeToggle />
          </div>
        </div>

        <LandingCtaProbe />
        <WheelForwarder />
      </aside>
  );
}
