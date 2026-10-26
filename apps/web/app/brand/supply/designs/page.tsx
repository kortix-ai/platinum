'use client';

// /brand/supply/designs — every design in one catalog, for choosing: grouped
// by concept (not by drop), each card the garment mockup beside its flat
// print, filterable by garment and colourway. Every card opens its product
// page. Images render only once a card scrolls into view, so the page stays
// light with dozens of designs.

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { PRODUCTS, usd, type Product } from '../products';
import { ProductImage } from '../mockups';

type Garment = 'tee' | 'hoodie' | 'zip' | 'poster' | 'stickers' | 'cap';
const GARMENTS: [Garment, string][] = [['tee', 'Tees'], ['hoodie', 'Hoodies'], ['zip', 'Zip hoodies'], ['poster', 'Posters'], ['stickers', 'Stickers'], ['cap', 'Caps']];

function garment(p: Product): Garment {
  if (p.kind === 'hoodie' && p.views.some((v) => 'photo' in v && v.photo.src.includes('hoodie-zip'))) return 'zip';
  return p.kind;
}

/** The concept a design belongs to; the first line in each group's order. */
const LEGACY: Record<string, string> = {
  'ai-agent-cloud-tee': 'The AI Agent Cloud', 'reveal-hoodie': 'Reveal',
  'compute-unit-hoodie': 'Sandbox Program', 'sandbox-program-tee': 'Sandbox Program', 'scale-tee': 'Sandbox Program',
  'swarm-tee': 'Sandbox Program', 'platinum-cap': 'Sandbox Program', 'mission-stickers': 'Sandbox Program',
};
function concept(p: Product) {
  if (LEGACY[p.slug]) return LEGACY[p.slug];
  if (p.line?.name && p.line.name !== 'Sandboxes') return p.line.name;
  if (p.slug.startsWith('platinum-dev')) return 'Platinum Dev';
  return 'Other';
}
const ORDER = ['Platinum Dev', 'Platinum Dev · Collect 16', 'Sixteen Futures', 'Agent Lab', 'Fork Bomb', 'Specimen Sheet', 'Zero Retention',
  'Lifecycle World Tour', 'Changelog', 'Status Page', 'Model Card', 'The Bill', 'Kernel Panic', 'The AI Agent Cloud', 'Reveal', 'Sandbox Program', 'Other'];

/** Mounts its children once the box comes within a screen of the viewport. */
function WhenVisible({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || on) return;
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { setOn(true); io.disconnect(); } }, { rootMargin: '800px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [on]);
  return <div ref={ref} style={{ position: 'absolute', inset: 0 }}>{on && children}</div>;
}

function Card({ p }: { p: Product }) {
  const mock = p.tile ?? p.views[0].id;
  // the flat print beside the mockup; else the product's next view
  const flat = p.views.find((v) => 'flat' in v && v.id !== mock) ?? p.views.find((v) => v.id !== mock);
  return (
    <Link href={`/brand/supply/${p.slug}`} className="ds-card" data-testid="design-card">
      <div className="ds-pair" data-two={flat ? 1 : 0}>
        <div className="ds-img"><WhenVisible><ProductImage slug={p.slug} viewId={mock} /></WhenVisible></div>
        {flat && <div className="ds-img"><WhenVisible><ProductImage slug={p.slug} viewId={flat.id} /></WhenVisible></div>}
      </div>
      <div className="ds-meta">
        <span className="ds-name">{p.name}</span>
        <span className="ds-sub">{p.colorway} · {usd(p.price)}</span>
      </div>
    </Link>
  );
}

