'use client';

// The Ground Control direction board: title, logo, type, colour, imagery,
// homepage, applications, rationale. A light graphics-standards manual.

import { C, Checklist, ComputeUnit, Countdown, Cover, Formation, LaunchStack, Patch, ProgramLockup, Trajectory, Wordmark, type CoverKind } from './art';
import { AnnounceBar, Footer, Header } from './chrome';
import { MerchDrop } from './merch';

function Sheet({ n, title, right, children }: { n: string; title: string; right?: string; children: React.ReactNode }) {
  return (
    <section className="sheet wrap">
      <div className="sheet-head">
        <span className="n">{n}</span>
        <span className="t">{title}</span>
        {right && <span className="k k-mute r">{right}</span>}
      </div>
      {children}
    </section>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55, color: C.ink2 }}>{children}</p>;
}

function Title() {
  return (
    <header className="wrap" style={{ paddingTop: 28 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, paddingBottom: 14, borderBottom: `1.5px solid ${C.ink}`, flexWrap: 'wrap' }}>
        <span className="k">Exploration 03 · Direction board</span>
        <span style={{ display: 'flex', gap: 18 }}>
          <a href="/brand/explorations/ground-control/site" className="k" style={{ textDecoration: 'underline' }}>Homepage →</a>
          <a href="/brand/explorations/ground-control/blog" className="k" style={{ textDecoration: 'underline' }}>Flight log →</a>
        </span>
      </div>
      <div className="gc-title" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 7fr) minmax(0, 5fr)', gap: 40, padding: '64px 0 40px', alignItems: 'end' }}>
        <div>
          <div className="k" style={{ marginBottom: 28 }}>Direction 03 / 2026 · Platinum brand explorations</div>
          <h1 className="h" style={{ fontSize: 'clamp(56px, 10vw, 156px)' }}>Ground<br />Control.</h1>
          <p className="lede" style={{ marginTop: 32 }}>
            Platinum, run like a space program. Every sandbox is a launch, every number a readout, every page a sheet from the
            flight manual — printed on paper, ruled on a Swiss grid, lit by one signal colour.
          </p>
        </div>
        <div style={{ display: 'grid', gap: 22, justifyItems: 'center' }}>
          <Patch size={360} />
          <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', width: '100%' }}>
            {[['Mood', 'Flight manual'], ['Ground', 'Paper, not ink'], ['Faces', 'Syncopate · Space'], ['Accent', 'Signal orange']].map(([k, v]) => (
              <div key={k} style={{ padding: '10px 12px' }}><div className="k k-mute" style={{ fontSize: 10 }}>{k}</div><div style={{ fontSize: 14, marginTop: 4 }}>{v}</div></div>
            ))}
          </div>
        </div>
      </div>
      <div style={{ padding: '28px 0', borderTop: `1.5px solid ${C.ink}`, borderBottom: `1.5px solid ${C.ink}` }}>
        <Countdown />
      </div>
      <style>{`@media (max-width: 900px){ .gc .gc-title{grid-template-columns:1fr!important} } @media (max-width: 600px){ .gc .gc-hide-sm{display:none} }`}</style>
    </header>
  );
}

function Logo() {
  const cell = (bg: string, fg: string, child: React.ReactNode, label: string) => (
    <figure style={{ margin: 0, background: bg }}>
      <div style={{ minHeight: 230, display: 'grid', placeItems: 'center', color: fg, padding: 24 }}>{child}</div>
      <figcaption className="cap" style={{ background: C.card }}><span>{label}</span></figcaption>
    </figure>
  );
  return (
    <Sheet n="01" title="Identity" right="Mark · wordmark · lockups">
      <div className="gc-two" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 2fr)', gap: 40, marginBottom: 40 }}>
        <h2 className="h" style={{ fontSize: 'clamp(30px, 3.6vw, 48px)' }}>The square is the spacecraft.</h2>
        <Note>
          The face-centred square stays exactly as drawn. In this direction it becomes hardware: the bus of the compute unit,
          the star on the mission patch, the porthole on a cover. The name is set in Syncopate Regular, tracked +300 — wide,
          light and calm, like lettering stencilled on a flight case.
        </Note>
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        {cell(C.card, C.ink, <Wordmark size={22} />, 'Primary · ink on paper')}
        {cell(C.ink, C.paper, <Wordmark size={22} />, 'Reversed · paper on ink')}
        {cell(C.signal, C.ink, <Wordmark size={22} />, 'Signal · ink on orange')}
        {cell(C.card, C.ink, <ProgramLockup size={15} />, 'Program lockup')}
        {cell(C.paper, C.ink, <Patch size={190} />, 'Mission patch')}
        {cell(C.card, C.ink, <div style={{ width: '100%', maxWidth: 360 }}><ComputeUnitMini /></div>, 'The mark as the bus')}
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', borderTop: 0 }}>
        {[['Clear space', 'One mark-width on every side, measured from the square.'], ['Minimum', 'Wordmark 72 px wide. Below 16 px the mark draws plain.'], ['Never', 'Outline, rotate, italicise or re-space the name.'], ['Patch', 'Ink ring, paper rim text, one accent disc. Never two.']].map(([k, v]) => (
          <div key={k} style={{ padding: 16 }}><div className="k" style={{ marginBottom: 8 }}>{k}</div><Note>{v}</Note></div>
        ))}
      </div>
    </Sheet>
  );
}

