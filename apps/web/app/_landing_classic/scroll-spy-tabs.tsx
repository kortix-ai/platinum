'use client';

// Sticky tab bar for the right scrollable column. Each tab is anchored to a
// section by id; the bar highlights the section currently under the bar.
//
// Deliberately NOT IntersectionObserver-based: an IO trigger band fails at
// both extremes — the first section's top sits exactly on the band edge at
// scroll 0 (rounding can exclude it) and the last section may never reach
// the band at all on tall viewports (not enough content below it). Instead
// the active tab derives from scroll position: the last section whose top
// has crossed under the bar wins, and hitting the scroll floor pins the
// last tab. Deterministic at both ends.
//
// Jumps go through Lenis (the scroller's owner) — a native smooth scrollTo
// fights Lenis's rAF and lands wherever the tug-of-war ends, which is why
// clicks used to "not stick".

import GitHubStar from '@/components/github-star';
import { useEffect, useRef, useState } from 'react';
import { getLenis } from './journey-store';

export interface Tab {
  id: string;
  label: string;
  short?: string;      // compact label shown on phones, where the full nav overflows
  href?: string;       // a page, not a section: rendered as a real <a href> so crawlers and new-tab clicks follow it
  wide?: boolean;      // only where the bar has room (≥ 640px); phones reach it elsewhere
}

interface Props {
  tabs: Tab[];
  // Optional primary CTA that sits at the far right of the tab bar.
  // Renders as a filled platinum button, not a section tab. `id` lets a probe
  // find it — cta-probe.tsx swaps "Sign in" → "Dashboard" once it confirms a
  // live session (see #nav-cta there).
  cta?: { label: string; href: string; id?: string };
  scrollRoot: React.RefObject<HTMLElement | null>;
}

const BAR = 60; // sticky bar height / jump offset

export default function ScrollSpyTabs({ tabs, cta, scrollRoot }: Props) {
  const [active, setActive] = useState<string>(tabs[0]?.id ?? '');
  // while a clicked jump is in flight, the tracker stands down so the
  // underline stays on the chosen tab instead of sweeping through
  const lockUntil = useRef(0);

  useEffect(() => {
    const root = scrollRoot.current;
    if (!root) return;
    const ids = tabs.filter((t) => !t.href).map((t) => t.id);

    // On mobile/tablet the window owns the scroll (root has no overflow) —
    // detect that per pick so a resize can't strand the tracker.
    const rootScrolls = () => root.scrollHeight - root.clientHeight > 4;

    const pick = () => {
      if (performance.now() < lockUntil.current) return;
      const sections = ids
        .map((id) => document.getElementById(id))
        .filter((el): el is HTMLElement => !!el);
      if (sections.length === 0) return;
      // scroll floor → the last section is current even if it's too short
      // to ever cross under the bar
      const atFloor = rootScrolls()
        ? root.scrollTop + root.clientHeight >= root.scrollHeight - 2
        : window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      if (atFloor) {
        setActive(sections[sections.length - 1].id);
        return;
      }
      // window-scroll mode: the bar is stuck to the viewport top, so measure
      // sections against the viewport, not the (non-scrolling) root.
      const rootTop = rootScrolls() ? root.getBoundingClientRect().top : 0;
      let cur = sections[0].id;
      for (const s of sections) {
        if (s.getBoundingClientRect().top - rootTop <= BAR + 2) cur = s.id;
      }
      setActive(cur);
    };

    let raf = 0;
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; pick(); });
    };
    root.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    pick();
    return () => {
      root.removeEventListener('scroll', onScroll);
      window.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(raf);
    };
  }, [tabs, scrollRoot]);

  const jump = (t: Tab) => {
    const root = scrollRoot.current;
    const target = document.getElementById(t.id);
    if (!root || !target) return;
    setActive(t.id); // instant feedback; the tracker converges here anyway
    lockUntil.current = performance.now() + 1300;
    // window-scroll mode (mobile/tablet): the root doesn't scroll — jump the window.
    if (root.scrollHeight - root.clientHeight <= 4) {
      const top = window.scrollY + target.getBoundingClientRect().top - BAR;
      window.scrollTo({ top, behavior: 'smooth' });
      return;
    }
    const top = target.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop - BAR;
    const lenis = getLenis();
    if (lenis) {
      lenis.scrollTo(top, { duration: 1.05, onComplete: () => { lockUntil.current = 0; } });
    } else {
      root.scrollTo({ top, behavior: 'smooth' });
    }
  };

  return (
    <div
      className="pt-frame-b flex sticky top-0 z-20 pt-tabbar"
      /* near-opaque solid instead of backdrop-filter — the blur forced a
         repaint of everything under the sticky bar on every scroll frame,
         and at 0.97 over dark mono content the difference is invisible */
      style={{ background: 'var(--pt-bar)' }}
    >
      {tabs.map(t => {
        const label = t.short ? (
          <>
            <span className="sm:hidden">{t.short}</span>
            <span className="hidden sm:inline">{t.label}</span>
          </>
        ) : t.label;
        const className = `pt-tab pt-frame-r${t.wide ? ' pt-tab-wide' : ''}`;
        const style = { borderRightColor: 'var(--pt-800)', flex: '0 0 auto', padding: '0 28px' };
        // A page tab (Docs, Blog) is a link: Googlebot follows <a href>, never a button's onClick, so as a button
        // the home page passed no link to /blog at all.
        return t.href ? (
          <a key={t.id} href={t.href} className={className} style={style}>{label}</a>
        ) : (
          <button
            key={t.id}
            onClick={() => jump(t)}
            data-active={active === t.id}
            aria-current={active === t.id ? 'location' : undefined}
            className={className}
            style={style}
          >
            {label}
          </button>
        );
      })}
      {/* spacer pushes the primary CTA to the right edge of the bar (desktop);
          hidden on mobile where the four tabs fill the width instead */}
      <div className="pt-tabbar-spacer" style={{ flex: '1 1 auto' }} />
      <GitHubStar
        className="pt-tab pt-tab-wide pt-frame-l inline-flex items-center gap-2"
        style={{ flex: '0 0 auto', padding: '0 22px', borderLeft: '1px solid var(--pt-800)' }}
      />
      {cta && (
        <a
          id={cta.id}
          href={cta.href}
          className="pt-tabbar-cta inline-flex items-center justify-center"
          style={{
            height: 60,
            padding: '0 26px',
            background: 'var(--pt-100)',
            color: 'var(--pt-950)',
            fontSize: 11,
            fontWeight: 500,
            letterSpacing: '0.18em',
            textTransform: 'uppercase',
            transition: 'background 0.16s ease',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
          onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = 'var(--pt-50)'; }}
          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = 'var(--pt-100)'; }}
        >
          {cta.label}
          <span style={{ marginLeft: 10 }}>→</span>
        </a>
      )}
    </div>
  );
}
