'use client';

// Phosphor homepage mock on the shared skeleton: announcement bar, numbered
// tabs, full-bleed hero, spec wall, a banner + visual per product with
// numbered plates and 1.1 / 1.2 sub-points, agent swarms, the log, footer.

import { AsciiPlate, RAMP_BLOCK, Scope } from '../ascii';
import { CursorMark, SplitFlap, Typed } from '../bits';
import { Announce, CoverCard, Footer, Header } from '../_chrome';
import { A, FEATURES, G, I, POSTS, SPECS } from '../_data';
import type { GenId } from '../../../_kit/gen';

function Banner({ id, c, title, soft, gen, seed, ramp, ctas, children, tag }: { id: string; c: string; title: string; soft: string; gen: GenId; seed: number; ramp?: string; ctas: string[]; children?: React.ReactNode; tag?: string }) {
  return (
    <section id={id} className="wrap" style={{ paddingTop: 96, scrollMarginTop: 70, ['--c' as string]: c }}>
      <div style={{ border: '1px solid var(--grat-2)' }}>
        <div className="ph-banner" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 5fr) minmax(0, 7fr)' }}>
          <div style={{ padding: 'clamp(22px, 3vw, 34px)', display: 'flex', flexDirection: 'column', gap: 22 }}>
            {tag && <span className="pix" style={{ color: c, border: `1px solid ${c}`, padding: '3px 7px', alignSelf: 'flex-start' }}>{tag}</span>}
            <h2 style={{ margin: 0, fontWeight: 300, fontSize: 'clamp(24px, 2.6vw, 34px)', lineHeight: 1.2, letterSpacing: '-0.02em', color: 'var(--hot)' }}>
              <span className="disp glow" style={{ fontSize: '0.86em' }}>{title}</span> <span style={{ color: 'var(--dim)' }}>{soft}</span>
            </h2>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'auto' }}>
              {ctas.map((t, i) => <a key={t} href="/docs" className={`btn${i === 0 ? ' btn-fill' : ''}`}>{t}{i === 0 ? ' ›' : ''}</a>)}
            </div>
          </div>
          <AsciiPlate gen={gen} seed={seed} color={c} cell={10} ramp={ramp} style={{ minHeight: 260, borderLeft: '1px solid var(--grat-2)' }} />
        </div>
        {children}
      </div>
    </section>
  );
}

/** The four sandbox plates' visuals: a live readout per feature. */
function FeatArt({ i }: { i: number }) {
  if (i === 0) return <Scope color={G} style={{ height: '100%' }} />;
  if (i === 1) return (
    <div style={{ height: '100%', display: 'grid', placeItems: 'center', gap: 8 }}>
      <div style={{ display: 'grid', gap: 8, justifyItems: 'center' }}>
        <SplitFlap width={8} size={20} targets={['RUNNING', 'PAUSED', 'RESUMED', 'STOPPED']} interval={2400} />
        <span className="pix" style={{ color: 'var(--dim)' }}>state · billed only while running</span>
      </div>
    </div>
  );
  if (i === 2) return <AsciiPlate gen="swarm" seed={33} color={G} cell={8} style={{ height: '100%' }} />;
  return <AsciiPlate gen="circuit" seed={1640} color={G} cell={8} style={{ height: '100%' }} />;
}

