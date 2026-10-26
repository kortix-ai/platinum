'use client';

// The Phosphor direction board: eight slides, studio-deck style. Every
// picture is a Platinum plate re-set in phosphor glyphs (ascii.tsx); every
// artifact uses exactly one phosphor.

import { AsciiPlate, RAMP_BLOCK, RAMP_DOTS, Scope } from './ascii';
import { CellWord, Clock, CursorMark, SplitFlap, Typed } from './bits';
import type { GenId } from '../../_kit/gen';
import { Merch } from './merch';

const G = '#4dff88', A = '#ffb02e', I = '#9fe8ff';

const SLIDES = ['Direction', 'Logo', 'Type', 'Colour', 'Imagery', 'Homepage', 'Applications', 'Merch', 'Rationale'];

function Slide({ n, id, title, right, children, c = G }: { n: number; id: string; title: string; right?: React.ReactNode; children: React.ReactNode; c?: string }) {
  return (
    <section id={id} className="slide wrap" style={{ ['--c' as string]: c }}>
      <div className="slide-head">
        <span className="n">{String(n).padStart(2, '0')} / {String(SLIDES.length).padStart(2, '0')}</span>
        <h2>{title}</h2>
        <span className="r lbl">{right}</span>
      </div>
      {children}
    </section>
  );
}

function Top() {
  return (
    <header style={{ position: 'sticky', top: 0, zIndex: 30, background: 'rgba(5,7,6,.92)', backdropFilter: 'blur(6px)', borderBottom: '1px solid var(--grat-2)' }}>
      <div className="wrap" style={{ display: 'flex', alignItems: 'center', gap: 20, height: 48 }}>
        <a href="/brand" className="lbl">← Brand</a>
        <span className="pix glow" style={{ ['--c' as string]: G }}>Phosphor</span>
        <nav className="ph-nav" style={{ display: 'flex', gap: 14, marginLeft: 'auto' }}>
          {SLIDES.map((s, i) => <a key={s} href={`#s${i + 1}`} className="pix" style={{ color: 'var(--dim)' }}>{String(i + 1).padStart(2, '0')} {s}</a>)}
        </nav>
        <a href="/brand/explorations/phosphor/site" className="lbl" style={{ marginLeft: 'auto', color: G }}>Site ↗</a>
        <a href="/brand/explorations/phosphor/blog" className="lbl" style={{ color: G }}>Log ↗</a>
        <span className="lbl ph-clock"><Clock /> UTC</span>
      </div>
      <style>{`@media (max-width: 1180px){ .ph .ph-nav{display:none!important} } @media (max-width: 560px){ .ph .ph-clock{display:none} }`}</style>
    </header>
  );
}

function Title() {
  return (
    <section id="s1" className="wrap" style={{ paddingTop: 40, ['--c' as string]: G }}>
      <div className="ph-hero" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 5fr) minmax(0, 7fr)', gap: 1, background: 'var(--grat-2)', border: '1px solid var(--grat-2)', minHeight: 'min(82vh, 760px)' }}>
        <div style={{ background: 'var(--tube)', padding: 'clamp(24px, 4vw, 48px)', display: 'flex', flexDirection: 'column' }}>
          <div className="lbl">Brand exploration · 01 / 09</div>
          <div style={{ marginTop: 'auto' }}>
            <div className="disp glow" style={{ fontSize: 'clamp(30px, 4vw, 60px)', fontVariationSettings: '"SCAN" 40, "BLED" 20', whiteSpace: 'nowrap' }}>Phosphor</div>
            <p className="lede" style={{ marginTop: 22, fontSize: 18 }}>
              Platinum as the terminal at mission control. Every sandbox is a lit cell; every picture is drawn in glyphs,
              in one phosphor at a time.
            </p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 34 }}>
              <CursorMark size={22} color={G} blink />
              <CellWord cell={4} color="var(--hot)" />
            </div>
          </div>
        </div>
        <AsciiPlate gen="satellite" seed={78} color={G} cell={11} style={{ minHeight: 420 }}>
          <div className="lbl" style={{ position: 'absolute', top: 18, left: 20, zIndex: 4, color: G }}>CH1 · PCU-1 · Compute unit</div>
          <div className="lbl" style={{ position: 'absolute', top: 18, right: 20, zIndex: 4, textAlign: 'right' }}>Scale<br /><span className="disp hot" style={{ fontSize: 18 }}>1.0 M</span></div>
          <div style={{ position: 'absolute', left: 20, bottom: 18, zIndex: 4 }}><SplitFlap width={16} size={18} targets={['COLD START 400MS', 'OWN KERNEL', 'BILLED PER SECOND', 'SNAPSHOT AND FORK']} /></div>
        </AsciiPlate>
      </div>
      <style>{`@media (max-width: 900px){ .ph .ph-hero{grid-template-columns:1fr!important} }`}</style>
    </section>
  );
}

