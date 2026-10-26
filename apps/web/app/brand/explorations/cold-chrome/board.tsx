'use client';

// The Cold Chrome direction board, laid out like a studio deck: alternating
// silver and ink slides, each with a slide header. Every image is drawn by
// metal.ts; nothing is a photo or a texture file.

import MetalCanvas, { type Render } from './metal-canvas';
import { COBALT, INFRARED, INK, LUMEN, brushed, ingot } from './metal';
import { Letters, PtMark } from '../../_kit/mark';
import { MONO, POSTS, coverRender, rCardFront, rDisc, rFleet, rIngot, rLattice, rLiquid, rPoster, rPrintDisc, rPrintIngot, rPrintLattice, rScan, rSocial, rStamp } from './art';
import { Bar, Header } from './parts';
import { Cap, FlatPrint, Garment } from './merch';

function Slide({ n, title, tone, children }: { n: string; title: string; tone: 'light' | 'dark'; children: React.ReactNode }) {
  return (
    <section className={`slide cc-${tone}`}>
      <div className="slide-in">
        <div className="meta"><span>Cold Chrome · {n}</span><span>{title}</span><span className="cc-hide-sm">Platinum brand exploration · Oct 2026</span></div>
        {children}
      </div>
    </section>
  );
}

function Tile({ render, animate, ratio = '16 / 10', cap, deps }: { render: Render; animate?: boolean; ratio?: string; cap?: [string, string]; deps?: unknown[] }) {
  return (
    <figure style={{ margin: 0 }}>
      <div className="tile" style={{ aspectRatio: ratio }}><MetalCanvas render={render} animate={animate} deps={deps} /></div>
      {cap && <figcaption className="cap"><span>{cap[0]}</span><span>{cap[1]}</span></figcaption>}
    </figure>
  );
}

// ── slides ─────────────────────────────────────────────────────────────────

function Title() {
  return (
    <section className="slide cc-light" style={{ minHeight: 'min(100vh, 980px)' }}>
      <div className="slide-in" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 0, paddingBottom: 48 }}>
        <div className="meta"><span>Exploration 04</span><span>Cold Chrome</span><span className="cc-hide-sm">Platinum · Oct 2026</span></div>
        <div className="cc-title" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 5fr) minmax(0, 6fr)', gap: 40, alignItems: 'center' }}>
          <div>
            <div className="lab" style={{ marginBottom: 22 }}>Direction · Platinum, the metal</div>
            <h1 className="disp" style={{ fontSize: 'clamp(54px, 8.4vw, 132px)' }}>Cold<br />Chrome.</h1>
            <p className="body" style={{ marginTop: 28 }}>
              Platinum as the precious metal itself. A sandbox cloud with the finish of a precision instrument: brushed silver,
              liquid chrome, stamped hallmarks, and one electric cobalt light where something is alive.
            </p>
            <div style={{ display: 'flex', gap: 8, marginTop: 28, flexWrap: 'wrap' }}>
              <a href="/brand/explorations/cold-chrome/site" className="pill btn-ink">Homepage →</a><a href="/brand/explorations/cold-chrome/blog" className="pill btn-ink">Log →</a><span className="pill btn-cobalt">Cobalt #2F5BFF</span>
            </div>
          </div>
          <div className="tile" style={{ aspectRatio: '6 / 5', borderRadius: 4 }}><MetalCanvas render={rLiquid(COBALT, true)} /></div>
        </div>
      </div>
    </section>
  );
}

