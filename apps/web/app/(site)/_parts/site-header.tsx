'use client';

// The sticky header: the three products as indexed tabs (SANDBOXES 01 …)
// that track the section under the bar AND open the products panel (one
// column per product: its light, one line, the entries under it) with the
// hovered tab's column lit and the others dimmed; on phones one Menu button
// opens the same panel stacked. Pricing and Docs, and a Sign in / Start building
// pair the height of the tabs (on phones: Start, with Sign in in the menu). `full`
// adapts it to the full-page variant (window scroll, wordmark always on).
//
// The panel opens on hover or focus of a tab (desktop) and on the first tap
// (touch: the second tap on the same tab navigates); it closes on Esc, on a
// click outside, or when focus leaves it. Jumps go through Lenis
// when it owns the scroll, exactly like the live ScrollSpyTabs.

import { useEffect, useRef, useState } from 'react';
import { getLenis } from '../../_landing/journey-store';
import { Wordmark } from '../../brand/_kit/mark';
import { PRODUCTS } from './products';

const BAR = 60;
const SPY = ['readme', 'products', 'sandboxes', 'swarms', 'volumes', 'inference', 'performance', 'pricing', 'log'];

export function jumpTo(hash: string, root: HTMLElement | null = document.querySelector<HTMLElement>('[data-pt-scroll-target]')) {
  const target = document.getElementById(hash.replace('#', ''));
  if (!target) { window.location.hash = hash; return; }
  if (!root || root.scrollHeight - root.clientHeight <= 4) {
    window.scrollTo({ top: window.scrollY + target.getBoundingClientRect().top - BAR, behavior: 'smooth' });
    return;
  }
  const top = target.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop - BAR;
  const lenis = getLenis();
  if (lenis) lenis.scrollTo(top, { duration: 1.05 });
  else root.scrollTo({ top, behavior: 'smooth' });
}