function ComputeUnitMini() {
  return (
    <svg viewBox="0 0 360 160" style={{ width: '100%', display: 'block' }}>
      {[-1, 1].map((d) => Array.from({ length: 3 }, (_, i) => (
        <rect key={`${d}${i}`} x={d > 0 ? 220 + i * 44 : 140 - (i + 1) * 44} y={55} width={40} height={50} fill={C.card} stroke={C.ink} strokeWidth="1.5" />
      )))}
      <rect x="140" y="77" width="80" height="6" fill={C.ink} />
      <path d="M140 40H220V120H140Z M173.33 73.33V86.66H186.66V73.33Z" fill={C.ink} fillRule="evenodd" />
      <line x1="180" y1="40" x2="180" y2="18" stroke={C.ink} strokeWidth="1.5" />
      <rect x="176" y="12" width="8" height="8" fill={C.signal} />
    </svg>
  );
}

const SPEC = [
  { k: 'Wordmark & sheet titles', f: 'Syncopate 400', css: 'var(--wide)', s: 'PLATINUM', size: 34, ls: '0.3em', note: 'Only the name and section stamps. Uppercase, tracked +300.' },
  { k: 'Headlines & text', f: 'Space Grotesk 400 / 500', css: 'var(--grotesk)', s: 'Launch a computer in 400 ms.', size: 44, ls: '-0.035em', note: 'Tight at display sizes, open at body sizes. Its odd terminals keep it from feeling corporate.' },
  { k: 'Readouts & checklists', f: 'Space Mono 400 / 700', css: 'var(--mono)', s: 'T−00:00:00.400  GO', size: 30, ls: '-0.02em', note: 'Times, commands, labels, tags. Bold for live values, regular for labels.' },
];

function Type() {
  return (
    <Sheet n="02" title="Typography" right="Syncopate · Space Grotesk · Space Mono">
      <div className="grid" style={{ gridTemplateColumns: '1fr' }}>
        {SPEC.map((t) => (
          <div key={t.k} className="gc-type" style={{ display: 'grid', gridTemplateColumns: '220px minmax(0, 1fr) 260px', gap: 24, alignItems: 'center', padding: '30px 20px' }}>
            <div><div className="k k-mute" style={{ fontSize: 10 }}>{t.k}</div><div className="mono" style={{ fontSize: 13, marginTop: 6 }}>{t.f}</div></div>
            <div style={{ fontFamily: t.css, fontSize: `clamp(20px, 3.4vw, ${t.size}px)`, letterSpacing: t.ls, fontWeight: t.css.includes('grotesk') ? 500 : 400, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.s}</div>
            <Note>{t.note}</Note>
          </div>
        ))}
      </div>
      <div className="grid gc-scale" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)', borderTop: 0 }}>
        <div style={{ padding: '36px 24px' }}>
          <div className="k" style={{ marginBottom: 18 }}>Sheet 04 · Sandboxes</div>
          <div className="h" style={{ fontSize: 'clamp(36px, 5.4vw, 76px)' }}>Small computers,<br /><span style={{ color: C.mute }}>sealed at the boundary.</span></div>
          <p className="lede" style={{ marginTop: 22 }}>Each sandbox is a Cloud Hypervisor microVM with its own kernel. It boots in 400 ms, stops and resumes at any time, and bills by the second.</p>
        </div>
        <div style={{ padding: '36px 24px', display: 'grid', alignContent: 'space-between', gap: 24 }}>
          {[['96 / 0.98', 'Display'], ['48 / 1.0', 'Headline'], ['18 / 1.5', 'Lede'], ['11 / mono', 'Label']].map(([v, k]) => (
            <div key={k} style={{ display: 'flex', justifyContent: 'space-between', borderBottom: `1px solid ${C.ink}33`, paddingBottom: 8 }}>
              <span className="k">{k}</span><span className="mono" style={{ fontSize: 13 }}>{v}</span>
            </div>
          ))}
        </div>
      </div>
      <style>{`@media (max-width: 900px){ .gc .gc-type, .gc .gc-scale, .gc .gc-two{grid-template-columns:1fr!important; gap:12px!important} }`}</style>
    </Sheet>
  );
}