function Logo() {
  const tile = (bg: string, child: React.ReactNode, label: string, minH = 220) => (
    <div style={{ background: bg, display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 1, minHeight: minH, display: 'grid', placeItems: 'center', padding: 24 }}>{child}</div>
      <div className="lbl" style={{ padding: '10px 14px', borderTop: '1px solid var(--grat-2)', background: 'var(--tube)' }}>{label}</div>
    </div>
  );
  return (
    <Slide n={2} id="s2" title="Logo" right="The square is a lit cell">
      <h3 className="title">PLATINUM built from lit cells, <span className="soft">and the square as the cursor that ends it.</span></h3>
      <p className="lede" style={{ marginBottom: 32 }}>A 5×7 character grid, the native unit of every terminal. The A has no crossbar: its counter holds one lit cell, the atom. The mark keeps v2&apos;s face-centred square and becomes the block cursor, blinking when something is live.</p>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))' }}>
        {tile('var(--tube)', <span className="bloom" style={{ display: 'flex', alignItems: 'center', gap: 18, ['--c' as string]: G }}><CursorMark size={40} color={G} blink /><CellWord cell={7} color={G} /></span>, 'Primary · phosphor on tube', 280)}
        {tile('#e7eee9', <span style={{ display: 'flex', alignItems: 'center', gap: 18 }}><CursorMark size={40} color="#050706" /><CellWord cell={7} color="#050706" /></span>, 'Print · tube on paper', 280)}
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', borderTop: 0 }}>
        {tile('var(--tube)', <span style={{ display: 'flex', alignItems: 'center', gap: 14, color: 'var(--hot)' }}><CursorMark size={22} color="var(--hot)" /><span className="disp" style={{ fontSize: 24 }}>Platinum</span></span>, 'Alt A · Sixtyfour, typeset')}
        {tile('var(--tube)', <span style={{ display: 'flex', alignItems: 'center', gap: 12, color: 'var(--hot)' }}><CursorMark size={22} color="var(--hot)" /><span style={{ fontFamily: 'var(--font-vt)', fontSize: 46, letterSpacing: '0.08em', lineHeight: 1 }}>PLATINUM</span></span>, 'Alt B · VT323, set wide')}
        {tile('var(--tube)', <span style={{ display: 'flex', alignItems: 'center', gap: 12, color: 'var(--hot)' }}><CursorMark size={20} color="var(--hot)" /><span style={{ fontFamily: 'var(--font-silk)', fontSize: 26, letterSpacing: '0.04em' }}>PLATINUM</span></span>, 'Alt C · Silkscreen')}
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', borderTop: 0 }}>
        {tile('var(--tube)', (
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 26 }}>
            {[72, 40, 24, 16].map((s) => <div key={s} style={{ textAlign: 'center' }}><CursorMark size={s} color={G} /><div className="pix" style={{ color: 'var(--dim)', marginTop: 8 }}>{s}</div></div>)}
          </div>
        ), 'Mark · the cursor cell')}
        {tile('var(--tube)', (
          <div style={{ display: 'grid', gap: 14 }}>
            {[['sandboxes', G], ['volumes', A], ['inference', I]].map(([s, c]) => (
              <span key={s} style={{ display: 'flex', alignItems: 'center', gap: 10, color: c }}>
                <CursorMark size={14} color={c} /><CellWord cell={2.2} color={c} /><span style={{ fontSize: 15, letterSpacing: '0.04em' }}>/{s}</span>
              </span>
            ))}
          </div>
        ), 'Products · one phosphor each')}
        {tile('var(--tube)', (
          <div className="hot" style={{ fontSize: 15, lineHeight: 1.9, ['--c' as string]: G }}>
            <div><span style={{ color: G }}>$</span> pt sandbox create -t pt-base<span className="blink" style={{ display: 'inline-block', width: 9, height: 16, background: G, marginLeft: 4, verticalAlign: -2 }} /></div>
            <div style={{ color: 'var(--dim)' }}>the mark, in its natural habitat</div>
          </div>
        ), 'In use · the live cursor')}
      </div>
    </Slide>
  );
}

