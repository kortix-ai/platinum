// /brand/explorations — the direction boards side by side, studio-deck style:
// each board is a complete mini identity (logo, type, accents, imagery,
// homepage, applications). Orbital Lab leads; the two earlier concepts are
// listed for comparison.

import type { Metadata } from 'next';
import Plate from '../_kit/plate';
import { Wordmark } from '../_kit/mark';
import type { GenId } from '../_kit/gen';

export const metadata: Metadata = {
  title: 'Brand explorations',
  description: 'Five brand directions for Platinum, side by side.',
  robots: { index: false },
};

type Dir = { slug: string; href: string; n: string; name: string; idea: string; type: string; accents: string[]; gen: GenId; seed: number; lead?: boolean; tag?: string };

const DIRS: Dir[] = [
  { slug: 'orbital-lab', href: '/brand/explorations/orbital-lab', n: '01', name: 'Orbital Lab', lead: true, tag: 'Lead', idea: 'A research lab in orbit: numbered plates, big cover titles and a multi-accent system, drawn from the compute unit, the launch and the swarm.', type: 'Drawn wordmark · Inter Tight · JetBrains Mono · Doto', accents: ['#4dff9a', '#3d6bff', '#ff5b35', '#8b7bff'], gen: 'satellite', seed: 78 },
  { slug: 'element-78', href: '/brand/explorations/element-78', n: '02', name: 'Element 78', idea: 'Platinum as a specimen of its metal: periodic tiles, assay labels, lattices, hallmarks.', type: 'Unbounded Light · IBM Plex Mono · IBM Plex Sans', accents: ['#ff5b35', '#3d6bff', '#c6ff3d', '#e8e8ec'], gen: 'lattice', seed: 78 },
  { slug: 'ground-control', href: '/brand/explorations/ground-control', n: '03', name: 'Ground Control', idea: 'A space program run from a standards manual: paper, Swiss grid, patches, countdowns.', type: 'Syncopate · Space Grotesk · Space Mono', accents: ['#ff4f00', '#1f4bff', '#0b0b0d'], gen: 'rocket', seed: 4 },
  { slug: 'cold-chrome', href: '/brand/explorations/cold-chrome', n: '04', name: 'Cold Chrome', idea: 'The precious metal itself: brushed platinum, stamped ingots, electric cobalt.', type: 'Geist · Geist Mono · drawn wordmark', accents: ['#2b5bff', '#d9d9de', '#0b0b0d'], gen: 'contour', seed: 12 },
  { slug: 'phosphor', href: '/brand/explorations/phosphor', n: '05', name: 'Phosphor', idea: 'The terminal at mission control: CRT glow, ASCII satellites, oscilloscopes, split-flaps.', type: 'Display mono · Kode Mono · JetBrains Mono', accents: ['#4dff9a', '#ffb000', '#ff3df0'], gen: 'boot', seed: 400 },
];

const EARLIER: Dir[] = [
  { slug: 'lab', href: '/brand/concepts/lab', n: 'A', name: 'Lab concept', tag: 'Prime-inspired · WIP', idea: 'The first pass: the full research-lab homepage and blog.', type: 'JetBrains Mono · Inter', accents: ['#8b7bff', '#4dff9a', '#3d6bff', '#ff5b35'], gen: 'lattice', seed: 7 },
  { slug: 'native', href: '/brand/site', n: 'B', name: 'Platinum-native', tag: 'Live skeleton', idea: 'platinum.dev’s own split pane, upgraded: the satellite journey, underline tabs, violet grain.', type: 'Drawn wordmark · JetBrains Mono · Doto', accents: ['#8b7bff'], gen: 'grain', seed: 3 },
];

function Card({ d, big }: { d: Dir; big?: boolean }) {
  return (
    <a href={d.href} style={{ display: 'flex', flexDirection: 'column' }}>
      <div className="plate" style={{ aspectRatio: big ? '21 / 8' : '16 / 10' }}>
        <Plate gen={d.gen} seed={d.seed} accent={d.accents[0]} />
        <span className="hud" style={{ position: 'absolute', top: 14, left: 16, zIndex: 2, color: 'var(--paper)' }}>{d.n}</span>
        {d.tag && <span className="tag" style={{ position: 'absolute', top: 12, right: 14, zIndex: 2, color: d.lead ? 'var(--ink)' : undefined, background: d.lead ? 'var(--paper)' : undefined }}>{d.tag}</span>}
      </div>
      <div style={{ padding: '18px 20px 22px', display: 'grid', gap: 10 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}>
          <span className="mono" style={{ fontSize: big ? 26 : 19, color: 'var(--paper)' }}>{d.name}</span>
          <span style={{ display: 'flex', gap: 4 }}>{d.accents.map((a) => <span key={a} style={{ width: 12, height: 12, background: a, border: '1px solid var(--hair-2)' }} />)}</span>
        </div>
        <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55, color: 'var(--dim)', maxWidth: 640 }}>{d.idea}</p>
        <span className="hud" style={{ color: 'var(--mute)' }}>{d.type}</span>
      </div>
    </a>
  );
}

function Links({ d }: { d: Dir }) {
  const isDir = d.href.startsWith('/brand/explorations/');
  const links = isDir
    ? [['Board', d.href], ['Homepage', `${d.href}/site`], ['Blog', `${d.href}/blog`]]
    : [['Homepage', d.href], ['Blog', `${d.href}/blog`]];
  return (
    <div style={{ display: 'flex', gap: 18, padding: '0 20px 20px', marginTop: -6 }}>
      {links.map(([l, h]) => <a key={l} href={h} className="cta-quiet">{l} <span aria-hidden>→</span></a>)}
    </div>
  );
}

export default function Explorations() {
  return (
    <div className="bb">
      <header style={{ borderBottom: '1px solid var(--hair)' }}>
        <div className="wrap" style={{ display: 'flex', alignItems: 'center', height: 56, gap: 20 }}>
          <a href="/brand" style={{ color: 'var(--paper)' }}><Wordmark size={12} suffix="brand" /></a>
          <span className="hud" style={{ marginLeft: 'auto' }}>Explorations · October 2026</span>
        </div>
      </header>
      <main className="wrap" style={{ paddingTop: 64, paddingBottom: 120 }}>
        <div className="hud" style={{ paddingBottom: 14, borderBottom: '1px solid var(--hair)' }}>Five directions</div>
        <h1 className="h-mono" style={{ fontSize: 'clamp(34px, 5vw, 64px)', margin: '36px 0 16px' }}>Five ways Platinum could look.</h1>
        <p className="lede" style={{ marginBottom: 48 }}>
          Each board is a complete identity: logo, type, accents, imagery, a homepage and its applications. Orbital Lab leads. The two
          earlier concepts stay below for comparison.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))', gap: 20 }}>
          {DIRS.map((d, i) => <div key={d.slug} className="card" style={{ gridColumn: i === 0 ? '1 / -1' : undefined, border: 0 }}><Card d={d} big={i === 0} /><Links d={d} /></div>)}
        </div>
        <div className="hud" style={{ margin: '72px 0 20px', paddingBottom: 14, borderBottom: '1px solid var(--hair)' }}>Earlier concepts</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))', gap: 20 }}>
          {EARLIER.map((d) => <div key={d.slug} className="card" style={{ border: 0 }}><Card d={d} /><Links d={d} /></div>)}
        </div>
      </main>
    </div>
  );
}
