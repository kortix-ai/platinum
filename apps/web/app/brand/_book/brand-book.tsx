'use client';

// /brand — the Platinum brand assets, and nothing else: the logo, the mark
// and app icon, color, type and the generative imagery, each with its files.
// The products, the site and the merch live on the site; this page is the
// kit. Every file comes from the geometry _kit/ draws.
//
// The wordmark is Unbounded Light, outlined (_kit/unbounded-wordmark.mjs), so the
// lockup is exact geometry everywhere. The page slides over the reveal footer.

import Plate, { exportPng } from '../_kit/plate';
import { GENERATORS, type GenId } from '../_kit/gen';
import { PtMark, Wordmark } from '../_kit/mark';
import RevealFooter from '../_kit/reveal-footer';
import Models from './models';
import Imagery from './imagery';

const B = '/brand/v2';
const VIOLET = '#8b7bff';

const NEUTRALS = [
  ['Ink', '#0b0b0d'], ['Ink 2', '#111114'], ['Hairline', '#232328'], ['Steel', '#6e6e76'], ['Platinum', '#a3a3ab'], ['Bright', '#e8e8ec'], ['Paper', '#f4f4f7'],
];
const LIGHTS = [
  ['Sandboxes', 'Ion Violet', '#8b7bff'], ['Volumes', 'Cobalt', '#3d6bff'], ['Inference', 'Phosphor', '#4dff9a'],
];

const TYPE = [
  { role: 'Headlines and text', face: 'Geist', href: 'https://fonts.google.com/specimen/Geist', sample: <span style={{ fontFamily: 'var(--font-geist)', fontSize: 34, letterSpacing: '-0.035em' }}>The cloud purpose-built for AI.</span> },
  { role: 'Labels, tabs and code', face: 'IBM Plex Mono', href: 'https://fonts.google.com/specimen/IBM+Plex+Mono', sample: <span style={{ fontFamily: 'var(--font-plex-mono)', fontSize: 16, letterSpacing: '0.06em', textTransform: 'uppercase' }}>Sandboxes 01 · Start building ›</span> },
  { role: 'Logo and readouts', face: 'Unbounded Light', href: 'https://fonts.google.com/specimen/Unbounded', sample: <span className="doto" style={{ fontSize: 40 }}>2.1 s · 0.2 s</span> },
];

const PLATES: { gen: GenId; seed: number }[] = [
  { gen: 'satellite', seed: 78 }, { gen: 'rocket', seed: 4 }, { gen: 'swarm', seed: 9 },
  { gen: 'grain', seed: 3 }, { gen: 'lattice', seed: 78 }, { gen: 'boot', seed: 400 },
];

const RULES = [
  'Use the files. The wordmark is outlined Unbounded Light: never retype it, track it or set it in another font.',
  'Clear space around the logo is at least the height of the mark on every side.',
  'Black on light surfaces, white on dark ones. No other colors, gradients, outlines or shadows.',
  'The mark is a plain, filled square with sharp corners. Never round, rotate, outline or stretch it, and never cut anything out of it.',
  'Product colors mark their product (Sandboxes violet, Volumes cobalt, Inference phosphor), one per surface.',
];

const LINKS = [['logo', 'Logo'], ['color', 'Color'], ['type', 'Type'], ['models', '3D models'], ['imagery', 'Imagery'], ['rules', 'Rules']];

function Head({ id, n, title, note }: { id: string; n: string; title: string; note?: string }) {
  return (
    <div id={id} style={{ scrollMarginTop: 72, display: 'flex', alignItems: 'baseline', gap: 16, padding: '72px 0 18px', borderBottom: '1px solid var(--hair)', marginBottom: 20 }}>
      <span className="mono" style={{ fontSize: 11, color: 'var(--mute)' }}>{n}</span>
      <h2 className="h-mono" style={{ fontSize: 26, margin: 0 }}>{title}</h2>
      {note && <span className="hud bb-note" style={{ marginLeft: 'auto', color: 'var(--mute)' }}>{note}</span>}
    </div>
  );
}

function Tile({ paper, children, h = 200 }: { paper?: boolean; children: React.ReactNode; h?: number }) {
  return (
    <div style={{ height: h, display: 'grid', placeItems: 'center', background: paper ? 'var(--paper)' : 'var(--ink)', color: paper ? 'var(--ink)' : 'var(--paper)', padding: 24, overflow: 'hidden' }}>
      {children}
    </div>
  );
}

function Files({ name, files }: { name: string; files: [string, string][] }) {
  return (
    <figcaption style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '12px 14px', borderTop: '1px solid var(--hair)' }}>
      <span style={{ fontSize: 13 }}>{name}</span>
      <span style={{ display: 'flex', gap: 6 }}>{files.map(([l, f]) => <a key={f} href={`${B}/${f}`} download className="tag">{l}</a>)}</span>
    </figcaption>
  );
}