function Type() {
  return (
    <Slide n={3} id="s3" title="Typography" right="Sixtyfour · IBM Plex Mono · Silkscreen">
      <h3 className="title">One loud face, one quiet one, <span className="soft">one for the fine print on the bezel.</span></h3>
      <div className="grid" style={{ gridTemplateColumns: '1fr' }}>
        <div className="cell-pad" style={{ display: 'grid', gap: 18 }}>
          <div className="lbl">Display · Sixtyfour (variable: SCAN, BLED)</div>
          <div className="disp glow" style={{ fontSize: 'clamp(30px, 5vw, 64px)' }}>Boot in 400 ms</div>
          <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap' }}>
            {[['SCAN 0', '"SCAN" 0'], ['SCAN 60', '"SCAN" 60'], ['SCAN −40', '"SCAN" -40'], ['BLED 60', '"BLED" 60']].map(([l, v]) => (
              <div key={l}><div className="disp hot" style={{ fontSize: 26, fontVariationSettings: v }}>Pt 78</div><div className="pix" style={{ color: 'var(--dim)', marginTop: 6 }}>{l}</div></div>
            ))}
          </div>
          <p className="lede" style={{ fontSize: 14 }}>A pixel-grid display face with real scanline and phosphor-bleed axes: we tune the CRT inside the font instead of faking it with filters. Uppercase, headlines and numbers only, never below 18 px.</p>
        </div>
        <div className="cell-pad" style={{ display: 'grid', gap: 14 }}>
          <div className="lbl">Text & interface · IBM Plex Mono 300 / 400 / 500</div>
          <div style={{ fontWeight: 300, fontSize: 'clamp(24px, 3vw, 38px)', color: 'var(--hot)', letterSpacing: '-0.02em' }}>The sandbox cloud for AI agents.</div>
          <p className="lede" style={{ margin: 0 }}>Small, powerful computers for AI agents. Each is a Cloud Hypervisor microVM with its own kernel. They boot in 400 ms, stop and resume at any time, and bill by the second.</p>
          <p className="lede" style={{ fontSize: 14, margin: 0 }}>Engineered, humane, slightly typewritten: everything people read at length. Light 300 for headlines, so the display face stays the only shout.</p>
        </div>
        <div className="cell-pad" style={{ display: 'grid', gap: 12 }}>
          <div className="lbl">Micro · Silkscreen</div>
          <div className="pix" style={{ fontSize: 12, color: 'var(--text)', display: 'flex', gap: 24, flexWrap: 'wrap' }}>
            <span>P100 Platinum ops</span><span style={{ color: G }}>CH1 running</span><span>PCU-1</span><span>UTC <Clock /></span>
          </div>
          <p className="lede" style={{ fontSize: 14, margin: 0 }}>Bezel labels, channel tags, timestamps. 10–12 px, uppercase, pixel-crisp where other fonts blur.</p>
        </div>
      </div>
    </Slide>
  );
}

