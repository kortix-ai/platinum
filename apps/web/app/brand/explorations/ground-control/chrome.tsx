'use client';

// Ground Control chrome: the shared skeleton (thin announcement bar, indexed
// tabs, dense footer) in this direction's skin — ink chrome framing a paper
// document, like a manual in a black binder.

import { useState } from 'react';
import { C, Countdown, Wordmark } from './art';

const BASE = '/brand/explorations/ground-control';

export const TABS = [
  { k: 'Sandboxes', ix: '01', href: `${BASE}/site#sandboxes` },
  { k: 'Volumes', ix: '02', href: `${BASE}/site#volumes` },
  { k: 'Inference', ix: '03', href: `${BASE}/site#inference` },
  { k: 'Swarms', ix: '04', href: `${BASE}/site#swarms` },
  { k: 'Log', ix: '05', href: `${BASE}/blog` },
];
const LINKS = [{ k: 'Board', href: BASE }, { k: 'Docs', href: '/docs' }, { k: 'Pricing', href: '/#pricing' }];

export function AnnounceBar() {
  return (
    <div className="gc-bar">
      <span className="chip" style={{ borderColor: C.signal, color: C.signal }}>Exploration 03 · Ground Control</span>
      <span className="gc-hide-sm">Volumes: commit, pull, and file access with no sandbox ↗</span>
    </div>
  );
}

export function Header({ active }: { active?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <header className="gc-head">
      <div className="wrap gc-head-row">
        <a href={`${BASE}/site`} aria-label="Platinum home" style={{ color: C.paper }}><Wordmark size={12} /></a>
        <nav className="gc-only-lg" style={{ display: 'flex', gap: 3 }}>
          {TABS.map((t) => (
            <a key={t.k} href={t.href} className="gc-tab" data-on={active === t.k ? '1' : undefined}>{t.k}<span className="ix">{t.ix}</span></a>
          ))}
        </nav>
        <div style={{ flex: 1 }} />
        <nav className="gc-only-lg" style={{ display: 'flex', gap: 22 }}>
          {LINKS.map((l) => <a key={l.k} href={l.href} className="gc-navlink">{l.k}</a>)}
        </nav>
        <div style={{ display: 'flex', gap: 4 }}>
          <a href="/dashboard" className="gc-hbtn gc-hide-sm">Sign in</a>
          <a href="/dashboard" className="gc-hbtn gc-hbtn-signal gc-hide-xs">Launch ›</a>
          <button type="button" className="gc-hbtn gc-hide-lg" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'Close' : 'Menu'}</button>
        </div>
      </div>
      {open && (
        <div className="gc-hide-lg" style={{ borderTop: '1px solid #ffffff22' }}>
          <div className="wrap" style={{ display: 'grid', gap: 3, padding: '12px 16px 20px' }}>
            {TABS.map((t) => <a key={t.k} href={t.href} className="gc-tab" style={{ width: '100%' }} onClick={() => setOpen(false)}>{t.k}<span className="ix">{t.ix}</span></a>)}
            <div style={{ display: 'flex', gap: 20, paddingTop: 12, flexWrap: 'wrap' }}>
              {LINKS.map((l) => <a key={l.k} href={l.href} className="gc-navlink">{l.k}</a>)}
              <a href="/dashboard" className="gc-navlink">Sign in</a>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}

const COLS = [
  { h: 'Platform', l: ['Sandboxes', 'Volumes', 'Inference', 'Templates'] },
  { h: 'Program', l: ['Flight log', 'Supply', 'Brand', 'Contact'] },
  { h: 'Resources', l: ['Docs', 'CLI', 'Changelog', 'Status'] },
  { h: 'Terms', l: ['Terms of service', 'Privacy policy', 'Security'] },
];
const HREF: Record<string, string> = { 'Flight log': `${BASE}/blog`, Supply: `${BASE}#merch`, Brand: BASE, Docs: '/docs', CLI: '/docs', 'Terms of service': '/terms', 'Privacy policy': '/privacy', Contact: '/contact' };

export function Footer() {
  return (
    <footer className="gc-foot">
      <div className="wrap gc-foot-grid">
        <div>
          <div className="h" style={{ fontSize: 'clamp(44px, 7vw, 104px)', color: C.paper }}>Every agent<br />gets a launch.</div>
          <div style={{ maxWidth: 520, marginTop: 40, color: C.paper }}><Countdown on={C.paper} /></div>
          <div style={{ display: 'flex', gap: 6, marginTop: 36, flexWrap: 'wrap' }}>
            <a href="/dashboard" className="gc-hbtn gc-hbtn-signal">Launch a sandbox ›</a>
            <a href="/contact" className="gc-hbtn">Talk to ground control</a>
          </div>
        </div>
        <div className="gc-foot-cols">
          {COLS.map((c) => (
            <div key={c.h}>
              <div className="k" style={{ color: '#9a978f', fontSize: 10, marginBottom: 14 }}>{c.h}</div>
              {c.l.map((l) => <a key={l} href={HREF[l] ?? '#'} className="gc-navlink" style={{ display: 'block', fontSize: 11, padding: '4px 0' }}>{l}</a>)}
            </div>
          ))}
        </div>
      </div>
      <div className="wrap" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, paddingBottom: 36, paddingTop: 18, borderTop: '1px solid #ffffff22' }}>
        <span className="k" style={{ color: '#9a978f' }}>© 2026 Kortix, Inc. · Platinum</span>
        <span className="k" style={{ color: '#9a978f' }}>T−00:00:00.400 · Cloud Hypervisor microVMs</span>
      </div>
    </footer>
  );
}
