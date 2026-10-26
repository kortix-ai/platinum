'use client';

// The Orbital Lab direction board, read top to bottom like a studio deck:
// title, logo, type, color, imagery, the homepage, applications, rationale.

import Plate from '../../_kit/plate';
import { GENERATORS, type GenId } from '../../_kit/gen';
import { Letters, PtMark, Wordmark } from '../../_kit/mark';
import Homepage from './homepage';
import MiniDrop from './merch';
import LabCover from './lab-cover';
import { ACC, COVERS, LINES } from './system';

function Slide({ n, title, kicker, children, id }: { n: string; title: string; kicker?: string; children: React.ReactNode; id: string }) {
  return (
    <section id={id} className="wrap slide">
      <div className="slide-head">
        <span className="slide-ix"><b>{n}</b> / 08</span>
        <h2 className="tt" style={{ fontSize: 'clamp(28px, 3.4vw, 44px)', margin: 0 }}>{title}</h2>
        {kicker && <span className="label hide-md">{kicker}</span>}
      </div>
      {children}
    </section>
  );
}

/** The lit atom: the face-centred square with its centre atom in a signal accent. */
function LitMark({ size, accent, bg = 'var(--paper)' }: { size: number; accent: string; bg?: string }) {
  const k = size / 6, c = (size - k) / 2;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden style={{ display: 'block' }}>
      <rect width={size} height={size} fill={bg} />
      <rect x={c} y={c} width={k} height={k} fill={accent} />
    </svg>
  );
}

/** The orbital mark: the square inside one orbit, a single box in flight. */
function OrbitalMark({ size, accent }: { size: number; accent: string }) {
  const s = size;
  return (
    <svg width={s * 1.9} height={s * 1.3} viewBox="-95 -65 190 130" aria-hidden style={{ display: 'block', color: 'var(--paper)' }}>
      {/* back half of the orbit, the square, then the front half cutting across it */}
      <ellipse cx="0" cy="0" rx="88" ry="30" fill="none" stroke="currentColor" strokeWidth="1.6" transform="rotate(-14)" />
      <path d="M-30 -30H30V30H-30Z M-5 -5V5H5V-5Z" fill="currentColor" fillRule="evenodd" />
      <g transform="rotate(-14)" fill="none">
        <path d="M-88 0A88 30 0 0 0 88 0" stroke="var(--ink)" strokeWidth="7" />
        <path d="M-88 0A88 30 0 0 0 88 0" stroke="currentColor" strokeWidth="1.6" />
      </g>
      <rect x="62" y="-40" width="11" height="11" fill={accent} />
    </svg>
  );
}

const PLATES: { g: GenId; seed: number; a: string }[] = [
  { g: 'satellite', seed: 78, a: ACC.phos }, { g: 'rocket', seed: 4, a: ACC.emb }, { g: 'swarm', seed: 9, a: ACC.vio },
  { g: 'lattice', seed: 1268, a: ACC.cob }, { g: 'globe', seed: 7, a: ACC.phos }, { g: 'contour', seed: 12, a: ACC.cob },
];

