'use client';

// Forwards wheel events that happen OUTSIDE the right scroll pane (i.e.
// over the fixed left aside) into the right pane's scrollTop, so a user
// can spin their trackpad anywhere on the page and the content keeps
// flowing. Wheel events that already land on the right pane are passed
// through untouched — no double-scrolling.

import { useEffect } from 'react';
import { getLenis } from './journey-store';

export default function WheelForwarder({
  targetSelector = '[data-pt-scroll-target]',
}: {
  targetSelector?: string;
}) {
  useEffect(() => {
    const target = document.querySelector<HTMLElement>(targetSelector);
    if (!target) return;

    const onWheel = (e: WheelEvent) => {
      // Already over the right pane → let the browser do its native thing.
      if (target.contains(e.target as Node)) return;
      // Below 1280 px the layout stacks and the window owns the scroll; the pane does not scroll, so forwarding
      // would swallow the wheel and pin the reader on the journey pane at the bottom of the page.
      if (target.scrollHeight - target.clientHeight <= 4) return;

      // Normalise the various wheel-event deltaModes so trackpads,
      // wheel mice, and "page-mode" wheels all feel right.
      const scale =
        e.deltaMode === 1 /* DOM_DELTA_LINE */ ? 16 :
        e.deltaMode === 2 /* DOM_DELTA_PAGE */ ? window.innerHeight :
        1; /* DOM_DELTA_PIXEL */

      // Route through Lenis when present so the eased scroll (and the journey
      // progress derived from it) stays consistent; fall back to native.
      const lenis = getLenis();
      if (lenis) {
        lenis.scrollTo(lenis.targetScroll + e.deltaY * scale, {});
      } else {
        target.scrollTop += e.deltaY * scale;
      }
      e.preventDefault();
    };

    // passive: false so we can preventDefault and stop the body from
    // scrolling under us (it shouldn't anyway since the outer is
    // overflow:hidden, but belt-and-suspenders).
    document.addEventListener('wheel', onWheel, { passive: false });
    return () => document.removeEventListener('wheel', onWheel);
  }, [targetSelector]);

  return null;
}
