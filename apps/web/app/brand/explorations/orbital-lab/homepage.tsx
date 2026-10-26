'use client';

// The Orbital Lab homepage: the lab grammar (announcement bar, indexed tabs,
// full-bleed hero plate, spec wall, a banner + visual per product, numbered
// FIG. features, research covers, dotted footer) carried by Platinum's space
// subjects, one signal accent per product line. Platinum facts only.

import Plate from '../../_kit/plate';
import { PtMark, Wordmark } from '../../_kit/mark';
import { BootFig, EgressFig, ForkFig, LifecycleFig, VolumeFig } from '../../concepts/lab/_parts/diagrams';
import LabCover, { type LabCoverSpec } from './lab-cover';
import { ACC, POSTS } from './system';

const LOG = '/brand/explorations/orbital-lab/blog';

const TABS = [
  { k: 'Sandboxes', a: ACC.phos }, { k: 'Volumes', a: ACC.cob }, { k: 'Inference', a: ACC.emb }, { k: 'Fleet', a: ACC.vio },
];

const SPECS = [
  { v: '400 ms', k: 'Cold start, create to running', c: 'Docs' },
  { v: '1 s', k: 'Billed by the second', c: 'Pricing' },
  { v: 'Stop ⇄ Resume', k: 'Pick up exactly where it was', c: 'Docs' },
  { v: 'Snapshot → Fork', k: 'One state, hundreds of identical runs', c: 'Docs' },
  { v: 'Egress', k: 'Allowlists; secrets reach only their host', c: 'Docs' },
  { v: 'Codex · Claude Code', k: 'Any agent harness runs as-is', c: 'Agents' },
  { v: 'OpenCode · Pi', k: 'Bring the harness, keep the box', c: 'Agents' },
  { v: 'Any image', k: 'Templates from an image or a Dockerfile', c: 'Docs' },
  { v: 'TS · Python', k: 'SDKs, plus the pt CLI', c: 'SDK' },
  { v: 'Ports → URLs', k: 'Signed preview URLs per port', c: 'Docs' },
];

const FEATURES = [
  { n: '01', h: 'Boot', Art: BootFig, p: 'A full Cloud Hypervisor microVM, not a container: its own kernel, its own disk, running in 400 ms.', pts: ['Hardware isolation per sandbox', 'Templates from any image or Dockerfile', 'CPU, RAM and disk sized per sandbox'], cta: 'Create a sandbox' },
  { n: '02', h: 'Stop & resume', Art: LifecycleFig, p: 'Stop a sandbox while the agent thinks. Resume it when it acts. Pay only while it runs.', pts: ['Pause, resume, stop, start, archive', 'Per-second billing for running time', 'Exposed ports wake a paused sandbox'], cta: 'Read the lifecycle' },
  { n: '03', h: 'Snapshot & fork', Art: ForkFig, p: 'Freeze one state and fork it into identical parallel runs for evals and search.', pts: ['Point-in-time disk snapshots', 'Fork a running sandbox', 'Restore from any snapshot'], cta: 'Fork a sandbox' },
  { n: '04', h: 'Egress control', Art: EgressFig, p: 'Decide what a sandbox can reach. Bind a secret and only its exact HTTPS host ever sees it.', pts: ['Allowlists by host, CIDR or wildcard', 'Secrets bound per sandbox', 'Signed preview URLs per port'], cta: 'Lock down egress' },
];

/** Announcement bar + indexed nav, shared by the homepage and the log. */
export function SiteHeader({ active }: { active?: string }) {
  return (
    <>
      <div className="ol-ann"><span className="tag" style={{ color: ACC.emb }}>New</span> Inference: one OpenAI-compatible API for open models, next to your sandboxes ↗</div>
      <header className="ol-nav">
        <a href="/brand/explorations/orbital-lab/site" style={{ color: 'var(--paper)' }}><Wordmark size={12} /></a>
        <nav className="ol-tabs hide-md">
          {TABS.map((t, i) => (
            <span key={t.k} className="itab" data-on={active === t.k ? '1' : '0'} style={{ ['--a' as string]: t.a }}><span>{t.k}</span><span className="ix">0{i + 1}</span></span>
          ))}
        </nav>
        <div className="ol-nav-r">
          <span className="navlink hide-md">Docs</span><a href={LOG} className="navlink hide-md">Log</a><span className="navlink hide-md">Pricing</span>
          <span className="btn btn-line">Log in</span><Btn solid>Start building</Btn>
        </div>
      </header>
    </>
  );
}