const SWATCH = [
  { n: 'Paper', h: C.paper, r: 'The ground. Every surface starts here.', fg: C.ink },
  { n: 'Card', h: C.card, r: 'Raised sheets, covers, panels.', fg: C.ink },
  { n: 'Ink', h: C.ink, r: 'Type, rules, line art, the mark.', fg: C.paper },
  { n: 'Signal', h: C.signal, r: 'The brand accent. Go, live, launch, the one thing to look at.', fg: C.ink },
  { n: 'Mission', h: C.mission, r: 'Data and trajectories. Never next to Signal.', fg: C.paper },
  { n: 'Caution', h: C.caution, r: 'Hazard only: stripes on fenced hosts, holds, failures.', fg: C.ink },
];

function Color() {
  return (
    <Sheet n="03" title="Colour" right="Paper, ink, one signal">
      <div className="gc-two" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 2fr)', gap: 40, marginBottom: 40 }}>
        <h2 className="h" style={{ fontSize: 'clamp(30px, 3.6vw, 48px)' }}>One accent per artifact.</h2>
        <Note>
          Paper and ink do the work. Each artifact — a cover, a poster, a screen — picks exactly one accent and uses it for exactly one
          job. Signal orange is the default because it reads as &ldquo;go&rdquo; against paper and survives photocopying. Mission blue
          is for data. Caution yellow is a third, earned colour: it only ever marks hazards, like the stripes on a fenced host.
        </Note>
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 180px), 1fr))' }}>
        {SWATCH.map((s) => (
          <div key={s.n}>
            <div style={{ height: 150, background: s.h, color: s.fg, padding: 14, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
              <span className="mono" style={{ fontSize: 12, fontWeight: 700 }}>{s.n}</span>
              <span className="mono" style={{ fontSize: 12 }}>{s.h.toUpperCase()}</span>
            </div>
            <div style={{ padding: 12 }}><Note>{s.r}</Note></div>
          </div>
        ))}
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', marginTop: 24 }}>
        {[C.signal, C.mission, C.caution].map((a, i) => (
          <div key={a} style={{ padding: 18 }}>
            <div className="k k-mute" style={{ marginBottom: 12 }}>{['Launch screen · signal', 'Usage chart · mission', 'Host incident · caution'][i]}</div>
            {i === 0 && <Countdown accent={a} />}
            {i === 1 && <Trajectory accent={a} compact />}
            {i === 2 && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
                {[0, 1, 2, 3].map((k) => (
                  <div key={k} style={{ height: 90, border: `1.5px solid ${C.ink}`, background: k === 2 ? `repeating-linear-gradient(-45deg, ${a} 0 8px, ${C.card} 8px 16px)` : C.card, display: 'grid', placeItems: 'end start', padding: 6 }}>
                    <span className="mono" style={{ fontSize: 10, background: C.card, padding: '0 3px' }}>H{k + 1}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </Sheet>
  );
}

const COVERS: { kind: CoverKind; title: [string, string?]; tag: string; accent: string }[] = [
  { kind: 'inference', title: ['Every inference', 'request, recorded'], tag: 'Inference', accent: C.mission },
  { kind: 'volumes', title: ['Volumes that merge', 'per file'], tag: 'Volumes', accent: C.signal },
  { kind: 'secret', title: ['A secret bound to', 'one sandbox'], tag: 'Security', accent: C.signal },
  { kind: 'fork', title: ['Snapshot & fork'], tag: 'Sandboxes', accent: C.mission },
  { kind: 'cold', title: ['Cold start in 400 ms'], tag: 'Sandboxes', accent: C.signal },
  { kind: 'fence', title: ['Hosts that fence a', 'stranded mount'], tag: 'Infrastructure', accent: C.caution },
];

function Imagery() {
  const plate = (title: string, n: string, child: React.ReactNode) => (
    <figure style={{ margin: 0 }}>
      <div style={{ padding: 18 }}>{child}</div>
      <figcaption className="cap"><span>{n} · {title}</span><span style={{ color: C.mute }}>Ground Control</span></figcaption>
    </figure>
  );
  return (
    <Sheet n="04" title="Imagery" right="Drawings, profiles, flight notes">
      <div className="gc-two" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 2fr)', gap: 40, marginBottom: 40 }}>
        <h2 className="h" style={{ fontSize: 'clamp(30px, 3.6vw, 48px)' }}>Drawn like hardware, read like telemetry.</h2>
        <Note>
          No renders, no glow. Imagery is technical drawing on paper: elevations with dimension lines, the product as a flight
          profile, the fleet in formation, checklists you could actually run. Every picture explains one real mechanism.
        </Note>
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))' }}>
        {plate('The compute unit', 'Fig. 1', <ComputeUnit />)}
        {plate('The launch stack', 'Fig. 2', <LaunchStack />)}
        {plate('Lifecycle as flight profile', 'Fig. 3', <Trajectory />)}
        {plate('The fleet in formation', 'Fig. 4', <Formation />)}
        {plate('Countdown', 'Fig. 5', <div style={{ padding: '40px 8px' }}><Countdown /></div>)}
        {plate('Launch checklist', 'Fig. 6', <div style={{ padding: '8px 4px' }}><Checklist /></div>)}
      </div>
      <div className="k" style={{ margin: '44px 0 14px' }}>Blog covers · flight notes</div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 380px), 1fr))' }}>
        {COVERS.map((c, i) => (
          <figure key={c.kind} style={{ margin: 0 }}>
            <Cover kind={c.kind} title={c.title} n={41 + i} tag={c.tag} accent={c.accent} />
            <figcaption className="cap"><span>{c.tag}</span><span style={{ color: C.mute }}>Oct {21 - i}, 2026</span></figcaption>
          </figure>
        ))}
      </div>
    </Sheet>
  );
}

function Homepage() {
  return (
    <Sheet n="05" title="Homepage" right="platinum.dev · hero">
      <div style={{ border: `1.5px solid ${C.ink}`, background: C.card, boxShadow: `10px 10px 0 ${C.ink}` }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderBottom: `1.5px solid ${C.ink}`, background: C.paper }}>
          {[0, 1, 2].map((i) => <span key={i} style={{ width: 10, height: 10, border: `1.5px solid ${C.ink}`, background: i === 0 ? C.signal : 'transparent' }} />)}
          <span className="mono" style={{ fontSize: 12, marginLeft: 12, padding: '3px 10px', border: `1px solid ${C.ink}55`, flex: 1, maxWidth: 420 }}>platinum.dev</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 24, padding: '16px 24px', borderBottom: `1px solid ${C.ink}33`, flexWrap: 'wrap' }}>
          <Wordmark size={12} />
          <nav className="gc-hide-sm" style={{ display: 'flex', gap: 22, marginLeft: 24 }}>
            {['Sandboxes', 'Volumes', 'Inference', 'Pricing', 'Docs'].map((l) => <span key={l} className="k" style={{ color: C.ink }}>{l}</span>)}
          </nav>
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            <span className="btn gc-hide-sm" style={{ height: 34 }}>Sign in</span>
            <span className="btn btn-ink" style={{ height: 34 }}>Launch a sandbox →</span>
          </span>
        </div>
        <div className="gc-hero" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 6fr) minmax(0, 5fr)' }}>
          <div style={{ padding: 'clamp(24px, 4vw, 56px)', borderRight: `1px solid ${C.ink}33` }}>
            <div className="k" style={{ marginBottom: 22 }}>The sandbox cloud for AI agents</div>
            <div className="h" style={{ fontSize: 'clamp(40px, 6vw, 88px)' }}>Launch a computer<br />for every agent.</div>
            <p className="lede" style={{ marginTop: 24 }}>Cloud Hypervisor microVMs that boot in 400 ms, pause and resume at any time, fork from a snapshot, and bill by the second.</p>
            <div style={{ display: 'flex', gap: 8, marginTop: 28, flexWrap: 'wrap' }}>
              <span className="btn btn-signal">Start for free →</span>
              <span className="btn">Read the docs</span>
            </div>
            <div className="mono" style={{ fontSize: 13, marginTop: 26, color: C.ink2 }}><span style={{ color: C.signal }}>$</span> npm install -g @platinum-dev/cli</div>
          </div>
          <div style={{ padding: 'clamp(16px, 3vw, 36px)', display: 'grid', gap: 18, alignContent: 'center', background: C.paper }}>
            <ComputeUnit />
            <div style={{ borderTop: `1.5px solid ${C.ink}`, paddingTop: 16 }}><Countdown /></div>
          </div>
        </div>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 180px), 1fr))', borderLeft: 0 }}>
          {[['400 ms', 'Cold start'], ['1 s', 'Billing step'], ['Fork', 'From any snapshot'], ['OpenAI', 'Compatible inference']].map(([v, k]) => (
            <div key={k} style={{ padding: '18px 22px' }}><div className="mono" style={{ fontSize: 26, fontWeight: 700, letterSpacing: '-0.03em' }}>{v}</div><div className="k k-mute" style={{ marginTop: 6 }}>{k}</div></div>
          ))}
        </div>
      </div>
      <style>{`@media (max-width: 900px){ .gc .gc-hero{grid-template-columns:1fr!important} }`}</style>
    </Sheet>
  );
}

