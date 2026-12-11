'use client';

// The right pane of /v2-og-scroller: its own scroll container, so the journey on the left stays put. Like the
// upstream landing's RightPane, it is the journey's scroll driver: Lenis gives it inertial scroll and publishes the
// progress (scroll / limit) to journey-store, which the canvas reads each frame. Section links (#compute and the
// rest) go through Lenis too, landing just under the header. Reduced motion gets a plain scroll listener.
// Below 1280px the window scrolls and the journey is the hero's backdrop: it plays as the hero scrolls away.

import { useEffect, useRef, type ReactNode } from 'react';
import Lenis from 'lenis';
import { setLenis, setProgress } from '../_landing_classic/journey-store';

export default function OgPane({ children }: { children: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const wrapper = scrollRef.current;
    const content = contentRef.current;
    if (!wrapper || !content) return;
    const publish = (scroll: number, limit: number) => setProgress(limit > 0 ? Math.min(1, scroll / limit) : 0);

    if (!window.matchMedia('(min-width: 1280px)').matches) {
      // the first third of the journey across the first screen, while the backdrop is in view
      const onScroll = () => publish(window.scrollY * 0.33, window.innerHeight);
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      return () => window.removeEventListener('scroll', onScroll);
    }

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const onScroll = () => publish(wrapper.scrollTop, wrapper.scrollHeight - wrapper.clientHeight);
      wrapper.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      return () => wrapper.removeEventListener('scroll', onScroll);
    }

    const lenis = new Lenis({ wrapper, content, lerp: 0.09, anchors: { offset: -16 } });
    setLenis(lenis as unknown as Parameters<typeof setLenis>[0]);
    lenis.on('scroll', ({ scroll, limit }: { scroll: number; limit: number }) => publish(scroll, limit));
    let raf = 0;
    const loop = (t: number) => { lenis.raf(t); raf = requestAnimationFrame(loop); };
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); setLenis(null); lenis.destroy(); };
  }, []);

  return (
    <div ref={scrollRef} data-pt-scroll-target className="v2-og-pane">
      <div ref={contentRef}>{children}</div>
    </div>
  );
}