function Btn({ children, solid }: { children: React.ReactNode; solid?: boolean }) {
  return <span className={`btn ${solid ? 'btn-solid' : 'btn-ghost'}`}>{children}{solid && <span className="chev">›</span>}</span>;
}

function Cover({ spec, aspect = '16 / 9' }: { spec: LabCoverSpec; aspect?: string }) {
  return <div className="plate" style={{ aspectRatio: aspect }}><LabCover spec={spec} /></div>;
}

export default function Homepage({ standalone }: { standalone?: boolean }) {
  const [featured, ...rest] = POSTS;
  return (
    <div className={`ol-hp${standalone ? ' ol-standalone' : ''}`}>
      <SiteHeader active="Sandboxes" />

      {/* hero */}
      <section className="ol-hero">
        <div className="ol-hero-art"><Plate gen="satellite" seed={78} accent={ACC.phos} t0={5} /></div>
        <div className="ol-hero-fade" />
        <div className="ol-hero-in">
          <div style={{ maxWidth: 620 }}>
            <div className="label">The sandbox cloud for AI agents</div>
            <h1 className="tt" style={{ fontSize: 'clamp(40px, 5.6vw, 76px)', margin: '14px 0 18px' }}>One computer<br />per agent.</h1>
            <p className="lede" style={{ margin: 0 }}>Small, powerful machines for AI agents. MicroVMs that boot in 400 ms, stop and resume at any time, and bill by the second.</p>
            <div style={{ display: 'flex', gap: 4, marginTop: 26 }}><Btn solid>Start building</Btn><Btn>Book a call</Btn></div>
            <div className="code" style={{ marginTop: 20 }}><span className="p">$</span> npm install -g @platinum-dev/cli</div>
          </div>
          <dl className="ol-readout hide-md">
            <dt>Object</dt><dd>Compute unit</dd>
            <dt>Scale</dt><dd className="doto" style={{ fontSize: 18 }}>1.0 m</dd>
            <dt>Boot</dt><dd className="doto" style={{ fontSize: 18 }}>400 ms</dd>
            <dt>Kernel</dt><dd>its own</dd>
            <dt style={{ color: ACC.phos }}>Status</dt><dd style={{ color: ACC.phos }}>● running</dd>
          </dl>
        </div>
      </section>

      <div className="ol-pad">
        <div className="cells ol-specs">
          {SPECS.map((s) => (
            <div key={s.v} className="ol-spec"><span className="corner">{s.c} ↗</span><span className="v">{s.v}</span><span className="k">{s.k}</span></div>
          ))}
        </div>

        {/* sandboxes */}
        <section className="ol-banner" style={{ ['--accent' as string]: ACC.phos }}>
          <div className="ol-banner-head">
            <h2 className="tt ol-h2">Sandboxes. <span className="soft">A microVM for every agent you run, booted in 400 ms.</span></h2>
            <div style={{ display: 'flex', gap: 4 }}><Btn solid>Start building</Btn><Btn>Read the docs</Btn></div>
          </div>
          <div className="ol-banner-art"><Plate gen="streaks" seed={400} accent={ACC.phos} /></div>
        </section>
        <div className="cells ol-feats" style={{ ['--accent' as string]: ACC.phos }}>
          {FEATURES.map(({ n, h, Art, p, pts, cta }, i) => (
            <div key={n} className="ol-feat">
              <span className="fig">FIG. {i + 1}</span>
              <div className="art"><Art /></div>
              <div className="body">
                <div><h3><span className="n">{n}</span>{h}</h3><p>{p}</p></div>
                <ul>{pts.map((t, j) => <li key={t}><span>{i + 1}.{j + 1}</span>{t}</li>)}</ul>
              </div>
              <div className="act"><Btn solid>{cta}</Btn></div>
            </div>
          ))}
        </div>

        {/* fleet */}
        <section className="ol-banner ol-side" style={{ ['--accent' as string]: ACC.vio }}>
          <div className="ol-banner-head">
            <span className="tag" style={{ color: ACC.vio }}>Agent swarms</span>
            <h2 className="tt ol-h2" style={{ marginTop: 14 }}>Fleet. <span className="soft">Fork one snapshot into a hundred agents. None of them touch.</span></h2>
            <div style={{ display: 'flex', gap: 4 }}><Btn solid>Fork a fleet</Btn></div>
            <div className="ol-fleet-stats">
              {[['×100', 'forks of one snapshot'], ['1 : 1', 'agent to sandbox'], ['0', 'shared kernels']].map(([v, k]) => (
                <div key={k}><div className="doto" style={{ fontSize: 30, color: 'var(--paper)' }}>{v}</div><div className="meta" style={{ marginTop: 6 }}>{k}</div></div>
              ))}
            </div>
          </div>
          <div className="ol-banner-art"><Plate gen="swarm" seed={9} accent={ACC.vio} /></div>
        </section>
        <div className="cells ol-tri">
          <div><h4>Evals at width</h4><p>Snapshot a prepared environment once; fork it per task and score every run on identical state.</p><pre><span className="p">$</span> pt sandbox fork &lt;id&gt;</pre></div>
          <div><h4>Any harness</h4><p>Codex, Claude Code, OpenCode, Pi: each agent gets its own box and runs unmodified.</p><pre><span className="p">$</span> pt sandbox create -t pt-base</pre></div>
          <div><h4>Paid by the second</h4><p>A fleet that idles costs nothing while stopped. Resume the ones that still have work.</p><pre><span className="p">$</span> pt sandbox resume &lt;id&gt;</pre></div>
        </div>

        {/* volumes */}
        <section className="ol-banner ol-side" style={{ ['--accent' as string]: ACC.cob }}>
          <div className="ol-banner-head">
            <h2 className="tt ol-h2">Volumes. <span className="soft">One filesystem, mounted into any sandbox, kept when the sandbox is gone.</span></h2>
            <div style={{ display: 'flex', gap: 4 }}><Btn solid>Create a volume</Btn></div>
            <div style={{ height: 190, marginTop: 24, maxWidth: 460 }}><VolumeFig /></div>
          </div>
          <div className="ol-banner-art"><Plate gen="lattice" seed={1268} accent={ACC.cob} /></div>
        </section>
        <div className="cells ol-tri">
          <div><h4>Mount anywhere</h4><p>Attach a volume at create time. Every sandbox that mounts it sees the same files.</p><pre><span className="p">$</span> pt sandbox create -v data:/data</pre></div>
          <div><h4>Commit and pull</h4><p>Commit a sandbox&apos;s changes, pull everyone else&apos;s. The last writer wins, file by file.</p><pre><span className="p">$</span> pt vol create data</pre></div>
          <div><h4>No sandbox required</h4><p>Read and write a volume&apos;s files straight from the API, with nothing running.</p><pre><span className="p">$</span> pt vol info data</pre></div>
        </div>

        {/* inference */}
        <section className="ol-banner" style={{ ['--accent' as string]: ACC.emb }}>
          <div className="ol-banner-art" style={{ position: 'absolute', inset: 0, height: 'auto', margin: 0 }}><Plate gen="rocket" seed={1839} accent={ACC.emb} /></div>
          <div className="ol-veil" />
          <div className="ol-banner-head" style={{ padding: '30px 24px 36px', minHeight: 300 }}>
            <span className="tag" style={{ color: ACC.emb }}>Early access</span>
            <h2 className="tt ol-h2" style={{ marginTop: 16 }}>Inference. <span className="soft">Open models through one OpenAI-compatible API, next to your sandboxes.</span></h2>
            <div style={{ display: 'flex', gap: 4 }}><Btn solid>Try the API</Btn><Btn>Book a call</Btn></div>
          </div>
        </section>
        <div className="cells ol-tri">
          <div><h4>One API</h4><p>Point any OpenAI SDK at Platinum. Streaming and tools on the same endpoint.</p></div>
          <div><h4>Zero retention</h4><p>Named models run with no data retention.</p></div>
          <div><h4>One price per model</h4><p>The model maker&apos;s standard price, every hour of the day, on one bill with your sandboxes.</p></div>
        </div>

        {/* research */}
        <section className="ol-banner" style={{ borderBottom: 0 }}>
          <div className="ol-banner-head" style={{ paddingBottom: 26, display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 20, flexWrap: 'wrap' }}>
            <h2 className="tt ol-h2" style={{ margin: 0 }}>Research. <span className="soft">Notes from running a sandbox cloud in orbit.</span></h2>
            <a href={LOG}><Btn solid>Discover</Btn></a>
          </div>
        </section>
        <div className="cells ol-research">
          <div>
            <Cover spec={featured} aspect="2.1 / 1" />
            <div style={{ padding: '18px 22px 24px' }}>
              <span className="tag">Research</span>
              <div className="tt" style={{ fontSize: 22, marginTop: 12, lineHeight: 1.25 }}>{featured.headline}</div>
            </div>
          </div>
          <div className="ol-rlist">
            {rest.slice(0, 3).map((c) => (
              <a key={c.title} href={LOG}><div><div className="t">{c.headline}</div><div className="d">{c.kicker?.toLowerCase()} · {c.date.toLowerCase()}</div></div><span className="go">›</span></a>
            ))}
            <a href={LOG} style={{ justifyContent: 'center', display: 'flex', borderBottom: 0 }}><span className="navlink">View all posts ›</span></a>
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '56px 0 16px' }}>
          <h3 className="tt" style={{ margin: 0, fontSize: 22 }}>Latest research.</h3><a href={LOG}><Btn solid>See all</Btn></a>
        </div>
        <div className="cells ol-latest">
          {rest.slice(3, 6).map((c) => (
            <a key={c.title} href={LOG} className="ol-post">
              <Cover spec={c} />
              <div className="m"><span className="tag">{c.kicker}</span><span className="meta">{c.date}</span></div>
              <div className="t">{c.headline}</div>
            </a>
          ))}
        </div>
      </div>

      <footer className="ol-foot">
        <div className="ol-pad ol-foot-grid">
          <div>
            <div className="dot-type" style={{ fontSize: 'clamp(40px, 6.4vw, 96px)' }}>One computer<br />per agent.</div>
            <div style={{ display: 'flex', gap: 4, marginTop: 28 }}><Btn solid>Start building</Btn><Btn>Book a call</Btn></div>
          </div>
          <div className="ol-foot-cols">
            {[['Platform', ['Sandboxes', 'Volumes', 'Inference', 'Fleet']], ['Resources', ['Docs', 'CLI', 'Log', 'Status']], ['Company', ['Brand', 'Supply', 'Contact']]].map(([h, l]) => (
              <div key={h as string}>
                <div className="label label-dim" style={{ marginBottom: 14 }}>{h}</div>
                {(l as string[]).map((x) => <div key={x} className="navlink" style={{ fontSize: 11, padding: '4px 0' }}>{x}</div>)}
              </div>
            ))}
          </div>
        </div>
        <div className="ol-pad" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '28px 0 32px', color: 'var(--mute)' }}>
          <span style={{ color: 'var(--paper)' }}><PtMark size={16} /></span><span className="meta">© 2026 Kortix · Platinum</span>
        </div>
      </footer>
    </div>
  );
}