function Logo() {
  return (
    <Slide n="01" title="Logo" tone="dark">
      <div className="cc-2" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 48, alignItems: 'end', marginBottom: 40 }}>
        <h2 className="h2">The square, cast and stamped.</h2>
        <p className="body">The face-centred square stays. Here it is a hallmark: struck into a cast bar beside PT 999.5, the way refiners mark fine platinum. The wordmark is the drawn PLATINUM, re-cut to a 6-unit hairline so it reads engraved, not printed.</p>
      </div>
      <Tile render={rIngot(COBALT, false)} ratio="21 / 9" cap={['Hallmark ingot · the master image', 'PT 999.5 · SBX-0400']} />
      <div className="grid cc-3" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', marginTop: 16 }}>
        <figure style={{ margin: 0 }}>
          <div className="tile" style={{ aspectRatio: '4 / 3', background: '#e7e8e8', color: INK, display: 'grid', placeItems: 'center' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 16 }}><PtMark size={30} /><Letters size={26} stroke={6} /></span>
          </div>
          <figcaption className="cap"><span>Lockup · ink on silver</span><span>hairline 6 u</span></figcaption>
        </figure>
        <figure style={{ margin: 0 }}>
          <div className="tile" style={{ aspectRatio: '4 / 3', background: '#16171a', color: '#f1f1f2', display: 'grid', placeItems: 'center' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 16 }}><PtMark size={30} /><Letters size={26} stroke={6} /></span>
          </div>
          <figcaption className="cap"><span>Lockup · silver on ink</span><span>hairline 6 u</span></figcaption>
        </figure>
        <Tile render={rStamp} ratio="4 / 3" cap={['The stamped square', 'emboss, never outline']} />
      </div>
      <div className="lab" style={{ margin: '48px 0 14px' }}>Wordmark alternates</div>
      <div className="grid cc-4" style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}>
        {[
          { n: 'Drawn hairline · chosen', el: <Letters size={20} stroke={6} /> },
          { n: 'Geist 200, +300', el: <span style={{ fontFamily: 'var(--sans)', fontWeight: 200, fontSize: 22, letterSpacing: '0.3em' }}>PLATINUM</span> },
          { n: 'Syncopate 400', el: <span style={{ fontFamily: 'var(--font-syncopate)', fontSize: 19, letterSpacing: '0.16em' }}>PLATINUM</span> },
          { n: 'Michroma', el: <span style={{ fontFamily: 'var(--font-michroma)', fontSize: 18, letterSpacing: '0.18em' }}>PLATINUM</span> },
        ].map((a) => (
          <figure key={a.n} style={{ margin: 0 }}>
            <div className="tile" style={{ aspectRatio: '16 / 7', background: '#16171a', display: 'grid', placeItems: 'center', color: '#f1f1f2', padding: 12 }}>{a.el}</div>
            <figcaption className="cap"><span>{a.n}</span></figcaption>
          </figure>
        ))}
      </div>
    </Slide>
  );
}

function Type() {
  return (
    <Slide n="02" title="Typography" tone="light">
      <div className="cc-2" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 48, alignItems: 'end', marginBottom: 48 }}>
        <h2 className="h2">Geist, light and tight. Geist Mono for the spec sheet.</h2>
        <p className="body">A precise neo-grotesk at weight 250–300 with negative tracking carries every headline; it reads like an engraved instrument face. Geist Mono sets the numbers and labels — tabular, so specs align like a datasheet.</p>
      </div>
      <div style={{ borderTop: '1px solid rgba(14,15,17,.2)' }}>
        {[
          ['Display · Geist 250 · −4.5%', <span key="a" className="disp" style={{ fontSize: 'clamp(44px, 7vw, 104px)' }}>Sandboxes, cast.</span>],
          ['Headline · Geist 300 · −3.5%', <span key="b" style={{ fontWeight: 300, fontSize: 'clamp(26px, 3.2vw, 44px)', letterSpacing: '-0.035em' }}>Boots in 400 ms. Bills by the second.</span>],
          ['Body · Geist 400', <span key="c" style={{ fontSize: 17, lineHeight: 1.6, maxWidth: '38em', display: 'block' }}>Each sandbox is a Cloud Hypervisor microVM with its own kernel. Stop it, resume it, snapshot it, fork it into a hundred identical copies.</span>],
          ['Spec · Geist Mono 400 · tabular', <span key="d" className="mono" style={{ fontSize: 15, fontVariantNumeric: 'tabular-nums' }}>BOOT 0.400 s · BILLING 1 s · ISOLATION microVM · PT 999.5</span>],
        ].map(([l, el]) => (
          <div key={l as string} className="cc-row" style={{ display: 'grid', gridTemplateColumns: '240px minmax(0, 1fr)', gap: 24, alignItems: 'baseline', padding: '28px 0', borderBottom: '1px solid rgba(14,15,17,.2)' }}>
            <span className="lab">{l}</span>{el}
          </div>
        ))}
      </div>
    </Slide>
  );
}

