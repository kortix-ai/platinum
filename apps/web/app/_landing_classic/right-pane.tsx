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
  { id: 'usecases',     label: 'Use cases', short: 'Cases' },
  { id: 'features',     label: 'Features'     },
  { id: 'pricing',      label: 'Pricing'      },
  { id: 'docs',         label: 'Docs', href: '/docs' },
];
// Blog sits after Docs once a post is published (page.tsx passes lib/blog-source hasPosts), on a wide bar only:
// the phone bar keeps its five. One constant per case, so the tab bar's effect does not re-run on every render.
const TABS_WITH_BLOG: Tab[] = [...TABS, { id: 'blog', label: 'Blog', href: '/blog', wide: true }];
export const siteTabs = (blog: boolean): Tab[] => (blog ? TABS_WITH_BLOG : TABS);

// id lets cta-probe swap it to "Dashboard" for a signed-in visitor
const CTA = { id: 'nav-cta', label: 'Sign in', href: '/dashboard#login' };

// A variant page (/v3) can bring its own bar (`nav`) instead of the section tabs; the home page uses siteTabs.
export default function RightPane({ children, blog = false, nav }: { children: React.ReactNode; blog?: boolean; nav?: React.ReactNode }) {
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
          {nav ?? <ScrollSpyTabs tabs={siteTabs(blog)} cta={CTA} scrollRoot={scrollRef} />}
          {children}
        </div>
      </div>
    </main>
  );
}
