'use client';

// Phosphor's site chrome on the shared skeleton: a teletext announcement
// bar, a header with numbered tabs, and a dense footer. Plus the cover card
// (a plate in glyphs with a big title) used by the homepage log and the blog.

import { AsciiPlate } from './ascii';
import { CellWord, Clock, CursorMark } from './bits';
import { G, PHOSPHOR, type Post } from './_data';

const BASE = '/brand/explorations/phosphor';

export function Announce() {
  return (
    <div className="pix" style={{ display: 'flex', alignItems: 'center', gap: 16, height: 26, padding: '0 16px', background: G, color: 'var(--tube)', whiteSpace: 'nowrap', overflow: 'hidden' }}>
      <span>P100</span>
      <span style={{ margin: '0 auto' }}>Inference · one OpenAI-compatible API, next to your sandboxes ↗</span>
      <span className="ph-hide-sm">Exploration · Phosphor</span>
    </div>
  );
}

const TABS = [['Sandboxes', '01', '#sandboxes'], ['Volumes', '02', '#volumes'], ['Inference', '03', '#inference'], ['Log', '04', `${BASE}/blog`]];

export function Header({ on }: { on?: string }) {
  return (
    <header style={{ position: 'sticky', top: 0, zIndex: 30, background: 'rgba(5,7,6,.94)', backdropFilter: 'blur(6px)', borderBottom: '1px solid var(--grat-2)' }}>
      <div className="wrap" style={{ display: 'flex', alignItems: 'center', gap: 22, height: 58 }}>
        <a href={`${BASE}/site`} style={{ display: 'flex', alignItems: 'center', gap: 10 }} aria-label="Platinum">
          <CursorMark size={16} color={G} blink /><CellWord cell={2.6} color="var(--hot)" />
        </a>
        <nav className="ph-tabs" style={{ display: 'flex', gap: 3, marginLeft: 12 }}>
          {TABS.map(([l, n, href]) => (
            <a key={l} href={href} style={{ display: 'flex', alignItems: 'center', gap: 22, height: 28, padding: '0 8px', border: `1px solid ${on === l ? G : 'var(--grat-2)'}`, background: on === l ? 'rgba(77,255,136,.08)' : 'var(--glass)', fontSize: 12, letterSpacing: '0.06em', textTransform: 'uppercase', color: on === l ? G : 'var(--text)' }}>
              {l}<span className="pix" style={{ color: on === l ? G : 'var(--dim)' }}>{n}</span>
            </a>
          ))}
        </nav>
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 18 }}>
          <nav className="ph-links" style={{ display: 'flex', gap: 18 }}>
            {['Docs', 'Pricing'].map((l) => <a key={l} href={l === 'Docs' ? '/docs' : '/#pricing'} className="lbl" style={{ color: 'var(--text)' }}>{l}</a>)}
          </nav>
          <a href="/dashboard" className="btn ph-hide-sm" style={{ height: 28, ['--c' as string]: G }}>Sign in</a>
          <a href="/dashboard" className="btn btn-fill" style={{ height: 28, ['--c' as string]: G }}>Start building ›</a>
        </div>
      </div>
      <style>{`@media (max-width: 1080px){ .ph .ph-tabs{display:none!important} } @media (max-width: 720px){ .ph .ph-links, .ph .ph-hide-sm{display:none!important} }`}</style>
    </header>
  );
}

const COLS: [string, [string, string][]][] = [
  ['Platform', [['Sandboxes', '#sandboxes'], ['Volumes', '#volumes'], ['Inference', '#inference'], ['Agent swarms', '#swarms']]],
  ['Build', [['Docs', '/docs'], ['CLI', '/docs'], ['TypeScript SDK', '/docs'], ['Python SDK', '/docs']]],
  ['Company', [['Log', `${BASE}/blog`], ['Brand', '/brand'], ['Contact', '/contact'], ['Pricing', '/#pricing']]],
  ['Legal', [['Terms', '/terms'], ['Privacy', '/privacy']]],
];

export function Footer() {
  return (
    <footer style={{ marginTop: 120, borderTop: '1px solid var(--grat-2)', background: 'var(--glass)' }}>
      <div className="wrap ph-foot" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 40, padding: '64px 16px 28px' }}>
        <div style={{ display: 'grid', gap: 26, alignContent: 'start' }}>
          <div className="disp" style={{ fontSize: 'clamp(28px, 4vw, 54px)', color: 'var(--grat-2)', fontVariationSettings: '"SCAN" 80', lineHeight: 1.1 }}>Isolation,<br />by design.</div>
          <div style={{ display: 'flex', gap: 6 }}>
            <a href="/dashboard" className="btn btn-fill" style={{ ['--c' as string]: G }}>Start building ›</a>
            <a href="/contact" className="btn" style={{ ['--c' as string]: G }}>Book a call</a>
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 24 }}>
          {COLS.map(([h, ls]) => (
            <div key={h}>
              <div className="pix" style={{ color: 'var(--dim)', marginBottom: 12 }}>{h}</div>
              {ls.map(([l, href]) => <a key={l} href={href} style={{ display: 'block', fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.06em', padding: '4px 0' }}>{l}</a>)}
            </div>
          ))}
        </div>
      </div>
      <div className="wrap" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, padding: '14px 16px 26px', borderTop: '1px solid var(--grat-2)' }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}><CursorMark size={12} color={G} /><span className="pix" style={{ color: 'var(--dim)' }}>© 2026 Kortix · Platinum</span></span>
        <span className="pix" style={{ color: 'var(--dim)' }}>All systems · <Clock /> UTC</span>
      </div>
      <style>{`@media (max-width: 860px){ .ph .ph-foot{grid-template-columns:1fr!important} }`}</style>
    </footer>
  );
}

/** A log cover: a plate in glyphs, the title big and centred, meta beneath. */
export function CoverCard({ p, big, still = true }: { p: Post; big?: boolean; still?: boolean }) {
  const c = PHOSPHOR[p.product];
  return (
    <article style={{ background: 'var(--tube)', display: 'flex', flexDirection: 'column' }}>
      <AsciiPlate gen={p.gen} seed={p.seed} color={c} cell={big ? 10 : 8} animate={!still} gain={0.7} style={{ aspectRatio: '16 / 9' }}>
        <div style={{ position: 'absolute', inset: 0, zIndex: 4, background: 'radial-gradient(ellipse at center, rgba(5,7,6,.78) 0%, rgba(5,7,6,.25) 62%, rgba(5,7,6,0) 100%)' }} />
        <div className="disp" style={{ position: 'absolute', inset: 0, zIndex: 5, display: 'grid', placeItems: 'center', textAlign: 'center', whiteSpace: 'pre-line', padding: 16, fontSize: big ? 'clamp(22px, 3vw, 40px)' : 'clamp(16px, 1.8vw, 24px)', color: 'var(--hot)', textShadow: `0 0 12px ${c}, 0 0 2px ${c}` }}>
          {p.cover}
        </div>
        <span className="pix" style={{ position: 'absolute', left: 12, bottom: 10, zIndex: 5, color: c }}>{p.from}</span>
      </AsciiPlate>
      <div style={{ padding: '14px 16px 20px', borderTop: '1px solid var(--grat-2)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span className="pix" style={{ color: c, border: `1px solid ${c}`, padding: '2px 6px' }}>{p.product}</span>
          <span className="pix" style={{ color: 'var(--dim)' }}>{p.date}</span>
        </div>
        <div style={{ fontSize: big ? 17 : 14, marginTop: 12, lineHeight: 1.45, color: 'var(--hot)' }}>{p.title}</div>
      </div>
    </article>
  );
}
