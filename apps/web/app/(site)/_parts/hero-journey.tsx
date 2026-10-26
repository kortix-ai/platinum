'use client';

// The full-page hero's visual: the live landing's journey (the same WebGL
// SatelliteScene, grain backdrop and SCALE readout as platinum.dev's left
// pane), mounted full-bleed. On the live site the right pane's scroller feeds
// journey-store; here the window does. Scrolling through the hero walks the
// first band of the journey — the compute unit stops idling, turns to face
// you and closes in — and stops before the dive into the engine, so the page
// below never shows the deeper scenes.

import { useEffect, useRef } from 'react';
import JourneyMount from '../../_landing/journey-mount';
import JourneyNoiseBg from '../../_landing/journey-noise-bg';
import ScaleHud from '../../_landing/scale-hud';
import { setProgress } from '../../_landing/journey-store';

/** How far into the journey the hero scroll goes (the satellite band is 0–1/3). */
const MAX = 0.2;

export default function HeroJourney() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const hero = ref.current?.closest('section');
    if (!hero) return;
    let raf = 0;
    const publish = () => {
      raf = 0;
      // 0 at the top of the page, MAX once the hero has scrolled 1.2× its height
      const travelled = Math.max(0, -hero.getBoundingClientRect().top);
      setProgress(Math.min(1, travelled / (hero.offsetHeight * 1.2)) * MAX);
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(publish); };
    setProgress(0);
    publish();
    window.addEventListener('scroll', on, { passive: true });
    window.addEventListener('resize', on);
    return () => {
      window.removeEventListener('scroll', on);
      window.removeEventListener('resize', on);
      cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <div ref={ref} className="fl-hero-stage" aria-hidden>
      <JourneyNoiseBg />
      <JourneyMount />
      <div className="pt-vignette" style={{ position: 'absolute', inset: 0, zIndex: 2, pointerEvents: 'none' }} />
      <ScaleHud />
    </div>
  );
}