const NEUTRALS = [['Tube', '#050706', 'Every background.'], ['Glass', '#0a0e0c', 'Panels, frames.'], ['Graticule', '#22312a', 'Grids, hairlines.'], ['Dim', '#6f8a7c', 'Labels, captions.'], ['Text', '#cfe8da', 'Body copy.'], ['Hot', '#f2fff7', 'The brightest cell only.']];
const PHOSPHORS = [
  { name: 'P1 Green', hex: G, gen: 'satellite' as GenId, use: 'Sandboxes, live state, the default.' },
  { name: 'P3 Amber', hex: A, gen: 'contour' as GenId, use: 'Volumes, storage, anything that persists.' },
  { name: 'P4 Ice', hex: I, gen: 'lattice' as GenId, use: 'Inference, and the metal itself: P4 is the cold white-blue tube closest to platinum.' },
];

function Colour() {
  return (
    <Slide n={4} id="s4" title="Colour" right="One phosphor per artifact">
      <h3 className="title">A black tube and three phosphors. <span className="soft">Each artifact burns one of them, never two.</span></h3>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))' }}>
        {NEUTRALS.map(([n, h, u]) => (
          <div key={n}><div className="swatch" style={{ background: h, borderBottom: '1px solid var(--grat-2)' }} /><div style={{ padding: 12 }}><div style={{ fontSize: 13, color: 'var(--hot)' }}>{n}</div><div className="lbl" style={{ marginTop: 2 }}>{h}</div><div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 6 }}>{u}</div></div></div>
        ))}
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', marginTop: 24 }}>
        {PHOSPHORS.map((p) => (
          <div key={p.name}>
            <AsciiPlate gen={p.gen} seed={9} color={p.hex} cell={9} animate={false} style={{ height: 180 }} />
            <div style={{ padding: 14, borderTop: `2px solid ${p.hex}` }}>
              <div style={{ color: p.hex, fontSize: 14 }}>{p.name}</div>
              <div className="lbl" style={{ marginTop: 2 }}>{p.hex}</div>
              <div style={{ fontSize: 13, color: 'var(--dim)', marginTop: 8, lineHeight: 1.5 }}>{p.use}</div>
            </div>
          </div>
        ))}
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', borderTop: 0 }}>
        {['Pick the phosphor by product, not by mood.', 'Brightness carries the image; colour carries the product.', 'White-hot is reserved for the single brightest cell, the cursor and the number that matters.'].map((r, i) => (
          <div key={r} className="cell-pad" style={{ fontSize: 14, lineHeight: 1.55 }}><span className="pix" style={{ color: G, marginRight: 10 }}>R{i + 1}</span>{r}</div>
        ))}
      </div>
    </Slide>
  );
}

const PLATES: { gen: GenId; c: string; name: string; scale: string; ramp?: string; gain?: number }[] = [
  { gen: 'satellite', c: G, name: 'Compute unit', scale: '1.0 m' },
  { gen: 'rocket', c: A, name: 'Launch', scale: '42 m', gain: 1.7 },
  { gen: 'swarm', c: I, name: 'Swarm', scale: '10⁴ boxes', gain: 1.7 },
  { gen: 'globe', c: G, name: 'Globe', scale: '12,742 km', ramp: RAMP_DOTS },
  { gen: 'lattice', c: I, name: 'Lattice', scale: '3.92 Å' },
  { gen: 'ridges', c: A, name: 'Telemetry', scale: '24 h', gain: 0.8 },
];

