'use client';

// Element 78 — direction board. Platinum presented the way a lab presents
// its metal: periodic tiles, hallmarks, assay labels, powder rings,
// spectra. Eight slides: title, logo, type, color, imagery, homepage,
// applications, rationale.

import Canvas78 from './canvas78';
import { PLATES, drawCover78, ingot, jar, lattice, powder, spectrum, tray } from './gen78';
import { PtMark } from '../../_kit/mark';
import { CHART, COBALT, EMBER, METAL, Hallmark, Lockup, Plate, Tile, Word } from './_parts/ui78';
import Merch from './_parts/merch78';

function Slide({ no, title, note, children }: { no: string; title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="slide wrap">
      <div className="slide-head">
        <span className="no">{no}</span>
        <span className="lbl" style={{ color: 'var(--fg)' }}>{title}</span>
        {note && <span className="lbl lbl-m">{note}</span>}
      </div>
      {children}
    </section>
  );
}

// ── 01 title ────────────────────────────────────────────────────────────────

function Title() {
  return (
    <section style={{ position: 'relative', minHeight: 'min(92vh, 900px)', borderBottom: '1px solid var(--hair)' }}>
      <div style={{ position: 'absolute', inset: 0 }}><Plate draw={powder} accent={EMBER} seed={78} h="100%" /></div>
      <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(90deg, rgba(12,12,13,.94) 0%, rgba(12,12,13,.6) 46%, rgba(12,12,13,0) 72%)' }} />
      <div className="wrap" style={{ position: 'relative', minHeight: 'min(92vh, 900px)', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', paddingTop: 28, paddingBottom: 48 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
          <Lockup size={13} />
          <span className="lbl">Brand exploration · Direction 02 of 04</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 40, flexWrap: 'wrap' }}>
          <div style={{ maxWidth: 760 }}>
            <div className="lbl" style={{ color: EMBER, marginBottom: 18 }}>Element 78</div>
            <h1 className="display" style={{ fontSize: 'clamp(42px, 6.8vw, 104px)', margin: 0 }}>Platinum,<br />as a specimen.</h1>
            <p className="lede" style={{ marginTop: 22 }}>
              The sandbox cloud presented the way a lab presents its metal: periodic tiles, hallmarks, assay labels, powder rings.
              Every image is an instrument reading; every label is real.
            </p>
          </div>
          <div className="e78-hide-sm"><Tile size={220} /></div>
        </div>
      </div>
      <style>{`@media (max-width: 760px){ .e78 .e78-hide-sm{display:none} }`}</style>
    </section>
  );
}

// ── 02 logo ─────────────────────────────────────────────────────────────────

function Logo() {
  return (
    <Slide no="02" title="Logo system" note="Mark · word · tile · hallmark">
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))' }}>
        <div style={{ minHeight: 280, display: 'grid', placeItems: 'center', color: '#fff' }}><Lockup size={34} /></div>
        <div className="stock" style={{ minHeight: 280, display: 'grid', placeItems: 'center' }}><Lockup size={34} /></div>
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', borderTop: 0 }}>
        <div style={{ padding: 28, display: 'flex', flexDirection: 'column', gap: 20, alignItems: 'flex-start' }}>
          <span className="lbl lbl-m">Tile · the avatar and app icon</span>
          <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end' }}><Tile size={150} /><Tile size={96} stock accent={COBALT} /><Tile size={56} accent={CHART} /></div>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--dim)', lineHeight: 1.55 }}>The square moves into a periodic tile. Number, symbol, name; the face-centred mark takes the group marker&apos;s corner. One accent bar per tile.</p>
        </div>
        <div style={{ padding: 28, display: 'flex', flexDirection: 'column', gap: 20, alignItems: 'flex-start' }}>
          <span className="lbl lbl-m">Hallmark · stamps, embossing, the favicon row</span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <Hallmark size={34} /><Hallmark size={20} /><span className="stock" style={{ padding: 10, display: 'inline-block' }}><Hallmark size={20} color="var(--stock-ink)" /></span>
          </div>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--dim)', lineHeight: 1.55 }}>Three cartouches, like the marks punched into a bar: the square, the symbol, the number. It goes on anything that is pressed, cut or engraved.</p>
        </div>
        <div style={{ padding: 28, display: 'flex', flexDirection: 'column', gap: 20, alignItems: 'flex-start' }}>
          <span className="lbl lbl-m">Mark · unchanged DNA</span>
          <div style={{ display: 'flex', gap: 22, alignItems: 'flex-end', color: '#fff' }}><PtMark size={96} /><PtMark size={48} /><PtMark size={24} /><PtMark size={12} /></div>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--dim)', lineHeight: 1.55 }}>The face-centred square stays: one atom at the centre of the cell face, knocked out at 1/6. Plain square below 16 px.</p>
        </div>
      </div>
      <div className="grid" style={{ gridTemplateColumns: '1fr', borderTop: 0 }}>
        <div style={{ padding: '22px 28px', display: 'flex', gap: 28, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="lbl lbl-m">Wordmark</span>
          <span style={{ color: '#fff' }}><Word size={22} /></span>
          <span style={{ fontSize: 13, color: 'var(--dim)', maxWidth: 560, lineHeight: 1.55 }}>Unbounded at 200, tracked +140. The light cut keeps the width you liked in Unbounded and Syncopate without the weight.</span>
        </div>
      </div>
    </Slide>
  );
}

