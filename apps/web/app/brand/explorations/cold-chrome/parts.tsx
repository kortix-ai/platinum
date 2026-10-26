'use client';

// Cold Chrome page chrome on the shared exploration skeleton: thin
// announcement bar, sticky header with indexed tabs (folding into a MENU
// sheet on narrow screens), and the dense footer.

import { useState } from 'react';
import { Letters, PtMark } from '../../_kit/mark';

const R = '/brand/explorations/cold-chrome';

export const TABS = [
  { k: 'Sandboxes', ix: '01', href: `${R}/site#sandboxes` },
  { k: 'Volumes', ix: '02', href: `${R}/site#volumes` },
  { k: 'Inference', ix: '03', href: `${R}/site#inference` },
  { k: 'Swarms', ix: '04', href: `${R}/site#swarms` },
  { k: 'Log', ix: '05', href: `${R}/blog` },
];
const LINKS = [
  { k: 'Board', href: R },
  { k: 'Docs', href: '/docs' },
  { k: 'Pricing', href: '/#pricing' },
];

export function Lockup({ size = 12 }: { size?: number }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: size * 0.75 }}>
      <PtMark size={Math.max(16, size * 1.35)} /><Letters size={size} stroke={6} />
    </span>
  );
}

export function Bar() {
  return (
    <div className="mono" style={{ height: 34, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, fontSize: 12, color: 'var(--fg)', borderBottom: '1px solid var(--hair)', background: 'var(--ink)', padding: '0 16px', textAlign: 'center' }}>
      <span className="tag tag-accent">Exploration 04 · Cold Chrome</span>
      <span className="hide-sm">Platinum Inference: one OpenAI-compatible API, zero retention ↗</span>
    </div>
  );
}

export function Header({ active }: { active?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <header style={{ position: 'sticky', top: 0, zIndex: 40, background: 'rgba(14,15,17,0.9)', backdropFilter: 'blur(10px)', borderBottom: '1px solid var(--hair)' }}>
      <div className="wrap head-row">
        <a href={`${R}/site`} aria-label="Platinum home" style={{ color: 'var(--paper)' }}><Lockup /></a>
        <nav className="only-lg" style={{ display: 'flex', gap: 4 }}>
          {TABS.map((t) => (
            <a key={t.k} href={t.href} className="tab" data-on={active === t.k ? '1' : undefined}>{t.k}<span className="ix">{t.ix}</span></a>
          ))}
        </nav>
        <div style={{ flex: 1 }} />
        <nav className="only-lg" style={{ display: 'flex', alignItems: 'center', gap: 24 }}>
          {LINKS.map((l) => <a key={l.k} href={l.href} className="navlink">{l.k}</a>)}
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
            {TABS.map((t) => <a key={t.k} href={t.href} className="tab" style={{ width: '100%' }} onClick={() => setOpen(false)}>{t.k}<span className="ix">{t.ix}</span></a>)}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20, paddingTop: 12 }}>
              {LINKS.map((l) => <a key={l.k} href={l.href} className="navlink">{l.k}</a>)}
              <a href="/dashboard" className="navlink">Login</a>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}

const COLS = [
  { h: 'Platform', l: ['Sandboxes', 'Volumes', 'Inference', 'Templates'] },
  { h: 'Build', l: ['Docs', 'CLI', 'TypeScript SDK', 'Python SDK'] },
  { h: 'Company', l: ['Log', 'Brand', 'Supply', 'Contact'] },
  { h: 'Community', l: ['X', 'GitHub', 'Discord'] },
  { h: 'Terms', l: ['Terms of service', 'Privacy policy', 'Security'] },
];
const HREF: Record<string, string> = { Log: `${R}/blog`, Brand: R, Supply: `${R}#merch`, Docs: '/docs', CLI: '/docs', 'Terms of service': '/terms', 'Privacy policy': '/privacy', Contact: '/contact' };

export function Footer() {
  return (
    <footer style={{ background: '#121316', borderTop: '1px solid var(--hair)', marginTop: 120 }}>
      <div className="wrap foot-grid" style={{ paddingTop: 72, paddingBottom: 40 }}>
        <div>
          <div className="chrome-type" style={{ fontSize: 'clamp(56px, 8vw, 124px)' }}>Cast in<br />platinum.</div>
          <div style={{ display: 'flex', gap: 4, marginTop: 48 }}>
            <a href="/dashboard" className="btn btn-solid">Start building <span className="chev">›</span></a>
            <a href="/contact" className="btn btn-ghost">Book a call</a>
          </div>
        </div>
        <div className="foot-cols">
          {COLS.map((c) => (
            <div key={c.h}>
              <div className="label label-dim" style={{ fontSize: 10, marginBottom: 14 }}>{c.h}</div>
              {c.l.map((l) => <a key={l} href={HREF[l] ?? '#'} className="navlink" style={{ display: 'block', fontSize: 11, padding: '4px 0' }}>{l}</a>)}
            </div>
          ))}
        </div>
      </div>
      <div className="wrap" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, paddingBottom: 40 }}>
        <span className="meta">© 2026 Kortix, Inc. · Platinum</span>
        <span className="meta label-dim">PT 999.5 · Cloud Hypervisor microVMs · boot 0.400 s</span>
      </div>
    </footer>
  );
}