const COVERS: { title: string; tag: string; date: string; gen: GenId; c: string; ramp?: string }[] = [
  { title: 'Every inference request, recorded', tag: 'Inference', date: 'Oct 21', gen: 'streaks', c: I },
  { title: 'Volumes that merge per file', tag: 'Volumes', date: 'Oct 18', gen: 'contour', c: A },
  { title: 'A secret bound to one sandbox', tag: 'Sandboxes', date: 'Oct 20', gen: 'circuit', c: G },
  { title: 'Snapshot & fork', tag: 'Sandboxes', date: 'Oct 14', gen: 'swarm', c: G },
  { title: 'Cold start in 400 ms', tag: 'Sandboxes', date: 'Oct 09', gen: 'boot', c: G, ramp: RAMP_BLOCK },
  { title: 'Hosts that fence a stranded mount', tag: 'Volumes', date: 'Oct 21', gen: 'ridges', c: A },
];

function Imagery() {
  return (
    <Slide n={5} id="s5" title="Imagery" right="Plates re-set in glyphs">
      <h3 className="title">Every Platinum plate, sampled per character cell. <span className="soft">The pictures are made of text.</span></h3>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 380px), 1fr))' }}>
        {PLATES.map((p, i) => (
          <figure key={p.gen} style={{ margin: 0 }}>
            <AsciiPlate gen={p.gen} seed={20 + i * 7} color={p.c} cell={10} ramp={p.ramp} gain={p.gain} style={{ height: 270 }}>
              <span className="pix" style={{ position: 'absolute', top: 12, left: 14, zIndex: 4, color: p.c }}>CH{i + 1}</span>
              <span className="pix" style={{ position: 'absolute', top: 12, right: 14, zIndex: 4, color: 'var(--text)' }}>{p.scale}</span>
            </AsciiPlate>
            <figcaption className="lbl" style={{ padding: '10px 14px', borderTop: '1px solid var(--grat-2)' }}>{p.name}</figcaption>
          </figure>
        ))}
      </div>
      <div className="lbl" style={{ margin: '40px 0 14px' }}>Blog covers · 1600 × 900</div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 380px), 1fr))' }}>
        {COVERS.map((c, i) => (
          <article key={c.title}>
            <AsciiPlate gen={c.gen} seed={40 + i * 13} color={c.c} cell={9} ramp={c.ramp} animate={false} gain={0.75} style={{ aspectRatio: '16 / 9' }}>
              <div style={{ position: 'absolute', inset: 0, zIndex: 4, background: 'linear-gradient(180deg, rgba(5,7,6,0) 40%, rgba(5,7,6,.9) 100%)' }} />
              <div className="pix" style={{ position: 'absolute', top: 14, left: 16, zIndex: 5, color: c.c, display: 'flex', alignItems: 'center', gap: 8 }}><CursorMark size={10} color={c.c} />Log · {c.tag}</div>
              <div className="pix" style={{ position: 'absolute', top: 14, right: 16, zIndex: 5, color: 'var(--text)' }}>{c.date} 2026</div>
              <div className="disp" style={{ position: 'absolute', left: 16, right: 16, bottom: 16, zIndex: 5, fontSize: 'clamp(16px, 1.6vw, 22px)', color: 'var(--hot)', textShadow: `0 0 10px ${c.c}` }}>{c.title}</div>
            </AsciiPlate>
          </article>
        ))}
      </div>
    </Slide>
  );
}

