'use client';

// Right-side scrollable pane — owns its own scroll container so the left
// aside stays fixed on desktop. The sticky tab bar tracks the current
// section via IntersectionObserver against this scroll root.
//
// It's also the scroll DRIVER for the left-pane WebGL journey: a Lenis
// instance gives inertial smooth scroll on this element and publishes the
// normalised progress (scroll / limit) into journey-store, which the canvas
// reads each frame. Reduced-motion users get a plain scroll listener instead.

import { useEffect, useRef } from 'react';
import Lenis from 'lenis';
import ScrollSpyTabs, { type Tab } from './scroll-spy-tabs';
import { setProgress, setLenis } from './journey-store';

const TABS: Tab[] = [
  { id: 'readme',       label: 'README'       },
  { id: 'features',     label: 'Features'     },
  { id: 'benchmarks',   label: 'Benchmarks'   },
  { id: 'architecture', label: 'Architecture' },
];

const CTA = { label: 'Get Started', href: '/dashboard#login' };

export default function RightPane({ children }: { children: React.ReactNode }) {
  const scrollRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const runwayRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const wrapper = scrollRef.current;
    const content = contentRef.current;
    if (!wrapper || !content) return;

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const isMobile = () => window.matchMedia('(max-width: 1023px)').matches;

    // Master-progress mapping. On desktop the journey plays across the whole
    // right-pane scroll (scroll / limit). On mobile the right pane is still
    // the scroller, but the journey is a pinned backdrop that should finish
    // over the transparent runway — before the content scrolls up to cover
    // it — so we map progress across the runway's own length instead.
    const progressFor = (scroll: number, limit: number) => {
      if (isMobile() && runwayRef.current) {
        const denom = Math.max(1, runwayRef.current.offsetHeight - wrapper.clientHeight);
        return scroll / denom; // setProgress clamps to [0,1]
      }
      return limit > 0 ? scroll / limit : 0;
    };

    // On mobile the journey is a pinned backdrop; once the opaque content has
    // fully scrolled over it (past the runway) we hide it, so later sections
    // sit on pure black instead of showing the purple journey bleeding
    // through any seam. Desktop always keeps the journey visible.
    const aside = document.querySelector<HTMLElement>('.pt-left');
    const syncBackdrop = (scroll: number) => {
      if (!aside) return;
      const runway = runwayRef.current;
      const covered = isMobile() && !!runway && scroll >= runway.offsetHeight;
      aside.classList.toggle('pt-journey-covered', covered);
    };

    const publish = (scroll: number, limit: number) => {
      setProgress(progressFor(scroll, limit));
      syncBackdrop(scroll);
    };

    if (reduced) {
      const onScroll = () => {
        publish(wrapper.scrollTop, wrapper.scrollHeight - wrapper.clientHeight);
      };
      wrapper.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      return () => {
        wrapper.removeEventListener('scroll', onScroll);
        aside?.classList.remove('pt-journey-covered');
      };
    }

    const lenis = new Lenis({
      wrapper,
      content,
      lerp: 0.09,
      wheelMultiplier: 1,
    });
    setLenis(lenis as unknown as Parameters<typeof setLenis>[0]);
    lenis.on('scroll', ({ scroll, limit }: { scroll: number; limit: number }) => {
      publish(scroll, limit);
    });

    let raf = 0;
    const loop = (t: number) => {
      lenis.raf(t);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      setLenis(null);
      lenis.destroy();
      aside?.classList.remove('pt-journey-covered');
    };
  }, []);

  return (
    <main
      ref={scrollRef}
      data-pt-scroll-target
      className="pt-right pt-scroll"
      style={{
        flex: '1 1 auto',
        height: '100vh',
        overflowY: 'auto',
        overflowX: 'hidden',
      }}
    >
      <div ref={contentRef}>
        {/* mobile-only: transparent scroll runway the pinned journey plays
            across (see landing.css). display:none on desktop. */}
        <div ref={runwayRef} className="pt-mobile-runway" aria-hidden />
        {/* display:contents on desktop, opaque backdrop on mobile */}
        <div className="pt-mobile-content">
          <ScrollSpyTabs tabs={TABS} cta={CTA} scrollRoot={scrollRef} />
          {children}
        </div>
      </div>
    </main>
  );
}
