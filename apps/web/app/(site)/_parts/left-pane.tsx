// The left pane of the homepage concept: the live landing's journey pane,
// unchanged in behaviour (grain field, WebGL scale journey, SCALE readout,
// scene quote), wearing the v2 wordmark. `still` swaps the journey for a
// single viewfinder plate, for pages with no scroll story (the log).

import JourneyMount from '../../_landing/journey-mount';
import JourneyNoiseBg from '../../_landing/journey-noise-bg';
import JourneyQuote from '../../_landing/journey-quote';
import ScaleHud from '../../_landing/scale-hud';
import WheelForwarder from '../../_landing/wheel-forwarder';
import { Wordmark } from '../../brand/_kit/mark';
import Viewfinder from './viewfinder';

export default function LeftPane({ still, quote }: { still?: { g: string; seed: number }; quote?: string }) {
  return (
    <aside className="pt-left pt-frame-r"
      style={{ position: 'relative', width: '42%', height: '100vh', display: 'flex', flexDirection: 'column', flexShrink: 0, overflow: 'hidden' }}>
      <JourneyNoiseBg />
      {still ? (
        <div style={{ position: 'absolute', inset: '96px 48px 120px', zIndex: 1 }}>
          <Viewfinder g={still.g} seed={still.seed} label="Platinum · log" style={{ position: 'absolute', inset: 0, background: 'transparent' }} />
        </div>
      ) : (
        <JourneyMount />
      )}
      <div className="pt-vignette" style={{ position: 'absolute', inset: 0, zIndex: 2, pointerEvents: 'none' }} />
      {!still && <ScaleHud />}

      <header className="flex items-center px-8" style={{ height: 60, flexShrink: 0, position: 'relative', zIndex: 3 }}>
        <a href="/" style={{ color: 'var(--pt-100)' }} aria-label="Platinum home"><Wordmark size={12} /></a>
      </header>
      <div style={{ flex: '1 1 auto', minHeight: 0 }} />
      <div className="px-6 pb-8 sm:px-12 sm:pb-12 flex items-end justify-between" style={{ flexShrink: 0, position: 'relative', zIndex: 3, gap: '1.5rem' }}>
        <a href="/dashboard#login" className="pt-cta-quiet" style={{ whiteSpace: 'nowrap' }}>Get Started <span style={{ marginLeft: 5 }}>→</span></a>
        {quote ? <div className="pt-quote" style={{ color: 'var(--pt-200)', fontSize: 15 }}>{quote}</div> : <JourneyQuote />}
      </div>
      {!still && <WheelForwarder />}
    </aside>
  );
}