const RAMP = [['Platinum white', '#eeeeec'], ['Silver', '#d9dadb'], ['Steel', '#a9abae'], ['Graphite', '#6c6f74'], ['Gunmetal', '#2a2c30'], ['Ink', '#0e0f11']];

function Color() {
  return (
    <Slide n="03" title="Color & accents" tone="dark">
      <div className="cc-2" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 48, alignItems: 'end', marginBottom: 40 }}>
        <h2 className="h2">Six metals. One light per artifact.</h2>
        <p className="body">The surface is always metal or ink. Cobalt is the house light: a status lamp, a specular glint, one word. Infrared and Lumen are rare guests — a security post, a speed record — and never share an artifact with cobalt.</p>
      </div>
      <div className="grid cc-6" style={{ gridTemplateColumns: 'repeat(6, minmax(0, 1fr))', gap: 0 }}>
        {RAMP.map(([n, h], i) => (
          <div key={n}>
            <div className="tile" style={{ height: 150, borderRadius: 0, background: i === 0 ? undefined : h }}>{i === 0 && <MetalCanvas render={(c, w, hh) => brushed(c, 0, 0, w, hh, { seed: 2, tone: 0.92, contrast: 0.07 })} />}</div>
            <div className="cap" style={{ display: 'block' }}><div>{n}</div><div style={{ opacity: 0.6 }}>{h}</div></div>
          </div>
        ))}
      </div>
      <div className="grid cc-3" style={{ gridTemplateColumns: '2fr 1fr 1fr', marginTop: 28 }}>
        {[[COBALT, 'Cobalt', 'House light. Live state, links, the one lit cell.'], [INFRARED, 'Infrared', 'Rare. Security, failure, alarms.'], [LUMEN, 'Lumen', 'Rare. Speed records, launches.']].map(([c, n, d]) => (
          <div key={n} style={{ background: '#16171a', borderRadius: 3, padding: 22, minHeight: 170, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            <div style={{ width: 44, height: 44, background: c, borderRadius: 2, boxShadow: `0 0 40px ${c}66` }} />
            <div><div style={{ fontSize: 20, fontWeight: 300 }}>{n} <span className="mono" style={{ fontSize: 12, opacity: 0.6 }}>{c}</span></div><div className="body" style={{ fontSize: 13, marginTop: 6 }}>{d}</div></div>
          </div>
        ))}
      </div>
    </Slide>
  );
}

const PLATES: [string, string, Render, boolean?][] = [
  ['Liquid chrome', 'metaballs · studio env', rLiquid(COBALT)],
  ['Hallmark ingot', 'cast bar · PT 999.5', rIngot(COBALT, true)],
  ['Chrome lattice', 'FCC rods · 3.92 Å', rLattice(COBALT), true],
  ['Spin polish', 'anisotropic disc', rDisc(COBALT)],
  ['Fleet', 'one lit bar in 49', rFleet(COBALT), true],
  ['Scan', 'chrome bars · cobalt glint', rScan(COBALT), true],
];

function Imagery() {
  return (
    <Slide n="04" title="Imagery" tone="dark">
      <div className="cc-2" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 48, alignItems: 'end', marginBottom: 40 }}>
        <h2 className="h2">Metal, rendered. Never stock.</h2>
        <p className="body">Six procedural surfaces — liquid, cast, lattice, polished, fleet, scan — all drawn in code from the same light model, so a cover today matches a cover next year.</p>
      </div>
      <div className="grid cc-3" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', rowGap: 28 }}>
        {PLATES.map(([n, d, r, a], i) => <Tile key={n} render={r} animate={a} ratio="4 / 3" cap={[`0${i + 1} ${n}`, d]} />)}
      </div>
      <div className="lab" style={{ margin: '64px 0 14px' }}>Blog covers · 1600 × 900</div>
      <div className="grid cc-3" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', rowGap: 28 }}>
        {[0, 3, 4, 5, 6, 7].map((i) => POSTS[i]).map((cv) => <Tile key={cv.slug} render={coverRender(cv)} ratio="16 / 9" cap={[cv.tag, cv.date]} />)}
      </div>
    </Slide>
  );
}