function Homepage() {
  return (
    <Slide n={6} id="s6" title="Homepage" right="Terminal-first">
      <h3 className="title">The homepage is a console. <span className="soft">You read it like a status screen and you can start from the first line.</span></h3>
      <div style={{ display: 'flex', gap: 8, marginBottom: 24 }}><a href="/brand/explorations/phosphor/site" className="btn btn-fill">Open the full homepage ›</a><a href="/brand/explorations/phosphor/blog" className="btn">Open the log ›</a></div>
      <div className="browser">
        <div className="browser-bar"><i /><i /><i /><span className="url">platinum.dev</span></div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 22, height: 52, padding: '0 22px', borderBottom: '1px solid var(--grat-2)' }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}><CursorMark size={14} color={G} /><CellWord cell={2} color="var(--hot)" /></span>
          <nav className="ph-mnav" style={{ display: 'flex', gap: 22, marginLeft: 26 }}>
            {['Sandboxes', 'Volumes', 'Inference', 'Pricing', 'Docs'].map((l, i) => <span key={l} className="lbl" style={{ color: i === 0 ? G : 'var(--dim)' }}>{l}</span>)}
          </nav>
          <span className="btn" style={{ marginLeft: 'auto', ['--c' as string]: G, height: 28 }}>Sign in</span>
        </div>
        <div className="ph-home" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)' }}>
          <div style={{ padding: 'clamp(22px, 4vw, 44px)', borderRight: '1px solid var(--grat-2)', ['--c' as string]: G }}>
            <div className="lbl">The sandbox cloud for AI agents</div>
            <div className="disp glow" style={{ fontSize: 'clamp(30px, 4.4vw, 58px)', marginTop: 20 }}>Boot in<br />400 ms.</div>
            <p className="lede" style={{ marginTop: 18 }}>Small, powerful computers for AI agents. Stop and resume at any time; billed by the second.</p>
            <div style={{ display: 'flex', gap: 8, marginTop: 22, flexWrap: 'wrap' }}><span className="btn btn-fill">Start building</span><span className="btn">Read the docs</span></div>
            <div style={{ marginTop: 30, padding: 16, border: '1px solid var(--grat-2)', background: 'var(--glass)', minHeight: 196 }}><Typed color={G} /></div>
          </div>
          <div style={{ display: 'grid', gridTemplateRows: '1fr 120px' }}>
            <AsciiPlate gen="satellite" seed={5} color={G} cell={9} style={{ minHeight: 320 }}>
              <span className="pix" style={{ position: 'absolute', top: 12, left: 14, zIndex: 4, color: G }}>CH1 · PCU-1</span>
              <span className="pix" style={{ position: 'absolute', top: 12, right: 14, zIndex: 4 }}>Scale 1.0 m</span>
            </AsciiPlate>
            <Scope color={G} style={{ borderTop: '1px solid var(--grat-2)' }} />
          </div>
        </div>
        <div className="pix" style={{ display: 'flex', gap: 22, padding: '10px 22px', borderTop: '1px solid var(--grat-2)', color: 'var(--dim)', overflow: 'hidden', whiteSpace: 'nowrap' }}>
          <span style={{ color: G }}>● microVM</span><span>own kernel</span><span>400 ms boot</span><span>per-second billing</span><span>snapshot · fork</span><span>volumes</span><span>egress control</span><span>openai-compatible inference</span>
        </div>
      </div>
      <style>{`@media (max-width: 900px){ .ph .ph-home{grid-template-columns:1fr!important} .ph .ph-mnav{display:none!important} }`}</style>
    </Slide>
  );
}