export default function Board() {
  return (
    <div className="bb ol">
      {/* 00 — title */}
      <section style={{ position: 'relative', minHeight: 'min(100vh, 980px)', borderBottom: '1px solid var(--hair)', overflow: 'hidden' }}>
        <div style={{ position: 'absolute', inset: 0 }} className="plate"><Plate gen="swarm" seed={21} accent={ACC.vio} t0={8} /></div>
        <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(90deg, rgba(11,11,13,.94) 0%, rgba(11,11,13,.7) 38%, rgba(11,11,13,0) 70%), linear-gradient(0deg, rgba(11,11,13,.9) 0%, rgba(11,11,13,0) 40%)' }} />
        <div className="wrap" style={{ position: 'relative', minHeight: 'inherit', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '28px 16px 56px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16 }}>
            <span style={{ color: 'var(--paper)' }}><Wordmark size={12} /></span>
            <span className="label">Brand exploration · 01 / 04</span>
          </div>
          <div>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 28 }}>
              {LINES.map((l, i) => <span key={l.k} className="itab" style={{ ['--a' as string]: l.a }}><span>{l.k}</span><span className="ix">0{i + 1}</span></span>)}
            </div>
            <h1 className="tt" style={{ fontSize: 'clamp(56px, 10vw, 156px)', margin: 0, lineHeight: 0.92 }}>Orbital<br />Lab.</h1>
            <p className="lede" style={{ marginTop: 26, fontSize: 19 }}>
              A research lab that lives in orbit. The rigor of a lab notebook — numbered figures, hairline cells, measured captions —
              carried by our own subjects: the compute unit, the launch, the fleet. Four signal lights, one per product line.
            </p>
            <div style={{ display: 'flex', gap: 4, marginTop: 28, flexWrap: 'wrap' }}>
              <a href="/brand/explorations/orbital-lab/site" className="btn btn-solid">Open the homepage <span className="chev">›</span></a>
              <a href="/brand/explorations/orbital-lab/blog" className="btn btn-ghost">Open the log</a>
              <a href="#merch" className="btn btn-ghost">Mini-drop</a>
            </div>
          </div>
        </div>
      </section>

      {/* 01 — logo */}
      <Slide id="logo" n="01" title="Logo: the lit atom" kicker="Square DNA, signal accents">
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))' }}>
          <div style={{ minHeight: 280, display: 'grid', placeItems: 'center', color: 'var(--paper)' }}><Wordmark size={34} /></div>
          <div style={{ minHeight: 280, display: 'grid', placeItems: 'center', background: 'var(--paper)', color: 'var(--ink)' }}><Wordmark size={34} /></div>
        </div>
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', borderTop: 0 }}>
          {LINES.map((l, i) => (
            <div key={l.k} style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 18 }}>
              <div style={{ height: 130, display: 'grid', placeItems: 'center' }}><LitMark size={84} accent={l.a} /></div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--paper)' }}>
                <Letters size={11} /><span className="itab" style={{ ['--a' as string]: l.a, height: 22 }}><span>{l.k}</span><span className="ix">0{i + 1}</span></span>
              </div>
            </div>
          ))}
        </div>
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))', borderTop: 0 }}>
          <div style={{ padding: 28, minHeight: 240, display: 'grid', placeItems: 'center' }}><OrbitalMark size={120} accent={ACC.phos} /></div>
          <div style={{ padding: 28, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 12 }}>
            <div className="tt" style={{ fontSize: 22 }}>The square stays. Its atom lights up.</div>
            <p style={{ margin: 0, color: 'var(--dim)', fontSize: 14, lineHeight: 1.6 }}>
              The face-centred square is the constant. In this direction its centre atom takes the signal colour of whatever it
              marks — phosphor on Sandboxes, cobalt on Volumes, ember on Inference, violet on the fleet. The orbital mark (one
              box, one orbit) is a secondary badge for patches, stickers and launch moments.
            </p>
          </div>
        </div>
      </Slide>

      {/* 02 — type */}
      <Slide id="type" n="02" title="Typography: four voices" kicker="Inter Tight · JetBrains Mono · Doto · drawn">
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))' }}>
          <div style={{ padding: 28, minHeight: 300, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            <span className="label">Display · Inter Tight 400</span>
            <div className="tt" style={{ fontSize: 120, lineHeight: 0.9 }}>Aa</div>
            <div className="tt" style={{ fontSize: 28 }}>One computer per agent.</div>
          </div>
          <div style={{ padding: 28, minHeight: 300, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            <span className="label">Interface &amp; covers · JetBrains Mono</span>
            <div className="mono" style={{ fontSize: 96, lineHeight: 0.9, color: 'var(--paper)' }}>Aa</div>
            <div className="mono" style={{ fontSize: 15, color: 'var(--fg)', letterSpacing: '0.06em', textTransform: 'uppercase' }}>FIG. 03 · SNAPSHOT &amp; FORK</div>
          </div>
          <div style={{ padding: 28, minHeight: 300, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            <span className="label">Readouts · Doto 700</span>
            <div className="doto" style={{ fontSize: 110, lineHeight: 0.9, color: 'var(--paper)' }}>400</div>
            <div className="doto" style={{ fontSize: 30, color: ACC.phos }}>ms · cold start</div>
          </div>
        </div>
        <div className="frame" style={{ marginTop: 24, padding: '44px 28px' }}>
          <div className="label" style={{ marginBottom: 14 }}>The sandbox cloud for AI agents</div>
          <div className="tt" style={{ fontSize: 'clamp(38px, 6vw, 84px)' }}>Sandboxes. <span className="soft">A microVM for every agent, booted in 400 ms.</span></div>
          <div style={{ display: 'flex', gap: 28, marginTop: 28, flexWrap: 'wrap', alignItems: 'baseline' }}>
            {[['56 / 1.02', 'Display, −3% tracking'], ['17 / 1.55', 'Lede, Inter'], ['11 / caps', 'Labels, mono +6%'], ['≥ 18', 'Doto, never smaller']].map(([v, k]) => (
              <div key={k}><div className="mono" style={{ color: 'var(--paper)', fontSize: 15 }}>{v}</div><div className="meta" style={{ marginTop: 4 }}>{k}</div></div>
            ))}
          </div>
        </div>
      </Slide>

      {/* 03 — color */}
      <Slide id="color" n="03" title="Color: four signal lights" kicker="One accent per artifact">
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))' }}>
          {LINES.map((l, i) => (
            <div key={l.k}>
              <div className="plate" style={{ height: 220 }}><Plate gen={(['satellite', 'lattice', 'rocket', 'swarm'] as GenId[])[i]} seed={40 + i * 9} accent={l.a} animate={false} /></div>
              <div style={{ padding: '16px 18px', borderTop: `2px solid ${l.a}` }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}><span className="tt" style={{ fontSize: 18 }}>{l.name}</span><span className="mono" style={{ fontSize: 12, color: 'var(--dim)' }}>{l.hex}</span></div>
                <div className="meta" style={{ marginTop: 8, color: l.a }}>{l.k} · 0{i + 1}</div>
                <p style={{ margin: '8px 0 0', fontSize: 13, color: 'var(--dim)' }}>{l.rule}</p>
              </div>
            </div>
          ))}
        </div>
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 140px), 1fr))', borderTop: 0 }}>
          {[['Ink', '#0b0b0d'], ['Ink 2', '#111114'], ['Hairline', '#232328'], ['Steel', '#6e6e76'], ['Platinum', '#a3a3ab'], ['Bright', '#e8e8ec'], ['Paper', '#f4f4f7']].map(([n, h]) => (
            <div key={n}><div style={{ height: 64, background: h, borderBottom: '1px solid var(--hair)' }} /><div style={{ padding: '10px 12px' }}><div className="mono" style={{ fontSize: 12, color: 'var(--paper)' }}>{n}</div><div className="mono" style={{ fontSize: 11, color: 'var(--mute)' }}>{h}</div></div></div>
          ))}
        </div>
        <div className="grid-2" style={{ marginTop: 24 }}>
          {[['Do', 'One signal light per cover, card, banner or garment. The product line picks it.'], ['Don’t', 'Mix two accents in one frame, or use an accent as a background fill larger than a tag.']].map(([h, t]) => (
            <div key={h} className="frame" style={{ padding: 22 }}><div className="label" style={{ color: h === 'Do' ? ACC.phos : ACC.emb }}>{h}</div><p style={{ margin: '10px 0 0', color: 'var(--fg)', fontSize: 15, lineHeight: 1.55 }}>{t}</p></div>
          ))}
        </div>
      </Slide>

      {/* 04 — imagery */}
      <Slide id="imagery" n="04" title="Imagery: plates and covers" kicker="Numbered figures, big mono titles">
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 380px), 1fr))' }}>
          {PLATES.map((p, i) => (
            <figure key={p.g} style={{ margin: 0 }}>
              <div className="plate" style={{ height: 320 }}>
                <span className="fig">FIG. 0{i + 1}</span>
                <Plate gen={p.g} seed={p.seed} accent={p.a} />
              </div>
              <figcaption style={{ display: 'flex', gap: 12, padding: '10px 12px', borderTop: '1px solid var(--hair)', fontSize: 12, color: 'var(--dim)' }}>
                <span className="mono" style={{ color: p.a, textTransform: 'uppercase', fontSize: 11, letterSpacing: '0.06em', whiteSpace: 'nowrap' }}>{GENERATORS[p.g].name}</span>
                <span>{GENERATORS[p.g].caption}</span>
              </figcaption>
            </figure>
          ))}
        </div>
        <div className="label" style={{ margin: '48px 0 14px' }}>Covers · 1600 × 900 · titles from merged pull requests</div>
        <div className="grid-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 560px), 1fr))' }}>
          {COVERS.map((c) => (
            <div key={c.title} className="frame">
              <div className="plate" style={{ aspectRatio: '16 / 9' }}><LabCover spec={c} /></div>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '12px 14px' }}>
                <span className="tag" style={{ color: c.accent }}>{c.kicker}</span><span className="meta">{c.fig}</span>
              </div>
            </div>
          ))}
        </div>
      </Slide>

      {/* 05 — homepage */}
      <Slide id="homepage" n="05" title="Homepage: the whole page" kicker="Sandboxes · Fleet · Volumes · Inference · Research">
        <div className="browser">
          <div className="browser-bar"><i /><i /><i /><span className="browser-url">platinum.dev</span></div>
          <Homepage />
        </div>
      </Slide>

      {/* 06 — applications */}
      <Slide id="applications" n="06" title="Applications" kicker="Poster · tee · social">
        <div className="ol-apps">
          <div className="ol-poster">
            <div className="plate" style={{ position: 'absolute', inset: 0 }}><Plate gen="rocket" seed={4} accent={ACC.emb} /></div>
            <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(180deg, rgba(11,11,13,0) 40%, rgba(11,11,13,.95) 78%)' }} />
            <div style={{ position: 'absolute', top: '4%', left: '6%', right: '6%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', color: 'var(--paper)' }}>
              <PtMark size={18} /><span className="label" style={{ fontSize: 9 }}>FIG. 02 · Launch</span>
            </div>
            <div style={{ position: 'absolute', left: '6%', right: '6%', bottom: '5%' }}>
              <div className="doto" style={{ fontSize: 'clamp(30px, 3.4vw, 46px)', color: ACC.emb }}>400 ms</div>
              <div className="tt" style={{ fontSize: 'clamp(30px, 3.4vw, 48px)', marginTop: 8 }}>Zero to<br />running.</div>
              <div className="label" style={{ display: 'flex', justifyContent: 'space-between', marginTop: 18, paddingTop: 10, borderTop: '1px solid var(--hair-2)', fontSize: 9 }}>
                <span>platinum.dev</span><span>Sandboxes 01</span>
              </div>
            </div>
          </div>
          <div className="ol-tee">
            <div className="label" style={{ position: 'absolute', top: 14, left: 16 }}>Tee · back print, flat</div>
            <div className="ol-tee-print">
              <div className="mono" style={{ fontSize: 10, color: 'var(--fg)', letterSpacing: '0.12em', textAlign: 'center' }}>THE PLATINUM COMPUTE UNIT</div>
              <div style={{ display: 'flex', justifyContent: 'center', gap: 6, margin: '8px 0 12px' }}>
                {LINES.map((l) => <LitMark key={l.k} size={12} accent={l.a} />)}
              </div>
              <div className="plate" style={{ aspectRatio: '1.25 / 1' }}><Plate gen="satellite" seed={78} accent={ACC.phos} animate={false} /></div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '4px 12px', marginTop: 12 }}>
                {[['Fig. 01', 'Compute unit'], ['Boot', '400 ms'], ['Kernel', 'its own'], ['Billing', 'per second']].map(([k, v]) => (
                  <div key={k} style={{ display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid #2a2a30', padding: '3px 0' }}>
                    <span className="mono" style={{ fontSize: 8, color: 'var(--mute)', textTransform: 'uppercase' }}>{k}</span><span className="mono" style={{ fontSize: 8, color: 'var(--fg)' }}>{v}</span>
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', justifyContent: 'center', marginTop: 14, color: 'var(--paper)' }}><Letters size={9} /></div>
            </div>
          </div>
          <div className="ol-social">
            <div className="label" style={{ marginBottom: 10 }}>Social card · 1200 × 630</div>
            <div className="frame" style={{ position: 'relative' }}>
              <div className="plate" style={{ aspectRatio: '1200 / 630' }}>
                <LabCover spec={{ ...COVERS[3], fig: 'platinum.dev' }} />
              </div>
            </div>
            <div className="label" style={{ margin: '24px 0 10px' }}>Product tabs in the wild</div>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              {LINES.map((l, i) => <span key={l.k} className="itab" data-on={i === 2 ? '1' : '0'} style={{ ['--a' as string]: l.a }}><span>{l.k}</span><span className="ix">0{i + 1}</span></span>)}
            </div>
          </div>
        </div>
      </Slide>

      {/* 07 — merch */}
      <Slide id="merch" n="07" title="Supply: a mini-drop" kicker="Four products, flat print + mockup">
        <MiniDrop />
      </Slide>

      {/* 08 — rationale */}
      <Slide id="rationale" n="08" title="Why this direction" kicker="And what could go wrong">
        <div className="cells" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
          {[
            ['Why', 'It reads as serious infrastructure built by people who measure things. Numbered figures and hairline cells make every claim look like evidence — which suits a product sold on 400 ms and per-second bills.'],
            ['Why', 'Four product lines need to be told apart at a glance. One signal light per line does that without a new logo per product, and the square never changes.'],
            ['Why', 'Space is ours: the compute unit, the launch tower and the fleet already live on platinum.dev. Lab rigor gives them a system instead of a single hero animation.'],
            ['Risk', 'The lab grammar is popular with AI infrastructure companies right now. Our subjects and the lit atom have to carry the difference; without them it reads as a genre piece.'],
            ['Risk', 'Four accents drift into rainbow fast. The one-accent-per-artifact rule has to be enforced in review, not left to taste.'],
            ['Risk', 'Dense pages are slower to scan on a phone. The homepage needs its mobile cut designed, not inherited.'],
          ].map(([h, t], i) => (
            <div key={i} style={{ padding: 24, minHeight: 190 }}>
              <div className="label" style={{ color: h === 'Why' ? ACC.phos : ACC.emb }}>{h} · 0{(i % 3) + 1}</div>
              <p style={{ margin: '12px 0 0', color: 'var(--fg)', fontSize: 15, lineHeight: 1.6 }}>{t}</p>
            </div>
          ))}
        </div>
      </Slide>

      <footer className="wrap" style={{ padding: '96px 16px 48px', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 24, flexWrap: 'wrap' }}>
        <div className="dot-type" style={{ fontSize: 'clamp(44px, 8vw, 120px)' }}>Orbital Lab.</div>
        <span className="label">Platinum brand exploration 01 · not live</span>
      </footer>
    </div>
  );
}