// ── 03 type ─────────────────────────────────────────────────────────────────

function Type() {
  const rows = [
    { role: 'Display & numerals', face: 'Unbounded 200', el: <span className="wide" style={{ fontSize: 46, letterSpacing: '-0.01em', color: '#fff' }}>78 · 3.92 Å · 400 ms</span> },
    { role: 'Headlines & body', face: 'IBM Plex Sans 300 / 400', el: <span style={{ fontSize: 34, fontWeight: 300, letterSpacing: '-0.025em', color: '#fff' }}>Small, powerful computers for AI agents.</span> },
    { role: 'Labels & data', face: 'IBM Plex Mono 400 / 500', el: <span className="mono" style={{ fontSize: 15, letterSpacing: '0.06em', textTransform: 'uppercase', color: '#fff' }}>Sample PT-78/014 · boot 400 ms · billed per second</span> },
  ];
  return (
    <Slide no="03" title="Typography" note="Unbounded · IBM Plex">
      <div className="grid" style={{ gridTemplateColumns: '1fr' }}>
        {rows.map((r) => (
          <div key={r.role} className="e78-type" style={{ display: 'grid', gridTemplateColumns: '220px 1fr', gap: 24, padding: '30px 28px', alignItems: 'center' }}>
            <div><div className="lbl lbl-m">{r.role}</div><div className="mono" style={{ fontSize: 13, marginTop: 6 }}>{r.face}</div></div>
            <div style={{ overflow: 'hidden' }}>{r.el}</div>
          </div>
        ))}
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', borderTop: 0 }}>
        <div style={{ padding: 28 }}>
          <div className="lbl lbl-m" style={{ marginBottom: 12 }}>Why Plex</div>
          <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: 'var(--dim)' }}>An engineered superfamily: sans and mono share metrics, so a label and a sentence sit on one grid. It reads as instrument lettering, not as a startup.</p>
        </div>
        <div style={{ padding: 28 }}>
          <div className="lbl lbl-m" style={{ marginBottom: 12 }}>Why Unbounded 200</div>
          <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: 'var(--dim)' }}>Wide and geometric, like a stamp, but the 200 cut is a hairline. Used for the name and for numerals only: 78, 3.92 Å, 400 ms.</p>
        </div>
        <div style={{ padding: 28 }}>
          <div className="lbl lbl-m" style={{ marginBottom: 12 }}>Specimen</div>
          <div className="wide" style={{ fontSize: 30, color: '#fff', lineHeight: 1.1 }}>Aa Bb 0123</div>
          <div style={{ fontSize: 20, marginTop: 10 }}>Aa Bb Cc 0123456789</div>
          <div className="mono" style={{ fontSize: 14, marginTop: 8, color: 'var(--dim)' }}>{'{ "boot_ms": 400 }'}</div>
        </div>
      </div>
      <style>{`@media (max-width: 760px){ .e78 .e78-type{grid-template-columns:1fr!important; gap:10px!important} }`}</style>
    </Slide>
  );
}

