'use client';

// Right-side scrollable pane — owns its own scroll container so the left
// aside stays fixed on desktop. Its top bar is the site navigation (landing-nav.tsx, passed in as `nav`).
//
// It's also the scroll DRIVER for the left-pane WebGL journey: a Lenis
// instance gives inertial smooth scroll on this element and publishes the
// normalised progress (scroll / limit) into journey-store, which the canvas
// reads each frame. Reduced-motion users get a plain scroll listener instead.
//
// Two small behaviours live here too: an in-page link (/#pricing) jumps through Lenis instead of the browser's
// hash scroll, which fights Lenis's rAF; and each section rises in once as it enters (opacity + 4 px, 220 ms),
// marked by data-in on the section. Without JS, or with reduced motion, every section is simply shown.

import { useEffect, useRef } from 'react';
import Lenis from 'lenis';
import { getLenis, setProgress, setLenis } from './journey-store';

const BAR = 60; // sticky bar height, the jump offset

export default function RightPane({ children, nav }: { children: React.ReactNode; nav: React.ReactNode }) {
  const scrollRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const runwayRef = useRef<HTMLDivElement | null>(null);

  // in-page links: /#id jumps inside the pane (or the window, where the window scrolls)
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.('a[href^="/#"]') as HTMLAnchorElement | null;
      const target = a && document.getElementById(a.getAttribute('href')!.slice(2));
      if (!target) return;
      e.preventDefault();
      history.replaceState(null, '', a!.getAttribute('href')!);
      if (root.scrollHeight - root.clientHeight <= 4) {
        window.scrollTo({ top: window.scrollY + target.getBoundingClientRect().top - BAR, behavior: 'smooth' });
        return;
      }
      const top = target.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop - BAR;
      const lenis = getLenis();
      if (lenis) lenis.scrollTo(top, { duration: 1.05 });
      else root.scrollTo({ top, behavior: 'smooth' });
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  // sections rise in once as they enter the pane
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || window.matchMedia('(prefers-reduced-motion: reduce)').matches || !('IntersectionObserver' in window)) return;
    const sections = [...root.querySelectorAll<HTMLElement>('section[id]')];
    const scrolls = root.scrollHeight - root.clientHeight > 4;
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) { en.target.setAttribute('data-in', ''); io.unobserve(en.target); }
    }, { root: scrolls ? root : null, rootMargin: '0px 0px -12% 0px', threshold: 0.01 });
    // what is already on screen stays shown: only sections below the fold wait for their entrance
    const bottom = scrolls ? root.getBoundingClientRect().bottom : window.innerHeight;
    for (const s of sections) {
      if (s.getBoundingClientRect().top < bottom) s.setAttribute('data-in', '');
      else io.observe(s);
    }
    root.classList.add('pt-reveal');
    return () => io.disconnect();
  }, []);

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
          {nav}
          {children}
        </div>
      </div>
    </main>
  );
}
