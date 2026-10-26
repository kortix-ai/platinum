// Element 78 site chrome: the announcement bar, the sticky header with the
// indexed tabs, and the dense footer.

import { Hallmark, Lockup, Word } from './ui78';

const B = '/brand/explorations/element-78';

export const TABS = [
  { k: 'Sandboxes', ix: '01', href: `${B}/site#sandboxes` },
  { k: 'Volumes', ix: '02', href: `${B}/site#volumes` },
  { k: 'Inference', ix: '03', href: `${B}/site#inference` },
  { k: 'Log', ix: '04', href: `${B}/blog` },
];

export function Announce() {
  return (
    <div className="ann">
      <span className="chip" style={{ borderColor: 'var(--ember)', color: 'var(--ember)', padding: '1px 6px' }}>Exploration</span>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>Sample PT-78/021 · every inference request, recorded ↗</span>
    </div>
  );
}

export function Header({ on }: { on?: string }) {
  return (
    <header className="head">
      <div className="wrap head-row">
        <a href={`${B}/site`} style={{ color: '#fff' }}><Lockup size={13} /></a>
        <nav className="only-lg" style={{ gap: 4 }}>
          {TABS.map((t) => <a key={t.k} href={t.href} className="tabx" data-on={on === t.k ? '1' : '0'}><span>{t.k}</span><span className="ix">{t.ix}</span></a>)}
        </nav>
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 22 }}>
          <span className="only-lg" style={{ gap: 22 }}>
            <a href="/docs" className="nl">Docs</a><a href={`${B}/blog`} className="nl">Log</a><a href="/#pricing" className="nl">Pricing</a>
          </span>
          <a href="/dashboard" className="btn" style={{ height: 30 }}>Sign in</a>
          <a href="/dashboard" className="btn btn-on" style={{ height: 30 }}>Start <span aria-hidden>›</span></a>
        </div>
      </div>
    </header>
  );
}

const COLS = [
  { h: 'Platform', l: [['Sandboxes', `${B}/site#sandboxes`], ['Volumes', `${B}/site#volumes`], ['Inference', `${B}/site#inference`], ['Agent swarms', `${B}/site#swarms`]] },
  { h: 'Resources', l: [['Docs', '/docs'], ['CLI', '/docs'], ['Log', `${B}/blog`], ['Brand board', B]] },
  { h: 'Company', l: [['Contact', '/contact'], ['Terms', '/terms'], ['Privacy', '/privacy']] },
];

export function Footer() {
  return (
    <footer className="foot">
      <div className="wrap foot-grid">
        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 40 }}>
          <div className="wide" style={{ fontSize: 'clamp(40px, 6vw, 84px)', lineHeight: 0.98, color: '#fff', letterSpacing: '-0.01em' }}>
            Sandbox<br />grade.
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <a href="/dashboard" className="btn btn-on">Start building ›</a><a href="/contact" className="btn">Book a call</a>
          </div>
        </div>
        <div className="foot-cols">
          {COLS.map((c) => (
            <div key={c.h}><h5>{c.h}</h5>{c.l.map(([t, href]) => <a key={t} href={href}>{t}</a>)}</div>
          ))}
        </div>
      </div>
      <div className="wrap" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap', padding: '22px 16px 34px', borderTop: '1px solid var(--hair)', color: '#fff' }}>
        <span style={{ display: 'flex', gap: 18, alignItems: 'center' }}><Hallmark size={12} /><Word size={12} /></span>
        <span className="lbl lbl-m">© 2026 Kortix · Element 78 exploration, not live</span>
      </div>
    </footer>
  );
}