function Applications() {
  return (
    <Slide n={7} id="s7" title="Applications" right="Poster · tee · social · ambient">
      <h3 className="title">Out of the browser. <span className="soft">The same tube on a wall, a back, a feed and the office display.</span></h3>
      <div className="ph-apps" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 24 }}>
        <div>
          <AsciiPlate gen="rocket" seed={4} color={A} cell={10} style={{ aspectRatio: '1 / 1.414', border: '1px solid var(--grat-2)' }}>
            <div style={{ position: 'absolute', inset: 0, zIndex: 4, background: 'linear-gradient(180deg, rgba(5,7,6,0) 50%, rgba(5,7,6,.92) 82%)' }} />
            <div className="pix" style={{ position: 'absolute', top: 18, left: 20, right: 20, zIndex: 5, display: 'flex', justifyContent: 'space-between', color: A }}><span>Launch series · 01</span><span>T−0</span></div>
            <div style={{ position: 'absolute', left: 20, right: 20, bottom: 22, zIndex: 5, ['--c' as string]: A }}>
              <div className="disp glow" style={{ fontSize: 'clamp(26px, 3.6vw, 48px)' }}>Zero to<br />running</div>
              <div className="disp hot" style={{ fontSize: 'clamp(16px, 2vw, 24px)', marginTop: 12 }}>400 ms</div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 18, paddingTop: 10, borderTop: '1px solid var(--grat-2)' }}><CellWord cell={2.4} color={A} /><span className="pix" style={{ color: 'var(--dim)' }}>platinum.dev</span></div>
            </div>
          </AsciiPlate>
          <div className="lbl" style={{ marginTop: 10 }}>Poster · A2 · P3 amber</div>
        </div>
        <div style={{ display: 'grid', gap: 24, alignContent: 'start' }}>
          <div>
            <div style={{ background: '#111412', padding: '7% 12%', border: '1px solid var(--grat-2)' }}>
              <AsciiPlate gen="satellite" seed={78} color={I} cell={8} animate={false} style={{ aspectRatio: '4 / 4.2', background: '#111412' }}>
                <div style={{ position: 'absolute', left: 0, right: 0, bottom: 14, zIndex: 5, display: 'grid', justifyItems: 'center', gap: 8 }}>
                  <CellWord cell={2.6} color={I} />
                  <span className="pix" style={{ color: I }}>Compute unit · PCU-1 · own kernel</span>
                </div>
              </AsciiPlate>
            </div>
            <div className="lbl" style={{ marginTop: 10 }}>Tee back print · flat · P4 ice on washed black</div>
          </div>
          <div>
            <AsciiPlate gen="swarm" seed={9} color={G} cell={8} style={{ aspectRatio: '1200 / 630', border: '1px solid var(--grat-2)' }}>
              <div style={{ position: 'absolute', inset: 0, zIndex: 4, background: 'linear-gradient(90deg, rgba(5,7,6,.94) 0%, rgba(5,7,6,.6) 45%, rgba(5,7,6,0) 70%)' }} />
              <div style={{ position: 'absolute', left: 20, top: 18, bottom: 18, zIndex: 5, display: 'flex', flexDirection: 'column', ['--c' as string]: G }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><CursorMark size={12} color={G} /><CellWord cell={1.8} color="var(--hot)" /></span>
                <div className="disp glow" style={{ fontSize: 'clamp(20px, 2.6vw, 34px)', marginTop: 'auto' }}>Snapshot<br />&amp; fork</div>
                <div className="pix" style={{ color: 'var(--text)', marginTop: 10 }}>one state · a hundred agents</div>
              </div>
            </AsciiPlate>
            <div className="lbl" style={{ marginTop: 10 }}>Social card · 1200 × 630 · P1 green</div>
          </div>
        </div>
      </div>
      <div style={{ marginTop: 32 }}>
        <div style={{ border: '10px solid #121614', outline: '1px solid var(--grat-2)', background: 'var(--tube)', ['--c' as string]: G }}>
          <div className="pix" style={{ display: 'flex', gap: 18, padding: '8px 14px', background: G, color: 'var(--tube)' }}>
            <span>P100</span><span>Platinum ops</span><span style={{ marginLeft: 'auto' }}><Clock /> UTC</span>
          </div>
          <div className="ph-amb" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 7fr) minmax(0, 5fr)', minHeight: 360 }}>
            <div style={{ padding: 'clamp(16px, 3vw, 32px)', display: 'grid', gap: 12, alignContent: 'center', overflow: 'hidden' }}>
              <div className="lbl" style={{ color: G }}>Departures board</div>
              <SplitFlap width={18} size={20} targets={['COLD START   400MS', 'ISOLATION  MICROVM', 'BILLING  PER SECOND']} interval={4200} />
              <SplitFlap width={18} size={20} targets={['SNAPSHOT     READY', 'FORK       ANY TIME', 'VOLUMES    MOUNTED']} interval={4700} />
              <SplitFlap width={18} size={20} targets={['EGRESS   FILTERED', 'SECRETS     BOUND', 'INFERENCE  OPENAI']} interval={5300} />
            </div>
            <div style={{ display: 'grid', gridTemplateRows: '1fr 1fr', borderLeft: '1px solid var(--grat-2)' }}>
              <AsciiPlate gen="globe" seed={3} color={G} cell={8} ramp={RAMP_DOTS} />
              <Scope color={G} mode="lissajous" style={{ borderTop: '1px solid var(--grat-2)' }} />
            </div>
          </div>
        </div>
        <div className="lbl" style={{ marginTop: 10 }}>Ambient display scene · 16:9 · runs for days, one rAF loop, one phosphor</div>
      </div>
      <style>{`@media (max-width: 900px){ .ph .ph-apps, .ph .ph-amb{grid-template-columns:1fr!important} }`}</style>
    </Slide>
  );
}

