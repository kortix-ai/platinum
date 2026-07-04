'use client';

// Sticky tab bar for the right scrollable column. Each tab is anchored to
// a section by id; the bar highlights the section currently in view using
// IntersectionObserver (no scroll-listener thrash). Click jumps the right
// pane to the section. Plain DOM scroll, no router involvement.

import { useEffect, useState } from 'react';

export interface Tab {
  id: string;
  label: string;
  href?: string;       // external — opens in same tab as a hard nav
}

interface Props {
  tabs: Tab[];
  // Optional primary CTA that sits at the far right of the tab bar.
  // Renders as a filled platinum button, not a section tab.
  cta?: { label: string; href: string };
  scrollRoot: React.RefObject<HTMLElement | null>;
}

export default function ScrollSpyTabs({ tabs, cta, scrollRoot }: Props) {
  const [active, setActive] = useState<string>(tabs[0]?.id ?? '');

  useEffect(() => {
    const root = scrollRoot.current;
    if (!root) return;

    const sections = tabs
      .filter(t => !t.href)
      .map(t => document.getElementById(t.id))
      .filter((el): el is HTMLElement => !!el);

    if (sections.length === 0) return;

    // Top-edge tracking — section becomes "active" when its top hits the
    // sticky bar (60px down from the scroll root). rootMargin: -60px top,
    // -55% bottom means at most one section is in the trigger band at a
    // time, which avoids the wobble you'd get from intersection ratios.
    const io = new IntersectionObserver(
      entries => {
        // Take the first entry that's currently intersecting; if none are,
        // fall back to the section whose top is closest above the band.
        const hit = entries.find(e => e.isIntersecting);
        if (hit) { setActive(hit.target.id); return; }
      },
      { root, rootMargin: '-60px 0px -55% 0px', threshold: 0 },
    );

    sections.forEach(s => io.observe(s));
    return () => io.disconnect();
  }, [tabs, scrollRoot]);

  const jump = (t: Tab) => {
    if (t.href) { window.location.href = t.href; return; }
    const root = scrollRoot.current;
    const target = document.getElementById(t.id);
    if (!root || !target) return;
    const targetTop = target.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
    root.scrollTo({ top: targetTop - 60, behavior: 'smooth' });
  };

  return (
    <div
      className="pt-frame-b flex sticky top-0 z-20 pt-tabbar"
      style={{ background: 'rgba(10,10,12,0.92)', backdropFilter: 'blur(8px)' }}
    >
      {tabs.map(t => (
        <button
          key={t.id}
          onClick={() => jump(t)}
          data-active={active === t.id}
          className="pt-tab pt-frame-r"
          style={{ borderRightColor: 'var(--pt-800)', flex: '0 0 auto', padding: '0 28px' }}
        >
          {t.label}
        </button>
      ))}
      {/* spacer pushes the primary CTA to the right edge of the bar (desktop);
          hidden on mobile where the bar scrolls horizontally instead */}
      <div className="pt-tabbar-spacer" style={{ flex: '1 1 auto' }} />
      {cta && (
        <a
          href={cta.href}
          className="inline-flex items-center justify-center"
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
