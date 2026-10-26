'use client';

// Header + footer for the switch-over concept. Indexed tabs on desktop; on
// narrow screens they fold into a MENU sheet so the bar never wraps.

import { useState } from 'react';
import { Wordmark } from '../../../_kit/mark';

export const TABS = [
  { k: 'Sandboxes', ix: '01', href: '/brand/concepts/lab#sandboxes' },
  { k: 'Volumes', ix: '02', href: '/brand/concepts/lab#volumes' },
  { k: 'Inference', ix: '03', href: '/brand/concepts/lab#inference' },
  { k: 'Research', ix: '04', href: '/brand/concepts/lab#research' },
];
const LINKS = [
  { k: 'Docs', href: '/docs' },
  { k: 'Blog', href: '/brand/concepts/lab/blog' },
  { k: 'Pricing', href: '/#pricing' },
  { k: 'Careers', href: '/contact' },
];

export function ConceptBar() {
  return (
    <div className="mono" style={{ height: 34, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, fontSize: 12, color: 'var(--fg)', borderBottom: '1px solid var(--hair)', background: 'var(--ink)', padding: '0 16px', textAlign: 'center' }}>
      <span className="tag tag-accent">Prime-inspired · work in progress</span>
      <span className="hide-sm">Platinum Inference: one OpenAI-compatible API for open models ↗</span>
    </div>
  );
}

export function Header({ active }: { active?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <header style={{ position: 'sticky', top: 0, zIndex: 40, background: 'rgba(11,11,13,0.92)', backdropFilter: 'blur(8px)', borderBottom: '1px solid var(--hair)' }}>
      <div className="wrap head-row">
        <a href="/brand/concepts/lab" aria-label="Platinum home" style={{ color: 'var(--paper)' }}><Wordmark size={13} /></a>
        <nav className="only-lg" style={{ display: 'flex', gap: 4 }}>
          {TABS.map((t) => (
            <a key={t.k} href={t.href} className="tab" data-on={active === t.k ? '1' : undefined}>
              {t.k}<span className="ix">{t.ix}</span>
            </a>
          ))}
        </nav>
        <div style={{ flex: 1 }} />
        <nav className="only-lg" style={{ display: 'flex', alignItems: 'center', gap: 24 }}>
          {LINKS.map((l) => (
            <a key={l.k} href={l.href} className="navlink">{l.k}</a>
          ))}
        </nav>
        <div style={{ display: 'flex', gap: 4 }}>
          <a href="/dashboard" className="btn btn-ghost hide-sm">Login</a>
          <a href="/dashboard" className="btn btn-solid hide-xs">Start building <span className="chev">›</span></a>
          <button type="button" className="btn btn-ghost hide-lg" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'Close' : 'Menu'}</button>
        </div>
      </div>
      {open && (
        <div className="hide-lg" style={{ borderTop: '1px solid var(--hair)', background: 'var(--ink)' }}>
          <div className="wrap" style={{ display: 'grid', gap: 4, paddingTop: 12, paddingBottom: 20 }}>
            {TABS.map((t) => (
              <a key={t.k} href={t.href} className="tab" style={{ width: '100%' }} onClick={() => setOpen(false)}>{t.k}<span className="ix">{t.ix}</span></a>
            ))}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20, paddingTop: 12 }}>
              {LINKS.map((l) => <a key={l.k} href={l.href} className="navlink">{l.k}</a>)}
              <a href="/dashboard" className="navlink">Login</a>
            </div>
            <a href="/dashboard" className="btn btn-solid" style={{ justifySelf: 'start', marginTop: 12 }}>Start building <span className="chev">›</span></a>
          </div>
        </div>
      )}
    </header>
  );
}

const COLS = [
  { h: 'Platform', l: ['Sandboxes', 'Volumes', 'Inference', 'Templates'] },
  { h: 'Company', l: ['Careers', 'Supply', 'Brand', 'Contact'] },
  { h: 'Community', l: ['X', 'GitHub', 'Discord', 'LinkedIn'] },
  { h: 'Resources', l: ['Docs', 'CLI', 'Changelog', 'Status'] },
  { h: 'Terms', l: ['Terms of service', 'Privacy policy', 'Security'] },
];
const HREF: Record<string, string> = { Supply: '/brand/supply', Brand: '/brand', Docs: '/docs', CLI: '/docs', 'Terms of service': '/terms', 'Privacy policy': '/privacy', Contact: '/contact', Careers: '/contact' };

export function Footer() {
  return (
    <footer style={{ background: '#121215', borderTop: '1px solid var(--hair)', marginTop: 120 }}>
      <div className="wrap foot-grid" style={{ paddingTop: 72, paddingBottom: 40 }}>
        <div>
          <div className="dot-type" style={{ fontSize: 'clamp(56px, 8vw, 120px)' }}>Isolation,<br />by design.</div>
          <div style={{ display: 'flex', gap: 4, marginTop: 56 }}>
            <a href="/dashboard" className="btn btn-solid">Start building <span className="chev">›</span></a>
            <a href="/contact" className="btn btn-ghost">Book a call</a>
          </div>
        </div>
        <div className="foot-cols">
          {COLS.map((c) => (
            <div key={c.h}>
              <div className="label label-dim" style={{ fontSize: 10, marginBottom: 14 }}>{c.h}</div>
              {c.l.map((l) => (
                <a key={l} href={HREF[l] ?? '#'} className="navlink" style={{ display: 'block', fontSize: 11, padding: '4px 0' }}>{l}</a>
              ))}
            </div>
          ))}
        </div>
      </div>
      <div className="wrap" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, paddingBottom: 40 }}>
        <span className="meta">© 2026 Kortix, Inc. · Platinum</span>
        <span className="meta label-dim">Pt · 78 · 195.084 u · FCC · a = 3.92 Å</span>
      </div>
    </footer>
  );
}