// ── 04 color ────────────────────────────────────────────────────────────────

const ACC = [
  { name: 'Ember', hex: EMBER, why: 'The assay furnace. Heat, the reading you should look at first.', draw: powder },
  { name: 'Cobalt', hex: COBALT, why: 'The spectral line. Research plates, depth, links.', draw: spectrum },
  { name: 'Chartreuse', hex: CHART, why: 'Hi-vis lab tape. The running well, the live sample.', draw: tray },
  { name: 'Bare metal', hex: METAL, why: 'No accent at all. The default for the brand itself.', draw: ingot },
];

function Color() {
  return (
    <Slide no="04" title="Color & accent" note="One accent per artifact">
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))' }}>
        {[['Ink', '#0c0c0d'], ['Ink 2', '#131315'], ['Hairline', '#26262a'], ['Steel', '#74747c'], ['Metal', '#c9c9cf'], ['Label stock', '#ebe7dc'], ['Stock ink', '#1a1916']].map(([n, h]) => (
          <div key={n}>
            <div style={{ height: 84, background: h, borderBottom: '1px solid var(--hair)' }} />
            <div style={{ padding: '10px 12px' }}><div style={{ fontSize: 13 }}>{n}</div><div className="mono" style={{ fontSize: 11, color: 'var(--mute)' }}>{h}</div></div>
          </div>
        ))}
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', marginTop: 24 }}>
        {ACC.map((a) => (
          <div key={a.name}>
            <Plate draw={a.draw} accent={a.hex} seed={a.name.length * 13} h={170} />
            <div style={{ padding: '14px 16px', borderTop: `3px solid ${a.hex}` }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ fontSize: 15, color: '#fff' }}>{a.name}</span><span className="mono" style={{ fontSize: 11, color: 'var(--mute)' }}>{a.hex}</span></div>
              <p style={{ margin: '8px 0 0', fontSize: 13, color: 'var(--dim)', lineHeight: 1.5 }}>{a.why}</p>
            </div>
          </div>
        ))}
      </div>
      <div className="grid" style={{ gridTemplateColumns: '1fr', borderTop: 0 }}>
        <div style={{ padding: '18px 22px', fontSize: 14, color: 'var(--dim)', lineHeight: 1.6 }}>
          <span className="lbl" style={{ color: 'var(--fg)', marginRight: 14 }}>Rule</span>
          Every artifact picks one accent and uses it for one thing: the specimen of interest. A cover, a poster, a tee: one colour each. The series rotates, so the feed looks varied while each piece stays disciplined.
        </div>
      </div>
    </Slide>
  );
}

// ── 05 imagery ──────────────────────────────────────────────────────────────

const COVERS = [
  { draw: tray, accent: CHART, title: 'Every inference request, recorded', tag: 'Inference', cat: 'PT-78/021' },
  { draw: lattice, accent: COBALT, title: 'Volumes that merge per file', tag: 'Volumes', cat: 'PT-78/020' },
  { draw: jar, accent: EMBER, title: 'A secret bound to one sandbox', tag: 'Sandboxes', cat: 'PT-78/019' },
  { draw: powder, accent: COBALT, title: 'Snapshot & fork', tag: 'Sandboxes', cat: 'PT-78/018' },
  { draw: spectrum, accent: EMBER, title: 'Cold start in 400 ms', tag: 'Engineering', cat: 'PT-78/017' },
  { draw: ingot, accent: CHART, title: 'Hosts that fence a stranded mount', tag: 'Infrastructure', cat: 'PT-78/016' },
];