export default function Designs() {
  const [g, setG] = useState<Garment | null>(null);
  const [c, setC] = useState<string | null>(null);
  // colourways of the garments only (posters and stickers list a format there)
  const colorways = useMemo(() => [...new Set(PRODUCTS.filter((p) => p.kind === 'tee' || p.kind === 'hoodie' || p.kind === 'cap').map((p) => p.colorway))].sort(), []);
  const shown = PRODUCTS.filter((p) => (!g || garment(p) === g) && (!c || p.colorway === c));
  const groups = ORDER.map((name) => [name, shown.filter((p) => concept(p) === name)] as const).filter(([, ps]) => ps.length);

  return (
    <main className="ds">
      <header className="ds-head">
        <Link href="/brand/supply" className="ds-back">← Shop</Link>
        <h1 className="ds-h">Every design.</h1>
        <p className="ds-lede">{PRODUCTS.length} pieces in {groups.length} concepts, every one sold out. Grouped by idea, not by drop. Open any card for its gallery and print files.</p>
        <div className="ds-chips" role="group" aria-label="Garment">
          <button type="button" data-on={g === null ? 1 : 0} onClick={() => setG(null)}>All</button>
          {GARMENTS.map(([id, l]) => {
            const n = PRODUCTS.filter((p) => garment(p) === id).length;
            return n ? <button key={id} type="button" data-on={g === id ? 1 : 0} onClick={() => setG(g === id ? null : id)}>{l} <i>{n}</i></button> : null;
          })}
        </div>
        <div className="ds-chips" role="group" aria-label="Colourway">
          <button type="button" data-on={c === null ? 1 : 0} onClick={() => setC(null)}>Any colour</button>
          {colorways.map((cw) => <button key={cw} type="button" data-on={c === cw ? 1 : 0} onClick={() => setC(c === cw ? null : cw)}>{cw}</button>)}
        </div>
        <nav className="ds-toc" aria-label="Concepts">
          {groups.map(([name, ps]) => <a key={name} href={`#${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}>{name} <i>{ps.length}</i></a>)}
        </nav>
      </header>

      {groups.map(([name, ps]) => (
        <section key={name} id={name.toLowerCase().replace(/[^a-z0-9]+/g, '-')} className="ds-group">
          <h2 className="ds-gh">{name} <i>{ps.length}</i></h2>
          <div className="ds-grid">{ps.map((p) => <Card key={p.slug} p={p} />)}</div>
        </section>
      ))}
      {!groups.length && <p className="ds-lede">Nothing matches. <button type="button" className="ds-reset" onClick={() => { setG(null); setC(null); }}>Clear filters</button></p>}
      <style>{CSS}</style>
    </main>
  );
}

const CSS = `
.bb .ds { max-width: 1400px; margin: 0 auto; padding: 32px clamp(16px, 4vw, 48px) 96px; }
.bb .ds-head { display: grid; gap: 14px; padding-bottom: 28px; border-bottom: 1px solid var(--hair); }
.bb .ds-back { font: 400 12px var(--mono); color: var(--dim); }
.bb .ds-h { margin: 6px 0 0; font: 400 clamp(30px, 4vw, 44px) var(--display, var(--sans)); letter-spacing: -0.03em; color: var(--paper); }
.bb .ds-lede { margin: 0; max-width: 60ch; font-size: 15px; line-height: 1.55; color: var(--dim); }
.bb .ds-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.bb .ds-chips button, .bb .ds-reset { height: 30px; padding: 0 12px; background: transparent; border: 1px solid var(--hair); color: var(--fg); font: 400 12px var(--mono); cursor: pointer; }
.bb .ds-chips button i, .bb .ds-toc i, .bb .ds-gh i { font-style: normal; color: var(--mute); margin-left: 4px; }
.bb .ds-chips button[data-on='1'] { background: var(--paper); color: var(--ink); border-color: var(--paper); }
.bb .ds-chips button[data-on='1'] i { color: var(--ink); opacity: .6; }
.bb .ds-toc { display: flex; flex-wrap: wrap; gap: 6px 18px; font: 400 12px var(--mono); }
.bb .ds-toc a { color: var(--dim); }
.bb .ds-toc a:hover { color: var(--paper); }
.bb .ds-group { padding-top: 44px; scroll-margin-top: 16px; }
.bb .ds-gh { margin: 0 0 16px; font: 400 20px var(--display, var(--sans)); letter-spacing: -0.02em; color: var(--paper); }
.bb .ds-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap: 20px; }
.bb .ds-card { display: grid; gap: 10px; color: inherit; }
.bb .ds-pair { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
.bb .ds-pair[data-two='0'] { grid-template-columns: 1fr; }
.bb .ds-img { position: relative; aspect-ratio: 1; overflow: hidden; background: #e0e0dd; }
.bb .ds-pair[data-two='0'] .ds-img { aspect-ratio: 2 / 1; }
.bb .ds-card:hover .ds-img { outline: 1px solid var(--paper); outline-offset: -1px; }
.bb .ds-meta { display: flex; justify-content: space-between; gap: 12px; font: 400 12px var(--mono); }
.bb .ds-name { color: var(--paper); }
.bb .ds-sub { color: var(--mute); white-space: nowrap; }
`;
