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
export type { Tab };
import { setProgress, setLenis } from './journey-store';

const TABS: Tab[] = [
  { id: 'readme',       label: 'README'       },
  { id: 'usecases',     label: 'Use cases', short: 'Cases' },
  { id: 'features',     label: 'Features'     },
  { id: 'pricing',      label: 'Pricing'      },
  { id: 'docs',         label: 'Docs', href: '/docs' },
];

// id lets cta-probe swap it to "Dashboard" for a signed-in visitor
const CTA = { id: 'nav-cta', label: 'Sign in', href: '/dashboard#login' };

export default function RightPane({ children, tabs = TABS, cta = CTA }: { children: React.ReactNode; tabs?: Tab[]; cta?: typeof CTA }) {
  const scrollRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const runwayRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const wrapper = scrollRef.current;
    const content = contentRef.current;
    if (!wrapper || !content) return;

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const isMobile = window.matchMedia('(max-width: 1279px)').matches;

    // MOBILE/TABLET: one normal document — the window owns the scroll, the
    // journey pane sits at the page bottom. Progress follows window scroll so
    // the scene plays as the reader approaches it. No Lenis, no runway, no
    // covered-class (the bottom section must stay visible).
    if (isMobile) {
      const onScroll = () => {
        const limit = document.documentElement.scrollHeight - window.innerHeight;
        setProgress(limit > 0 ? window.scrollY / limit : 0);
      };
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      return () => window.removeEventListener('scroll', onScroll);
    }

    const publish = (scroll: number, limit: number) => {
      setProgress(limit > 0 ? scroll / limit : 0);
    };

    if (reduced) {
      const onScroll = () => {
        publish(wrapper.scrollTop, wrapper.scrollHeight - wrapper.clientHeight);
      };
      wrapper.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      return () => {
        wrapper.removeEventListener('scroll', onScroll);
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
          <ScrollSpyTabs tabs={tabs} cta={cta} scrollRoot={scrollRef} />
          {children}
        </div>
      </div>
    </main>
  );
}