function Applications() {
  return (
    <Sheet n="06" title="Applications" right="Poster · tee · social · patch">
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        {/* poster */}
        <figure style={{ margin: 0 }}>
          <div style={{ padding: 24, background: C.paper }}>
            <div style={{ aspectRatio: '1 / 1.414', background: C.card, border: `1.5px solid ${C.ink}`, padding: '7%', display: 'flex', flexDirection: 'column', boxShadow: `6px 6px 0 ${C.ink}` }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><Wordmark size={8} /><span className="mono" style={{ fontSize: 8 }}>NO. 01</span></div>
              <div style={{ flex: 1, display: 'grid', placeItems: 'center' }}><Patch size={200} /></div>
              <div className="h" style={{ fontSize: 'clamp(26px, 2.6vw, 38px)' }}>Every agent<br />gets a launch.</div>
              <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: `1.5px solid ${C.ink}`, marginTop: 14, paddingTop: 8 }}>
                <span className="mono" style={{ fontSize: 9 }}>T−00:00:00.400</span><span className="mono" style={{ fontSize: 9 }}>PLATINUM.DEV</span>
              </div>
            </div>
          </div>
          <figcaption className="cap"><span>Poster · A2</span><span style={{ color: C.mute }}>Paper stock</span></figcaption>
        </figure>
        {/* tee back print, flat */}
        <figure style={{ margin: 0 }}>
          <div style={{ padding: 24, background: '#1d1d1c', minHeight: '100%' }}>
            <div style={{ aspectRatio: '1 / 1.25', border: `1px dashed ${C.paper}55`, padding: '8%', color: C.paper, display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="wide" style={{ fontSize: 13, letterSpacing: '0.34em', textAlign: 'center' }}>PLATINUM</div>
              <div className="mono" style={{ fontSize: 9, textAlign: 'center', letterSpacing: '0.2em' }}>SANDBOX PROGRAM · FLIGHT MANUAL · REV. 01</div>
              <div style={{ flex: 1, display: 'grid', placeItems: 'center' }}><Patch size={180} /></div>
              <div style={{ display: 'grid', gap: 6 }}>
                {['01 CREATE   T+0.000', '02 RUNNING  T+0.400', '03 SNAPSHOT', '04 FORK ×100'].map((l, i) => (
                  <div key={l} className="mono" style={{ fontSize: 10, display: 'flex', justifyContent: 'space-between', borderTop: `1px solid ${C.paper}44`, paddingTop: 5 }}>
                    <span style={{ whiteSpace: 'pre' }}>{l}</span><span style={{ color: i === 1 ? C.signal : C.paper }}>{i < 2 ? 'GO' : '—'}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
          <figcaption className="cap"><span>Tee · back print, flat</span><span style={{ color: C.mute }}>Paper ink + signal on washed black</span></figcaption>
        </figure>
        {/* social card */}
        <figure style={{ margin: 0 }}>
          <div style={{ padding: 24, background: C.paper, display: 'grid', alignContent: 'center', height: '100%' }}>
            <div style={{ aspectRatio: '1200 / 630', background: C.card, border: `1.5px solid ${C.ink}`, display: 'grid', gridTemplateColumns: '1.3fr 1fr', overflow: 'hidden' }}>
              <div style={{ padding: '8%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                <Wordmark size={7} />
                <div className="h" style={{ fontSize: 'clamp(12px, 1.2vw, 18px)', lineHeight: 1.08 }}>Snapshot &amp; fork:<br />one state, a hundred runs.</div>
                <span className="mono" style={{ fontSize: 8 }}>FLIGHT NOTE 044 · SANDBOXES</span>
              </div>
              <div style={{ background: C.signal, display: 'grid', placeItems: 'center', padding: 10 }}><Patch size={110} accent={C.paper} /></div>
            </div>
            <div className="mono" style={{ fontSize: 10, color: C.mute, marginTop: 10 }}>1200 × 630</div>
          </div>
          <figcaption className="cap"><span>Social card</span><span style={{ color: C.mute }}>OG / X / LinkedIn</span></figcaption>
        </figure>
        {/* patch */}
        <figure style={{ margin: 0 }}>
          <div style={{ padding: 24, background: C.paper, display: 'grid', placeItems: 'center', height: '100%' }}>
            <Patch size={280} accent={C.mission} top="PLATINUM · VOLUMES" bottom="COMMIT · PULL · PER FILE" />
          </div>
          <figcaption className="cap"><span>Patch · 3 in, embroidered</span><span style={{ color: C.mute }}>Product variant: Volumes</span></figcaption>
        </figure>
      </div>
    </Sheet>
  );
}

function Merch() {
  return (
    <section id="merch">
      <Sheet n="07" title="Supply · Drop 01" right="Flat prints + mockups">
        <div className="gc-two" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 2fr)', gap: 40, marginBottom: 40 }}>
          <h2 className="h" style={{ fontSize: 'clamp(30px, 3.6vw, 48px)' }}>Issued, not merchandised.</h2>
          <Note>
            Garments read like kit issued to a launch crew: ecru cotton printed in ink with the technical drawing, washed black with the
            launch sequence, a cap with the program patch. Each carries one accent at most.
          </Note>
        </div>
        <MerchDrop />
      </Sheet>
    </section>
  );
}

function Rationale() {
  return (
    <Sheet n="08" title="Rationale & risks" right="Why this, what could go wrong">
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))' }}>
        <div style={{ padding: 24 }}>
          <div className="k" style={{ marginBottom: 14 }}>Why</div>
          <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 10, fontSize: 15, lineHeight: 1.5 }}>
            <li>Every AI-infra brand is dark mode with a glow. Paper is instantly ownable.</li>
            <li>Space is already ours: the satellite on the homepage, the rocket at sign-in. This makes it a system.</li>
            <li>The product is a lifecycle — create, run, pause, fork. A flight profile explains it without words.</li>
            <li>Checklists and countdowns are honest: they are real commands and real timings.</li>
          </ul>
        </div>
        <div style={{ padding: 24 }}>
          <div className="k" style={{ marginBottom: 14 }}>Risks</div>
          <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 10, fontSize: 15, lineHeight: 1.5 }}>
            <li>Retro pastiche. Mitigation: no worm logos, no fake wear, no period photography; modern type and grid.</li>
            <li>Light-only feels off in the dashboard. Mitigation: ink surfaces exist; the product UI can stay dark.</li>
            <li>Signal orange is common in dev tools. Mitigation: it is rationed to one job per artifact.</li>
            <li>Space metaphors can get cute. Rule: every drawing maps to a real mechanism or it does not ship.</li>
          </ul>
        </div>
        <div style={{ padding: 24, display: 'grid', alignContent: 'space-between', gap: 24, background: C.ink, color: C.paper }}>
          <div className="k" style={{ color: C.paper }}>Verdict</div>
          <div className="h" style={{ fontSize: 34 }}>Run the sandbox cloud like ground control runs a launch: calm, exact, on paper.</div>
          <Wordmark size={11} />
        </div>
      </div>
    </Sheet>
  );
}

export default function Board() {
  return (
    <div className="gc">
      <AnnounceBar />
      <Header />
      <Title />
      <Logo />
      <Type />
      <Color />
      <Imagery />
      <Homepage />
      <Applications />
      <Merch />
      <Rationale />
      <Footer />
    </div>
  );
}