function Imagery() {
  return (
    <Slide no="05" title="Imagery" note="Six plates · six covers">
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 380px), 1fr))' }}>
        {PLATES.map((p, i) => (
          <figure key={p.id} style={{ margin: 0 }}>
            <div style={{ position: 'relative' }}>
              <Plate draw={p.draw} accent={p.accent} seed={40 + i * 9} h={300} />
              <span className="lbl" style={{ position: 'absolute', top: 12, left: 14, color: 'var(--mute)' }}>Plate {String(i + 1).padStart(2, '0')}</span>
            </div>
            <figcaption style={{ display: 'flex', gap: 12, padding: '12px 14px', borderTop: '1px solid var(--hair)', fontSize: 12.5, color: 'var(--dim)', lineHeight: 1.5 }}>
              <span className="mono" style={{ color: '#fff', textTransform: 'uppercase', fontSize: 11, letterSpacing: '0.08em', whiteSpace: 'nowrap' }}>{p.name}</span>{p.caption}
            </figcaption>
          </figure>
        ))}
      </div>
      <div className="lbl" style={{ margin: '40px 0 14px' }}>Blog covers · a plate with a specimen label pinned to it</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 400px), 1fr))', gap: 24 }}>
        {COVERS.map((c, i) => (
          <article key={c.title}>
            <div className="cv" style={{ aspectRatio: '16 / 9' }}>
              <Canvas78 draw={(ctx, w, h) => drawCover78(ctx, w, h, { plate: c.draw, accent: c.accent, seed: 200 + i * 17, title: c.title, cat: c.cat, tag: c.tag, date: `OCT ${21 - i}, 2026` })} deps={[c.title, c.accent]} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '12px 2px' }}>
              <span style={{ fontSize: 15, color: '#fff' }}>{c.title}</span>
              <span className="chip" style={{ borderColor: c.accent, color: c.accent, flexShrink: 0 }}>{c.tag}</span>
            </div>
          </article>
        ))}
      </div>
    </Slide>
  );
}

// ── 06 homepage ─────────────────────────────────────────────────────────────

function Homepage() {
  return (
    <Slide no="06" title="Homepage" note="Hero in a browser frame">
      <div style={{ display: 'flex', gap: 8, marginBottom: 18, flexWrap: 'wrap' }}>
        <a href="/brand/explorations/element-78/site" className="btn btn-on">Open the full homepage →</a>
        <a href="/brand/explorations/element-78/blog" className="btn">Open the log →</a>
      </div>
      <div className="browser">
        <div className="browser-bar"><i /><i /><i /><span className="mono" style={{ fontSize: 11, color: 'var(--mute)', marginLeft: 10 }}>platinum.dev</span></div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 26, padding: '0 24px', height: 56, borderBottom: '1px solid var(--hair)', color: '#fff' }}>
          <Lockup size={12} />
          <nav className="e78-nav" style={{ display: 'flex', gap: 22, marginLeft: 22 }}>
            {['Sandboxes', 'Volumes', 'Inference', 'Pricing', 'Docs'].map((n) => <span key={n} className="mono" style={{ fontSize: 12, color: 'var(--dim)' }}>{n}</span>)}
          </nav>
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}><span className="btn">Sign in</span><span className="btn btn-on">Start</span></span>
        </div>
        <div className="e78-hero" style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', minHeight: 520 }}>
          <div style={{ padding: 'clamp(24px, 4vw, 56px)', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
            <div style={{ display: 'flex', gap: 10, marginBottom: 26, flexWrap: 'wrap' }}>
              <span className="chip">Sample PT-78</span><span className="chip" style={{ borderColor: EMBER, color: EMBER }}>Sandbox grade</span>
            </div>
            <h2 className="display" style={{ fontSize: 'clamp(34px, 4vw, 58px)', margin: 0 }}>The sandbox cloud<br />for AI agents.</h2>
            <p className="lede" style={{ fontSize: 17, marginTop: 18 }}>Cloud Hypervisor microVMs that boot in 400 ms, stop and resume at any time, fork from a snapshot, and bill by the second.</p>
            <div className="mono" style={{ marginTop: 24, fontSize: 13, color: 'var(--dim)' }}><span style={{ color: EMBER }}>$</span> npm install -g @platinum-dev/cli</div>
            <div className="grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginTop: 32 }}>
              {[['400', 'ms boot'], ['1', 's billing'], ['78', 'Pt']].map(([v, k]) => (
                <div key={k} style={{ padding: '14px 14px 12px' }}><div className="wide" style={{ fontSize: 30, color: '#fff' }}>{v}</div><div className="lbl lbl-m" style={{ marginTop: 6 }}>{k}</div></div>
              ))}
            </div>
          </div>
          <div style={{ position: 'relative', borderLeft: '1px solid var(--hair)', minHeight: 360 }}>
            <Plate draw={jar} accent={EMBER} seed={7} h="100%" />
          </div>
        </div>
      </div>
      <style>{`@media (max-width: 860px){ .e78 .e78-hero{grid-template-columns:1fr!important} .e78 .e78-nav{display:none!important} }`}</style>
    </Slide>
  );
}