function Homepage() {
  return (
    <Slide n="05" title="Homepage hero" tone="light">
      <h2 className="h2" style={{ marginBottom: 40, maxWidth: 900 }}>The homepage, as a product page for a precious instrument.</h2>
      <div className="browser">
        <div style={{ background: '#d4d5d6', height: 36, display: 'flex', alignItems: 'center', gap: 7, padding: '0 14px' }}>
          {['#ff5f57', '#febc2e', '#28c840'].map((c) => <span key={c} style={{ width: 11, height: 11, borderRadius: 99, background: c }} />)}
          <span className="mono" style={{ marginLeft: 16, fontSize: 11, background: '#e9eaea', padding: '4px 12px', borderRadius: 6, color: '#55585e' }}>platinum.dev</span>
        </div>
        <div style={{ position: 'relative', background: '#e7e8e8', color: INK, minHeight: 560 }}>
          <div style={{ position: 'absolute', inset: 0 }}><MetalCanvas render={(c, w, h) => brushed(c, 0, 0, w, h, { seed: 31, tone: 0.9, contrast: 0.06, light: 0.7 })} /></div>
          <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 28, padding: '18px 28px', flexWrap: 'wrap' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}><PtMark size={16} /><Letters size={11} stroke={6} /></span>
            <nav className="mono cc-hide-sm" style={{ display: 'flex', gap: 22, fontSize: 12, marginLeft: 20 }}>{['Sandboxes', 'Volumes', 'Inference', 'Pricing', 'Docs'].map((l) => <span key={l}>{l}</span>)}</nav>
            <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}><span className="pill btn-ghost-l">Sign in</span><span className="pill btn-cobalt">Start building →</span></span>
          </div>
          <div className="cc-hero" style={{ position: 'relative', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', alignItems: 'center', gap: 24, padding: '28px 28px 0' }}>
            <div>
              <div className="lab">The sandbox cloud for AI agents</div>
              <div className="disp" style={{ fontSize: 'clamp(40px, 5.4vw, 80px)', marginTop: 16 }}>Compute,<br />cast in platinum.</div>
              <p className="body" style={{ marginTop: 18 }}>Small, powerful computers for AI agents. Boot in 400 ms, stop and resume any time, bill by the second.</p>
              <div className="mono" style={{ fontSize: 13, marginTop: 22, background: 'rgba(14,15,17,.88)', color: '#eee', display: 'inline-block', padding: '10px 14px', borderRadius: 3 }}>$ npm install -g @platinum-dev/cli</div>
            </div>
            <div className="tile" style={{ aspectRatio: '5 / 4' }}><MetalCanvas render={(c, w, h) => ingot(c, w, h, { accent: COBALT, light: true, mono: MONO(), scale: 1.05 })} /></div>
          </div>
          <div className="mono" style={{ position: 'relative', display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', borderTop: '1px solid rgba(14,15,17,.15)', marginTop: 28, fontSize: 12 }}>
            {[['0.400 s', 'cold start'], ['1 s', 'billing step'], ['microVM', 'per sandbox'], ['fork ×100', 'from one snapshot']].map(([v, k]) => (
              <div key={k} style={{ padding: '16px 28px', borderRight: '1px solid rgba(14,15,17,.15)' }}><div style={{ fontSize: 18, fontFamily: 'var(--sans)', fontWeight: 300 }}>{v}</div><div style={{ opacity: 0.6, marginTop: 4 }}>{k}</div></div>
            ))}
          </div>
        </div>
      </div>
    </Slide>
  );
}

function Applications() {
  return (
    <Slide n="06" title="Applications" tone="dark">
      <h2 className="h2" style={{ marginBottom: 40, maxWidth: 900 }}>Poster, garment, social, card.</h2>
      <div className="grid cc-apps" style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.5fr)', alignItems: 'start', rowGap: 28 }}>
        <Tile render={rPoster} ratio="1 / 1.414" cap={['Poster · A2', 'liquid chrome · cobalt']} />
        <figure style={{ margin: 0 }}><div className="tile"><FlatPrint render={rPrintIngot} ratio="132 / 166" /></div><figcaption className="cap"><span>Tee back · flat print</span><span>ingot + spec block</span></figcaption></figure>
        <div style={{ display: 'grid', gap: 28 }}>
          <Tile render={rSocial} ratio="1200 / 630" cap={['Social card · 1200 × 630', 'brushed silver']} />
          <div className="grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
            <Tile render={rCardFront} ratio="85 / 55" cap={['Card · front', 'embossed square']} />
            <figure style={{ margin: 0 }}>
              <div className="tile" style={{ aspectRatio: '85 / 55', background: '#16171a', padding: '9% 8%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', color: '#ececed' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><PtMark size={16} /><Letters size={9} stroke={6} /></span>
                <div>
                  <div style={{ fontWeight: 300, fontSize: 'clamp(13px, 1.4vw, 18px)', letterSpacing: '-0.02em' }}>First Last</div>
                  <div className="mono" style={{ fontSize: 9, opacity: 0.6, marginTop: 4 }}>ENGINEERING · PLATINUM.DEV</div>
                </div>
                <span style={{ width: 6, height: 6, background: COBALT }} />
              </div>
              <figcaption className="cap"><span>Card · back</span><span>ink, one cobalt dot</span></figcaption>
            </figure>
          </div>
        </div>
      </div>
    </Slide>
  );
}

const DROP: { name: string; price: string; spec: string; mock: React.ReactNode; flat?: [Render, string] }[] = [
  { name: 'Hallmark Tee', price: '$48', spec: '260 gsm ink cotton · back: the stamped ingot + spec block', mock: <Garment kind="tee" print={rPrintIngot} />, flat: [rPrintIngot, '132 / 166'] },
  { name: 'Lattice Hoodie', price: '$110', spec: '480 gsm fleece · back: chrome FCC lattice, cobalt bond', mock: <Garment kind="hoodie" print={rPrintLattice} />, flat: [rPrintLattice, '140 / 168'] },
  { name: '0.400 s Tee', price: '$48', spec: '260 gsm ink cotton · back: spin-polished disc, Lumen ring', mock: <Garment kind="tee" print={rPrintDisc} />, flat: [rPrintDisc, '132 / 166'] },
  { name: 'Stamped Cap', price: '$36', spec: 'Washed ink twill · silver thread hairline wordmark', mock: <Cap /> },
  { name: 'Ingot Paperweight', price: '$64', spec: 'Machined aluminium bar, brushed, hallmark stamped · 120 × 58 × 26 mm', mock: <div style={{ position: 'relative', aspectRatio: '400 / 470' }}><MetalCanvas render={rIngot(COBALT, true, 'SBX-0001', 1.25)} /></div> },
];

function Merch() {
  return (
    <section id="merch" className="slide cc-light" style={{ scrollMarginTop: 60 }}>
      <div className="slide-in">
        <div className="meta"><span>Cold Chrome · 07</span><span>Supply · the hallmark drop</span><span className="cc-hide-sm">5 pieces</span></div>
        <div className="cc-2" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 48, alignItems: 'end', marginBottom: 40 }}>
          <h2 className="h2">The hallmark drop.</h2>
          <p className="body">Garments printed in silver-grey ink on ink cotton, a cap with a hairline wordmark in silver thread, and the one object only this brand can make: a machined ingot with our hallmark.</p>
        </div>
        <div className="grid cc-5" style={{ gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', rowGap: 28 }}>
          {DROP.map((d) => (
            <figure key={d.name} style={{ margin: 0 }}>
              <div className="tile">{d.mock}</div>
              <figcaption style={{ paddingTop: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ fontSize: 15 }}>{d.name}</span><span className="mono" style={{ fontSize: 13 }}>{d.price}</span></div>
                <div className="lab" style={{ marginTop: 6, textTransform: 'none', letterSpacing: 0 }}>{d.spec}</div>
              </figcaption>
            </figure>
          ))}
        </div>
        <div className="lab" style={{ margin: '56px 0 14px' }}>Flat print files</div>
        <div className="grid cc-3" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
          {DROP.filter((d) => d.flat).map((d) => (
            <figure key={d.name} style={{ margin: 0 }}>
              <div className="tile"><FlatPrint render={d.flat![0]} ratio={d.flat![1]} /></div>
              <figcaption className="cap"><span>{d.name} · back</span><span>print area, 300 dpi</span></figcaption>
            </figure>
          ))}
        </div>
      </div>
    </section>
  );
}

function Rationale() {
  return (
    <Slide n="08" title="Rationale & risks" tone="dark">
      <div className="grid cc-2" style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 48 }}>
        <div>
          <div className="lab" style={{ marginBottom: 18 }}>Why it works</div>
          {[
            ['Owns the name.', 'No other infra brand can look like platinum. The metal is the moat.'],
            ['Premium by default.', 'Brushed silver and engraved hairlines say "instrument", which justifies a price and signals reliability.'],
            ['Square DNA kept.', 'The face-centred square becomes a hallmark — the oldest quality mark there is.'],
            ['Procedural.', 'Every metal is code: infinite covers, zero stock, consistent light.'],
          ].map(([t, d]) => (
            <div key={t} style={{ padding: '16px 0', borderTop: '1px solid rgba(14,15,17,.18)' }}><div style={{ fontSize: 19, fontWeight: 400 }}>{t}</div><div className="body" style={{ fontSize: 14, marginTop: 4 }}>{d}</div></div>
          ))}
        </div>
        <div>
          <div className="lab" style={{ marginBottom: 18 }}>Risks</div>
          {[
            ['Luxury drift.', 'Too much chrome reads jewellery, not developer tool. Keep the code and the numbers on every surface.'],
            ['Light UI is a change.', 'platinum.dev is dark today; a silver homepage is a big switch. A dark variant exists (ink slides).'],
            ['Render cost.', 'Liquid chrome is heavy on the CPU; ship pre-rendered stills on the site, live only in the studio.'],
            ['Away from space.', 'The satellite and rocket world fades; the scale journey would need a metal retelling.'],
          ].map(([t, d]) => (
            <div key={t} style={{ padding: '16px 0', borderTop: '1px solid rgba(14,15,17,.18)' }}><div style={{ fontSize: 19, fontWeight: 400 }}>{t}</div><div className="body" style={{ fontSize: 14, marginTop: 4 }}>{d}</div></div>
          ))}
        </div>
      </div>
    </Slide>
  );
}

export default function Board() {
  return (
    <div className="cc cc-board">
      <div className="bb cc" style={{ position: 'sticky', top: 0, zIndex: 40, minHeight: 0 }}><Bar /><Header /></div>
      <style>{`
        @media (max-width: 900px){
          .cc-board .cc-title, .cc-board .cc-2, .cc-board .cc-hero { grid-template-columns: 1fr !important; }
          .cc-board .cc-3, .cc-board .cc-apps { grid-template-columns: 1fr !important; }
          .cc-board .cc-4 { grid-template-columns: 1fr 1fr !important; }
          .cc-board .cc-6 { grid-template-columns: repeat(3, minmax(0,1fr)) !important; }
          .cc-board .cc-row { grid-template-columns: 1fr !important; gap: 10px !important; }
        }
        @media (max-width: 620px){ .cc-board .cc-hide-sm { display: none !important; } }
      `}</style>
      <Title />
      <Logo />
      <Type />
      <Color />
      <Imagery />
      <Homepage />
      <Applications />
      <Merch />
      <Rationale />
    </div>
  );
}