export default function SiteHeader({ scrollRoot, home = false, full = false }: {
  scrollRoot: React.RefObject<HTMLElement | null>; home?: boolean;
  /** the full-page variant: the wordmark always shows */
  full?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [hot, setHot] = useState<string | null>(null);
  // full-page: the bar is fully transparent over the hero at the very top
  const [atTop, setAtTop] = useState(true);
  useEffect(() => {
    if (!full) return;
    const on = () => setAtTop(window.scrollY < 4);
    on();
    window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, [full]);
  const [active, setActive] = useState('readme');
  const wrap = useRef<HTMLDivElement>(null);
  const hoverT = useRef<ReturnType<typeof setTimeout> | null>(null);

  // section under the bar → active tab
  useEffect(() => {
    if (!home) return;
    // no scroll pane (the full-page variant): the window scrolls
    const root = scrollRoot.current;
    let raf = 0;
    const pick = () => {
      raf = 0;
      const rootScrolls = !!root && root.scrollHeight - root.clientHeight > 4;
      const top0 = rootScrolls && root ? root.getBoundingClientRect().top : 0;
      let cur = SPY[0];
      for (const id of SPY) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top - top0 <= BAR + 4) cur = id;
      }
      setActive(cur === 'swarms' ? 'sandboxes' : cur === 'products' ? 'readme' : cur);
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(pick); };
    root?.addEventListener('scroll', on, { passive: true });
    window.addEventListener('scroll', on, { passive: true });
    pick();
    return () => { root?.removeEventListener('scroll', on); window.removeEventListener('scroll', on); cancelAnimationFrame(raf); };
  }, [home, scrollRoot]);

  // Esc and outside click close the menu
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const down = (e: PointerEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('keydown', key);
    window.addEventListener('pointerdown', down);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('pointerdown', down); };
  }, [open]);

  const go = (e: React.MouseEvent, href: string) => {
    if (!home || !href.startsWith('#')) return;
    e.preventDefault();
    setOpen(false);
    jumpTo(href, scrollRoot.current);
  };
  const enter = (id?: string) => { if (id) setHot(id); if (hoverT.current) clearTimeout(hoverT.current); hoverT.current = setTimeout(() => setOpen(true), 90); };
  // touch: the first tap on a tab opens the panel on it, a second tap navigates
  const tabClick = (e: React.MouseEvent, id: string, coarse: boolean) => {
    if (coarse && (!open || hot !== id)) { e.preventDefault(); setHot(id); setOpen(true); return; }
    go(e, `#${id}`);
  };
  const leave = () => { if (hoverT.current) clearTimeout(hoverT.current); hoverT.current = setTimeout(() => setOpen(false), 160); };
  const base = home ? '' : '/';

  return (
    <div ref={wrap} className="ps-head" data-full={full ? '1' : '0'} data-top={full && atTop && !open ? '1' : '0'} onMouseLeave={leave}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false); }}>
      <div className="ps-bar">
        <a href="/" className="ps-mark" aria-label="Platinum home"><Wordmark size={11} /></a>
        <button type="button" className="ps-products ps-menu-btn" aria-expanded={open} aria-controls="ps-menu"
          onClick={() => { setHot(null); setOpen((o) => !o); }}>
          Menu <span aria-hidden className="chev">{open ? '−' : '+'}</span>
        </button>
        <nav className="ps-tabs" aria-label="Products">
          {PRODUCTS.map((p) => (
            <a key={p.id} href={`${base}#${p.id}`} aria-haspopup="true" aria-expanded={open && hot === p.id}
              onClick={(e) => tabClick(e, p.id, window.matchMedia('(hover: none)').matches)}
              onMouseEnter={() => enter(p.id)} onFocus={() => enter(p.id)}
              className="ps-tab" data-on={active === p.id || (open && hot === p.id) ? '1' : '0'} style={{ ['--light' as string]: p.light }}>
              <span>{p.name}</span><span className="ix">{p.ix}</span>
            </a>
          ))}
        </nav>
        <span className="ps-sp" />
        <nav className="ps-links">
          <a href={`${base}#pricing`} onClick={(e) => go(e, '#pricing')} data-on={active === 'pricing' ? '1' : '0'}>Pricing</a>
          <a href="/blog">Log</a>
          <a href="/docs">Docs</a>
        </nav>
        <div className="ps-auth">
          <a href="/dashboard#login" className="ps-btn-g">Sign in</a>
          <a href="/dashboard#signup" className="ps-btn-s"><span className="ps-cta-l">Start building</span><span className="ps-cta-s">Start</span> <span aria-hidden>›</span></a>
        </div>
      </div>

      <div id="ps-menu" className="ps-menu" data-open={open ? '1' : '0'} onMouseEnter={() => enter()} role="region" aria-label="Products menu" hidden={!open}>
        <div className="ps-menu-grid" data-hot={hot ?? ''}>
          {PRODUCTS.map((p) => (
            <div key={p.id} className="ps-col" data-dim={hot && hot !== p.id ? '1' : '0'} onMouseEnter={() => setHot(p.id)} style={{ ['--light' as string]: p.light }}>
              <a href={`${base}#${p.id}`} onClick={(e) => go(e, `#${p.id}`)} className="ps-col-head">
                <span className="sq" />
                <span>
                  <span className="nm">{p.name} <span className="ix">{p.ix}</span></span>
                  <span className="ln">{p.line}</span>
                </span>
              </a>
              <ul>
                {p.menu.map((m) => (
                  <li key={m.label}>
                    <a href={`${base}${m.href}`} onClick={(e) => go(e, m.href)}>
                      <span className="lb">{m.label}</span><span className="nt">{m.note}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div className="ps-menu-foot">
          <span className="ps-note">One account, one bill, all three.</span>
          <span className="ps-sp" />
          <a href="/blog" className="ps-menu-mob">Log <span>→</span></a>
          <a href="/dashboard#login" className="ps-menu-mob">Sign in <span>→</span></a>
          <a href="/dashboard#signup" className="ps-btn-s ps-menu-cta">Start building <span aria-hidden>›</span></a>
        </div>
      </div>
    </div>
  );
}