export default function Home() {
  const featured = POSTS[3], list = [POSTS[0], POSTS[4], POSTS[5]], cards = [POSTS[1], POSTS[10], POSTS[8]];
  return (
    <div className="ph">
      <Announce />
      <Header on="Sandboxes" />

      {/* hero: full-bleed compute unit in glyphs */}
      <section style={{ position: 'relative', minHeight: 'min(88vh, 820px)', borderBottom: '1px solid var(--grat-2)', ['--c' as string]: G }}>
        <AsciiPlate gen="satellite" seed={78} color={G} cell={12} style={{ position: 'absolute', inset: 0 }} />
        <div style={{ position: 'absolute', inset: 0, zIndex: 4, background: 'linear-gradient(90deg, rgba(5,7,6,.95) 0%, rgba(5,7,6,.7) 38%, rgba(5,7,6,0) 66%)' }} />
        <div className="wrap ph-herorow" style={{ position: 'relative', zIndex: 5, minHeight: 'min(88vh, 820px)', display: 'flex', alignItems: 'flex-end', gap: 40, paddingBottom: 48 }}>
          <div style={{ flex: 1, minWidth: 0, maxWidth: 640 }}>
            <div className="lbl" style={{ color: G }}>The sandbox cloud for AI agents</div>
            <h1 className="disp glow" style={{ fontSize: 'clamp(34px, 5.4vw, 76px)', margin: '18px 0 0' }}>Boot in<br />400 ms.</h1>
            <p className="lede" style={{ marginTop: 20, fontSize: 18 }}>Small, powerful computers for AI agents. Each one is a microVM with its own kernel. Stop and resume at any time; billed by the second.</p>
            <div style={{ display: 'flex', gap: 6, marginTop: 26, flexWrap: 'wrap' }}>
              <a href="/dashboard" className="btn btn-fill">Start building ›</a>
              <a href="/contact" className="btn">Book a call</a>
            </div>
            <div style={{ marginTop: 22, fontSize: 14 }}><span style={{ color: G }}>$</span> npm install -g @platinum-dev/cli</div>
          </div>
          <div className="ph-hide-md" style={{ width: 340, padding: 16, border: '1px solid var(--grat-2)', background: 'rgba(5,7,6,.85)' }}>
            <div className="pix" style={{ color: G, marginBottom: 10 }}>CH1 · console</div>
            <div style={{ minHeight: 190 }}><Typed color={G} /></div>
          </div>
        </div>
        <style>{`@media (max-width: 960px){ .ph .ph-hide-md{display:none!important} }`}</style>
      </section>

      {/* spec wall */}
      <section className="wrap" style={{ paddingTop: 40 }}>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))' }}>
          {SPECS.map((s) => (
            <div key={s.v} style={{ padding: '22px 20px', minHeight: 116, display: 'grid', alignContent: 'space-between', gap: 14 }}>
              <span className="disp hot" style={{ fontSize: 20, ['--c' as string]: G }}>{s.v}</span>
              <span style={{ fontSize: 12, color: 'var(--dim)', lineHeight: 1.45 }}>{s.k}</span>
            </div>
          ))}
        </div>
      </section>

      <Banner id="sandboxes" c={G} title="Sandboxes." soft="MicroVMs that boot in 400 ms, for every agent you run." gen="boot" seed={400} ramp={RAMP_BLOCK} ctas={['Start building', 'Read the docs']}>
        <div className="ph-feats" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', borderTop: '1px solid var(--grat-2)' }}>
          {FEATURES.map((f, i) => (
            <div key={f.n} style={{ borderRight: i % 2 === 0 ? '1px solid var(--grat-2)' : 0, borderBottom: i < 2 ? '1px solid var(--grat-2)' : 0, display: 'grid', gridTemplateRows: '220px auto' }}>
              <div style={{ position: 'relative', borderBottom: '1px solid var(--grat-2)' }}>
                <span className="pix" style={{ position: 'absolute', top: 10, left: 12, zIndex: 6, color: 'var(--dim)' }}>Fig. {i + 1} · CH{i + 1}</span>
                <FeatArt i={i} />
              </div>
              <div style={{ padding: 22, display: 'grid', gap: 16 }}>
                <div className="ph-featbody" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 20 }}>
                  <div>
                    <h3 style={{ margin: 0, fontWeight: 400, fontSize: 18, color: 'var(--hot)' }}><span className="pix" style={{ color: G, marginRight: 10 }}>{f.n}</span>{f.h}</h3>
                    <p style={{ margin: '10px 0 0', fontSize: 14, lineHeight: 1.55, color: 'var(--dim)' }}>{f.p}</p>
                  </div>
                  <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                    {f.pts.map((t, j) => <li key={t} style={{ display: 'flex', gap: 10, fontSize: 13, padding: '6px 0', borderTop: '1px solid var(--grat)' }}><span className="pix" style={{ color: 'var(--dim)', paddingTop: 2 }}>{i + 1}.{j + 1}</span>{t}</li>)}
                  </ul>
                </div>
                <a href="/docs" className="btn" style={{ justifySelf: 'start' }}>{f.cta} ›</a>
              </div>
            </div>
          ))}
        </div>
      </Banner>

      <Banner id="swarms" c={G} title="Agent swarms." soft="One snapshot, forked into a fleet of agents. None of them touching." gen="swarm" seed={9} ctas={['Fork a sandbox', 'Agents guide']}>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', border: 0, borderTop: '1px solid var(--grat-2)' }}>
          {[['One state, many runs', 'Snapshot a prepared sandbox and fork it into identical parallel runs for evals and search.', 'pt sandbox fork <id>'],
            ['Any harness', 'Codex, Claude Code, OpenCode, Pi: the harness runs as-is, one sandbox per agent.', 'pt sandbox create -t pt-base'],
            ['Sealed apart', 'Each agent has its own kernel, disk and egress rules. A secret bound to one sandbox stays there.', 'pt sandbox snapshot <id>']].map(([h, p, cmd]) => (
            <div key={h} className="cell-pad" style={{ display: 'grid', gap: 10 }}>
              <div style={{ fontSize: 16, color: 'var(--hot)' }}>{h}</div>
              <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: 'var(--dim)' }}>{p}</p>
              <code style={{ fontSize: 12, padding: '8px 10px', background: 'var(--glass)', border: '1px solid var(--grat)' }}><span style={{ color: G }}>$</span> {cmd}</code>
            </div>
          ))}
        </div>
      </Banner>

      <Banner id="volumes" c={A} title="Volumes." soft="One filesystem, mounted into any sandbox, kept when the sandbox is gone." gen="contour" seed={1268} ctas={['Create a volume']}>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', border: 0, borderTop: '1px solid var(--grat-2)' }}>
          {[['Mount anywhere', 'Attach a volume at create time. Every sandbox that mounts it sees the same files.', 'pt sandbox create -v data:/data'],
            ['Commit and pull', "Commit a sandbox's changes, pull everyone else's. The last writer wins, file by file.", 'pt vol create data'],
            ['No sandbox required', "Read and write a volume's files straight from the API, with nothing running.", 'pt vol info data']].map(([h, p, cmd], i) => (
            <div key={h} className="cell-pad" style={{ display: 'grid', gap: 10 }}>
              <div style={{ fontSize: 16, color: 'var(--hot)' }}><span className="pix" style={{ color: A, marginRight: 10 }}>2.{i + 1}</span>{h}</div>
              <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: 'var(--dim)' }}>{p}</p>
              <code style={{ fontSize: 12, padding: '8px 10px', background: 'var(--glass)', border: '1px solid var(--grat)' }}><span style={{ color: A }}>$</span> {cmd}</code>
            </div>
          ))}
        </div>
      </Banner>

      <Banner id="inference" c={I} tag="Early access" title="Inference." soft="Open models through one OpenAI-compatible API, next to your sandboxes." gen="streaks" seed={1839} ctas={['Try the API', 'Book a call']}>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', border: 0, borderTop: '1px solid var(--grat-2)' }}>
          {[['One API', 'Point any OpenAI SDK at Platinum. Streaming, tools and reasoning efforts per model.'],
            ['Zero retention', 'Named models run with no data retention and no data collection.'],
            ['One price per model', "The model maker's standard per-token price, every hour of the day, on one bill with your sandboxes."]].map(([h, p], i) => (
            <div key={h} className="cell-pad" style={{ display: 'grid', gap: 10 }}>
              <div style={{ fontSize: 16, color: 'var(--hot)' }}><span className="pix" style={{ color: I, marginRight: 10 }}>3.{i + 1}</span>{h}</div>
              <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: 'var(--dim)' }}>{p}</p>
            </div>
          ))}
        </div>
      </Banner>

      {/* the log */}
      <section id="log" className="wrap" style={{ paddingTop: 96, ['--c' as string]: G }}>
        <div style={{ border: '1px solid var(--grat-2)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 20, padding: '24px 22px', borderBottom: '1px solid var(--grat-2)', flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0, fontWeight: 300, fontSize: 'clamp(24px, 2.6vw, 34px)', color: 'var(--hot)' }}><span className="disp glow" style={{ fontSize: '0.86em' }}>Log.</span> <span style={{ color: 'var(--dim)' }}>Notes from running a sandbox cloud.</span></h2>
            <a href="/brand/explorations/phosphor/blog" className="btn btn-fill" style={{ marginLeft: 'auto' }}>Read the log ›</a>
          </div>
          <div className="ph-logtop" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 3fr) minmax(0, 2fr)' }}>
            <div style={{ borderRight: '1px solid var(--grat-2)' }}><CoverCard p={featured} big still={false} /></div>
            <div>
              {list.map((p) => (
                <a key={p.slug} href={`/brand/explorations/phosphor/blog#${p.slug}`} style={{ display: 'flex', gap: 12, padding: '20px 18px', borderBottom: '1px solid var(--grat-2)' }}>
                  <CursorMark size={10} color="var(--dim)" />
                  <div>
                    <div style={{ fontSize: 14, color: 'var(--hot)', lineHeight: 1.4 }}>{p.title}</div>
                    <div className="pix" style={{ color: 'var(--dim)', marginTop: 8 }}>{p.product} · {p.date}</div>
                  </div>
                </a>
              ))}
            </div>
          </div>
          <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', border: 0, borderTop: '1px solid var(--grat-2)' }}>
            {cards.map((p) => <CoverCard key={p.slug} p={p} />)}
          </div>
        </div>
      </section>

      <Footer />
      <style>{`@media (max-width: 960px){ .ph .ph-banner, .ph .ph-logtop{grid-template-columns:1fr!important} .ph .ph-feats{grid-template-columns:1fr!important} .ph .ph-feats > div{border-right:0!important; border-bottom:1px solid var(--grat-2)!important} } @media (max-width: 560px){ .ph .ph-featbody{grid-template-columns:1fr!important} }`}</style>
    </div>
  );
}