export default function BrandBook() {
  return (
    <div className="bb book" data-type="hybrid" style={{ ['--accent' as string]: VIOLET }}>
      <div className="reveal-page">
      <header style={{ position: 'sticky', top: 0, zIndex: 20, background: 'rgba(11,11,13,.6)', backdropFilter: 'blur(14px) saturate(140%)', WebkitBackdropFilter: 'blur(14px) saturate(140%)' }}>
        <div className="wrap" style={{ display: 'flex', alignItems: 'center', gap: 24, height: 56 }}>
          <a href="/brand" style={{ color: 'var(--paper)' }}><Wordmark size={12} /></a>
          <nav className="bb-links" style={{ display: 'flex', gap: 20, marginLeft: 'auto' }}>
            {LINKS.map(([id, l]) => <a key={id} href={`#${id}`} className="navlink">{l}</a>)}
          </nav>
          <a href={`${B}/platinum-brand-v2.zip`} download className="btn btn-solid">Download all <span className="chev">↓</span></a>
        </div>
        <style>{`@media (max-width: 760px){ .bb .bb-links, .bb .bb-note{display:none!important} .bb header .btn{margin-left:auto} }`}</style>
      </header>

      <main className="wrap" style={{ paddingBottom: 120 }}>
        <section style={{ padding: '72px 0 8px', maxWidth: 760 }}>
          <div className="hud" style={{ marginBottom: 18 }}>Brand assets</div>
          <h1 className="h-mono" style={{ fontSize: 'clamp(34px, 5vw, 56px)', margin: 0 }}>The Platinum brand.</h1>
          <p className="lede" style={{ marginTop: 16 }}>The logo, the mark, color, type and imagery, with every file. Use them as they are.</p>
        </section>

        <Head id="logo" n="01" title="Logo" note="Mark + wordmark" />
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 380px), 1fr))' }}>
          <figure style={{ margin: 0 }}><Tile paper><Wordmark size={30} /></Tile><Files name="Logo, black" files={[['SVG', 'platinum-wordmark-black.svg'], ['PNG', 'platinum-wordmark-black-2400.png']]} /></figure>
          <figure style={{ margin: 0 }}><Tile><Wordmark size={30} /></Tile><Files name="Logo, white" files={[['SVG', 'platinum-wordmark-white.svg'], ['PNG', 'platinum-wordmark-white-2400.png']]} /></figure>
        </div>
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', borderTop: 0 }}>
          <figure style={{ margin: 0 }}><Tile paper><PtMark size={96} /></Tile><Files name="Mark, black" files={[['SVG', 'platinum-mark-black.svg'], ['PNG', 'platinum-mark-black-1024.png']]} /></figure>
          <figure style={{ margin: 0 }}><Tile><PtMark size={96} /></Tile><Files name="Mark, white" files={[['SVG', 'platinum-mark-white.svg'], ['PNG', 'platinum-mark-white-1024.png']]} /></figure>
          <figure style={{ margin: 0 }}><Tile paper><span style={{ display: 'grid', placeItems: 'center', width: 96, height: 96, background: '#0b0b0d', color: '#f4f4f7' }}><PtMark size={56} /></span></Tile><Files name="App icon, dark" files={[['SVG', 'platinum-app-icon-dark.svg'], ['PNG', 'platinum-app-icon-dark-1024.png']]} /></figure>
          <figure style={{ margin: 0 }}><Tile><span style={{ display: 'grid', placeItems: 'center', width: 96, height: 96, background: '#f4f4f7', color: '#0b0b0d' }}><PtMark size={56} /></span></Tile><Files name="App icon, light" files={[['SVG', 'platinum-app-icon-light.svg'], ['PNG', 'platinum-app-icon-light-1024.png']]} /></figure>
        </div>
        <p style={{ fontSize: 13, color: 'var(--dim)', margin: '14px 0 0', maxWidth: 640, lineHeight: 1.6 }}>
          The mark is a plain, filled square: the smallest unit of compute, one sandbox. It sits beside the wordmark, centred on its
          cap height, and stands alone wherever there is no room for the name.
        </p>

        <Head id="color" n="02" title="Color" note="Neutrals + one light per product" />
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 140px), 1fr))' }}>
          {NEUTRALS.map(([n, h]) => (
            <div key={n}>
              <div className="swatch" style={{ background: h }} />
              <div style={{ padding: '10px 12px' }}>
                <div style={{ fontSize: 13 }}>{n}</div>
                <div className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>{h}</div>
              </div>
            </div>
          ))}
        </div>
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', borderTop: 0 }}>
          {LIGHTS.map(([p, n, h]) => (
            <div key={p} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
              <span style={{ width: 40, height: 40, background: h, flexShrink: 0 }} />
              <span><span style={{ fontSize: 13, display: 'block' }}>{p} · {n}</span><span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>{h}</span></span>
            </div>
          ))}
        </div>

        <Head id="type" n="03" title="Type" note="All free on Google Fonts" />
        <div className="cells" style={{ gridTemplateColumns: '1fr' }}>
          {TYPE.map((t) => (
            <div key={t.face} className="bb-type-row" style={{ display: 'grid', gridTemplateColumns: '220px 1fr auto', gap: 24, alignItems: 'center', padding: 24 }}>
              <div>
                <div className="hud" style={{ color: 'var(--mute)' }}>{t.role}</div>
                <div style={{ fontSize: 15, marginTop: 6 }}>{t.face}</div>
              </div>
              <div style={{ color: 'var(--paper)', overflow: 'hidden', whiteSpace: 'nowrap' }}>{t.sample}</div>
              <a href={t.href} target="_blank" rel="noreferrer" className="tag">Get font ↗</a>
            </div>
          ))}
        </div>
        <style>{`@media (max-width: 760px){ .bb .bb-type-row{grid-template-columns:1fr!important; gap:12px!important} }`}</style>

        <Models n="04" />
        <Imagery n="05" />

        <Head id="rules" n="06" title="Rules" />
        <ul style={{ listStyle: 'none', padding: 0, margin: 0, maxWidth: 820 }}>
          {RULES.map((r) => (
            <li key={r} style={{ display: 'flex', gap: 14, padding: '12px 0', borderBottom: '1px solid var(--hair)', fontSize: 14, lineHeight: 1.55, color: 'var(--fg)' }}>
              <span aria-hidden style={{ width: 6, height: 6, marginTop: 8, background: 'var(--dim)', flexShrink: 0 }} />{r}
            </li>
          ))}
        </ul>
      </main>

      </div>
      <RevealFooter accent={VIOLET} />
    </div>
  );
}