// ── 07 applications ─────────────────────────────────────────────────────────

function Applications() {
  return (
    <Slide no="07" title="Applications" note="Poster · tee · social · label">
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', gap: 24, alignItems: 'start' }}>
        {/* A-series poster */}
        <div>
          <div style={{ aspectRatio: '1 / 1.414', position: 'relative', border: '1px solid var(--hair)', overflow: 'hidden' }}>
            <div style={{ position: 'absolute', inset: 0 }}><Plate draw={powder} accent={COBALT} seed={3} h="100%" /></div>
            <div style={{ position: 'absolute', top: '5%', left: '7%', right: '7%', display: 'flex', justifyContent: 'space-between', color: '#fff' }}><Lockup size={9} /><span className="lbl" style={{ fontSize: 8 }}>A2 · 01/04</span></div>
            <div style={{ position: 'absolute', left: '7%', right: '7%', bottom: '6%' }}>
              <div className="wide" style={{ fontSize: 'clamp(30px, 3.6vw, 48px)', color: '#fff', lineHeight: 1 }}>(111)</div>
              <div className="display" style={{ fontSize: 'clamp(20px, 2vw, 28px)', marginTop: 10 }}>Every sandbox, the same crystal.</div>
              <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 10, letterSpacing: '0.06em', textTransform: 'uppercase' }}>Face-centred cubic · a = 3.92 Å</div>
            </div>
          </div>
          <div className="lbl lbl-m" style={{ marginTop: 10 }}>Poster · A-series</div>
        </div>
        {/* tee back print, flat */}
        <div>
          <div style={{ aspectRatio: '1 / 1.2', background: '#1b1b1d', display: 'grid', placeItems: 'center', border: '1px solid var(--hair)' }}>
            <div style={{ width: '62%', display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center' }}>
              <div style={{ width: '100%', aspectRatio: '1 / 1', position: 'relative' }}><Plate draw={lattice} accent={EMBER} seed={78} h="100%" /></div>
              <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', alignItems: 'center', color: '#fff' }}>
                <Hallmark size={14} />
                <span className="mono" style={{ fontSize: 9, color: 'var(--dim)', textAlign: 'right', letterSpacing: '0.06em' }}>SANDBOX GRADE<br />PT-78/001</span>
              </div>
            </div>
          </div>
          <div className="lbl lbl-m" style={{ marginTop: 10 }}>Tee · back print, flat</div>
        </div>
        {/* sticker / label */}
        <div>
          <div style={{ aspectRatio: '1 / 1.2', background: '#141416', display: 'grid', placeItems: 'center', border: '1px solid var(--hair)' }}>
            <div className="stock" style={{ width: '74%', padding: 18, boxShadow: '0 12px 30px rgba(0,0,0,.5)', transform: 'rotate(-3deg)', borderLeft: `6px solid ${CHART}` }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}><span className="lbl">Sample</span><span className="lbl">PT-78/014</span></div>
              <div className="wide" style={{ fontSize: 56, lineHeight: 1, marginTop: 14 }}>Pt</div>
              <div style={{ fontSize: 15, marginTop: 10, fontWeight: 400 }}>One agent, one sandbox.</div>
              <div style={{ borderTop: '1px solid var(--stock-hair)', marginTop: 14, paddingTop: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="lbl">Isolation · microVM</span><Hallmark size={12} color="var(--stock-ink)" />
              </div>
            </div>
          </div>
          <div className="lbl lbl-m" style={{ marginTop: 10 }}>Sticker · specimen label</div>
        </div>
      </div>
      {/* social card 1200×630 */}
      <div style={{ marginTop: 24 }}>
        <div style={{ aspectRatio: '1200 / 630', position: 'relative', border: '1px solid var(--hair)', overflow: 'hidden' }}>
          <div style={{ position: 'absolute', inset: 0 }}><Plate draw={spectrum} accent={CHART} seed={11} h="100%" /></div>
          <div style={{ position: 'absolute', top: '7%', left: '5%', color: '#fff' }}><Lockup size={14} /></div>
          <div style={{ position: 'absolute', top: '7%', right: '5%' }}><span className="chip" style={{ borderColor: CHART, color: CHART }}>Inference</span></div>
          <div style={{ position: 'absolute', left: '5%', bottom: '8%', right: '5%' }}>
            <div className="display" style={{ fontSize: 'clamp(20px, 3.4vw, 46px)' }}>One OpenAI-compatible API, next to your sandboxes.</div>
          </div>
        </div>
        <div className="lbl lbl-m" style={{ marginTop: 10 }}>Social card · 1200 × 630</div>
      </div>
    </Slide>
  );
}

// ── 08 rationale ────────────────────────────────────────────────────────────

function Rationale() {
  return (
    <Slide no="09" title="Rationale & risks">
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))' }}>
        <div style={{ padding: 28 }}>
          <div className="lbl" style={{ color: CHART, marginBottom: 14 }}>Why it works</div>
          {['The name is a real element: the brand gets a whole visual vocabulary (tiles, hallmarks, assays, crystal physics) for free, and it is ours.',
            'Lab imagery reads as rigour. A sandbox company should look measured, not magical.',
            'Rotating accents make a feed of covers look alive while each piece stays disciplined.',
            'Label stock gives a second, warm surface for merch, stickers and print.'].map((t) => (
            <p key={t} style={{ margin: '0 0 12px', fontSize: 14, lineHeight: 1.6, color: 'var(--dim)' }}>{t}</p>
          ))}
        </div>
        <div style={{ padding: 28 }}>
          <div className="lbl" style={{ color: EMBER, marginBottom: 14 }}>Risks</div>
          {['Can drift into chemistry cosplay. Keep every image tied to a product fact (a running well, a fork, a boot).',
            'Research-lab aesthetics are a crowded lane in AI right now; the element and hallmark system has to carry the distinctness.',
            'Spectra and rings are schematic. Never present them as measurements we did not make.',
            'Four accents need a strict one-per-artifact rule or the system turns into a rainbow.'].map((t) => (
            <p key={t} style={{ margin: '0 0 12px', fontSize: 14, lineHeight: 1.6, color: 'var(--dim)' }}>{t}</p>
          ))}
        </div>
      </div>
    </Slide>
  );
}

export default function Board() {
  return (
    <div className="e78">
      <div style={{ borderBottom: '1px solid var(--hair)' }}>
        <div className="wrap" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', height: 44, gap: 12 }}>
          <a href="/brand" className="lbl" style={{ whiteSpace: 'nowrap' }}>← Platinum brand</a>
          <span className="lbl lbl-m" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Explorations / Element 78</span>
        </div>
      </div>
      <Title />
      <Logo />
      <Type />
      <Color />
      <Imagery />
      <Homepage />
      <Applications />
      <Slide no="08" title="Supply · mini-drop" note="Flat print + mockup">
        <Merch />
      </Slide>
      <Rationale />
      <footer className="wrap" style={{ padding: '96px 16px 48px', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 24, flexWrap: 'wrap', color: '#fff' }}>
        <Word size={42} />
        <span className="lbl lbl-m">Direction 02 · Element 78 · exploration, not live</span>
      </footer>
    </div>
  );
}