const WHY = [
  'It is ours by birth: the CLI, the terminal and the Kortix ambient display already live here. The brand looks like the product in use.',
  'Text-made pictures scale from a favicon to a 16:9 office screen and can be rendered live from the same plates.',
  'One phosphor per product gives a colour system that also navigates: green sandboxes, amber volumes, ice inference.',
  'Sixtyfour’s SCAN and BLED axes let the CRT live in the type, so the effect costs nothing and stays crisp.',
];
const RISKS = [
  ['Nostalgia trap', 'Retro can read as costume. Mitigation: no bezel curvature, no flicker, no green-screen clichés in copy; modern grids and generous space.'],
  ['Legibility', 'Glyph pictures blur on small screens. Mitigation: cell size never under 8 px; a plain-line fallback for thumbnails.'],
  ['Hacker-tool ceiling', 'Could feel narrow for buyers above engineers. Mitigation: Plex Mono at length keeps it humane; the paper lockup carries print and decks.'],
  ['Green fatigue', 'Phosphor green is everyone’s “terminal”. Mitigation: amber and ice carry two of three products, and green is earned by live state.'],
];

function MerchSlide() {
  return (
    <Slide n={8} id="s8" title="Merch" right="Drop 00 · four pieces">
      <h3 className="title">The tube, worn. <span className="soft">Every piece burns one phosphor; the sticker sheet is the only place they meet.</span></h3>
      <Merch />
    </Slide>
  );
}

function Rationale() {
  return (
    <Slide n={9} id="s9" title="Rationale" right="Why · risks">
      <h3 className="title">Why Phosphor, <span className="soft">and what could go wrong.</span></h3>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))' }}>
        <div className="cell-pad">
          <div className="lbl" style={{ marginBottom: 14, color: G }}>Why it works</div>
          {WHY.map((w, i) => <p key={i} style={{ display: 'flex', gap: 12, margin: '0 0 14px', fontSize: 14, lineHeight: 1.6 }}><span className="pix" style={{ color: G, paddingTop: 3 }}>{i + 1}</span>{w}</p>)}
        </div>
        <div className="cell-pad">
          <div className="lbl" style={{ marginBottom: 14, color: A }}>Risks & mitigations</div>
          {RISKS.map(([r, m]) => <p key={r} style={{ margin: '0 0 14px', fontSize: 14, lineHeight: 1.6 }}><span style={{ color: 'var(--hot)' }}>{r}.</span> <span style={{ color: 'var(--dim)' }}>{m}</span></p>)}
        </div>
      </div>
    </Slide>
  );
}

export default function Board() {
  return (
    <div className="ph">
      <Top />
      <Title />
      <Logo />
      <Type />
      <Colour />
      <Imagery />
      <Homepage />
      <Applications />
      <MerchSlide />
      <Rationale />
      <footer className="wrap" style={{ padding: '96px 16px 48px', display: 'grid', gap: 24, ['--c' as string]: G }}>
        <div style={{ opacity: 0.22 }}><CellWord cell={9} color={G} /></div>
        <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          <span className="lbl">Exploration · not a decision</span>
          <a href="/brand" className="lbl">← Back to the brand book</a>
        </div>
      </footer>
    </div>
  );
}
