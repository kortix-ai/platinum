// /brand/concepts/lab — the Prime-inspired homepage concept (work in progress). Page
// grammar (indexed tabs, hairline cells, FIG. plates, banner + visual per
// product) carried into Platinum, with only Platinum's own facts: no
// customer logos, investors or quotes we do not have.

import type { Metadata } from 'next';
import Plate from '../../_kit/plate';
import { ConceptBar, Header, Footer } from './_parts/chrome';
import { BootFig, LifecycleFig, ForkFig, EgressFig, VolumeFig } from './_parts/diagrams';
import { PostCard } from './_parts/post-card';
import { POSTS } from './_parts/posts';
import './site.css';

export const metadata: Metadata = {
  title: 'Lab concept',
  description: 'The Platinum homepage in the v2 brand system. A concept, not live.',
  robots: { index: false },
};

const SPECS = [
  { v: '400 ms', k: 'Cold start, create to running', c: 'Docs' },
  { v: '1 s', k: 'Billed by the second', c: 'Pricing' },
  { v: 'Pause ⇄ Resume', k: 'Stop at any time, pick up where it was', c: 'Docs' },
  { v: 'Snapshot → Fork', k: 'One state, hundreds of identical runs', c: 'Docs' },
  { v: 'Egress', k: 'Allowlists; secrets reach only their host', c: 'Docs' },
  { v: 'Codex · Claude Code', k: 'Any agent harness runs as-is', c: 'Agents' },
  { v: 'OpenCode · Pi', k: 'Bring the harness, keep the box', c: 'Agents' },
  { v: 'Any image', k: 'Templates from an image or a Dockerfile', c: 'Docs' },
  { v: 'TS · Python', k: 'SDKs, plus the pt CLI', c: 'SDK' },
  { v: 'Ports → URLs', k: 'Expose a port, share the URL', c: 'Docs' },
];

const FEATURES = [
  {
    n: '01', h: 'Boot', fig: 'FIG. 1', Art: BootFig,
    p: 'A full microVM, not a container: its own kernel, its own disk, running in 400 ms.',
    pts: ['Hardware isolation per sandbox', 'Templates from any image or Dockerfile', 'CPU, RAM and disk sized per sandbox'],
    cta: 'Create a sandbox',
  },
  {
    n: '02', h: 'Pause & resume', fig: 'FIG. 2', Art: LifecycleFig,
    p: 'Stop a sandbox when the agent thinks. Resume it when it acts. Pay only while it runs.',
    pts: ['Pause, resume, stop, start, archive', 'Per-second billing for running time', 'Exposed ports wake a paused sandbox'],
    cta: 'Read the lifecycle',
  },
  {
    n: '03', h: 'Snapshot & fork', fig: 'FIG. 3', Art: ForkFig,
    p: 'Freeze one state and fork it into identical parallel runs for evals and search.',
    pts: ['Point-in-time disk snapshots', 'Fork a running sandbox', 'Clone or restore from any snapshot'],
    cta: 'Fork a sandbox',
  },
  {
    n: '04', h: 'Egress control', fig: 'FIG. 4', Art: EgressFig,
    p: 'Decide what a sandbox can reach. Bind a secret and only its exact HTTPS host ever sees it.',
    pts: ['Allowlists by host, CIDR or wildcard', 'Secrets bound per sandbox', 'Signed preview URLs per port'],
    cta: 'Lock down egress',
  },
];

export default function SiteConcept() {
  const featured = POSTS.find((p) => p.slug === 'egress-ca')!;
  const list = POSTS.filter((p) => ['ram-overcommit', 'first-cell-headroom', 'eval-v7'].includes(p.slug));
  const latest = POSTS.slice(0, 3);
  return (
    <div className="bb lab">
      <ConceptBar />
      <Header />

      {/* ── hero ─────────────────────────────────────────────────────── */}
      <section className="hero">
        <div className="hero-art"><Plate gen="lattice" seed={78} accent="#8b7bff" t0={6} /></div>
        <div className="hero-fade" />
        <div className="wrap hero-in">
          <div className="hero-row">
            <div style={{ maxWidth: 600 }}>
              <div className="label">The sandbox cloud for agents</div>
              <h1 className="h-display">Isolation, <span style={{ fontFamily: 'var(--font-doto), monospace', fontWeight: 700, fontSize: '1.05em', letterSpacing: '0', fontVariationSettings: '"ROND" 100' }}>by design.</span></h1>
              <p className="lede" style={{ margin: 0 }}>
                Small, powerful computers for AI agents. MicroVMs that boot in 400 ms, pause and resume at any time, and bill by the second.
              </p>
              <div style={{ display: 'flex', gap: 4, marginTop: 28 }}>
                <a href="/dashboard" className="btn btn-solid">Start building <span className="chev">›</span></a>
                <a href="/contact" className="btn btn-ghost">Book a call</a>
              </div>
              <div className="code" style={{ marginTop: 22 }}><span className="p">$</span> npm i -g @platinum-dev/cli</div>
            </div>
            <dl className="specimen" style={{ margin: 0 }}>
              <dt>Element</dt><dd>Pt · 78</dd>
              <dt>Atomic mass</dt><dd>195.084 u</dd>
              <dt>Structure</dt><dd>FCC</dd>
              <dt>Lattice</dt><dd>a = 3.92 Å</dd>
              <dt style={{ color: 'var(--accent)' }}>Lit cells</dt><dd style={{ color: 'var(--accent)' }}>running</dd>
            </dl>
          </div>
        </div>
      </section>

      <div className="wrap">
        {/* ── spec wall ──────────────────────────────────────────────── */}
        <div className="cells spec-wall" style={{ marginTop: 40 }}>
          {SPECS.map((s) => (
            <a key={s.v} href="/docs" className="spec">
              <span className="corner">{s.c} ↗</span>
              <span className="v">{s.v}</span>
              <span className="k">{s.k}</span>
            </a>
          ))}
        </div>

        {/* ── sandboxes ──────────────────────────────────────────────── */}
        <section id="sandboxes" style={{ scrollMarginTop: 80 }}>
          <div className="banner">
            <div className="banner-head">
              <h2 className="h-display">Sandboxes. <span className="soft">MicroVMs that boot in 400 ms, for every agent you run.</span></h2>
              <div style={{ display: 'flex', gap: 4 }}>
                <a href="/dashboard" className="btn btn-solid">Start building <span className="chev">›</span></a>
                <a href="/docs" className="btn btn-ghost">Read the docs</a>
              </div>
            </div>
            <div className="banner-art"><Plate gen="streaks" seed={400} accent="#8b7bff" /></div>
          </div>
          <div className="cells feat-grid">
            {FEATURES.map(({ n, h, fig, Art, p, pts, cta }, i) => (
              <div key={n} className="feat">
                <span className="fig">{fig}</span>
                <div className="art"><Art /></div>
                <div className="body">
                  <div>
                    <h3><span className="n">{n}</span>{h}</h3>
                    <p>{p}</p>
                  </div>
                  <ul className="subpts">
                    {pts.map((t, j) => <li key={t}><span>{i + 1}.{j + 1}</span>{t}</li>)}
                  </ul>
                </div>
                <div className="act"><a href="/docs" className="btn btn-solid">{cta} <span className="chev">›</span></a></div>
              </div>
            ))}
          </div>
        </section>

        {/* ── volumes ────────────────────────────────────────────────── */}
        <section id="volumes" style={{ scrollMarginTop: 80, ['--accent' as string]: '#3d6bff' }}>
          <div className="banner banner-side">
            <div className="banner-head">
              <h2 className="h-display">Volumes. <span className="soft">One filesystem, mounted into any sandbox, kept when the sandbox is gone.</span></h2>
              <div style={{ display: 'flex', gap: 4 }}>
                <a href="/docs" className="btn btn-solid">Create a volume <span className="chev">›</span></a>
              </div>
              <div style={{ height: 200, marginTop: 28, maxWidth: 460 }}><VolumeFig /></div>
            </div>
            <div className="banner-art"><Plate gen="contour" seed={1268} accent="#3d6bff" /></div>
          </div>
          <div className="cells tri">
            <div>
              <h4>Mount anywhere</h4>
              <p>Attach a volume at create time. Every sandbox that mounts it sees the same files.</p>
              <pre><span style={{ color: 'var(--phosphor)' }}>$</span> pt sandbox create -v data:/data</pre>
            </div>
            <div>
              <h4>Commit and pull</h4>
              <p>Commit a sandbox&apos;s changes, pull everyone else&apos;s. The last writer wins, file by file.</p>
              <pre><span style={{ color: 'var(--phosphor)' }}>$</span> pt vol create data</pre>
            </div>
            <div>
              <h4>No sandbox required</h4>
              <p>Read and write a volume&apos;s files straight from the API, with nothing running.</p>
              <pre><span style={{ color: 'var(--phosphor)' }}>$</span> pt vol info data</pre>
            </div>
          </div>
        </section>

        {/* ── inference ──────────────────────────────────────────────── */}
        <section id="inference" style={{ scrollMarginTop: 80, ['--accent' as string]: '#4dff9a' }}>
          <div className="banner">
            <div className="banner-art" style={{ position: 'absolute', inset: 0, height: 'auto', margin: 0 }}>
              <Plate gen="dither" seed={1839} accent="#4dff9a" />
            </div>
            <div className="inf-veil" />
            <div className="banner-head" style={{ padding: '30px 24px 34px', minHeight: 260 }}>
              <span className="tag tag-accent">Early access</span>
              <h2 className="h-display" style={{ marginTop: 16 }}>Inference. <span className="soft">Open models through one OpenAI-compatible API, next to your sandboxes.</span></h2>
              <div style={{ display: 'flex', gap: 4 }}>
                <a href="/dashboard" className="btn btn-solid">Try the API <span className="chev">›</span></a>
                <a href="/contact" className="btn btn-ghost">Book a call</a>
              </div>
            </div>
          </div>
          <div className="cells tri">
            <div><h4>One API</h4><p>Point any OpenAI SDK at Platinum. Streaming, tools and reasoning efforts per model.</p></div>
            <div><h4>Zero retention</h4><p>Named models run with no data retention and no data collection.</p></div>
            <div><h4>One price per model</h4><p>A fixed per-token price per model, every hour of the day, on one bill with your sandboxes.</p></div>
          </div>
        </section>

        {/* ── research ───────────────────────────────────────────────── */}
        <section id="research" style={{ scrollMarginTop: 80 }}>
          <div className="banner" style={{ borderBottom: 0 }}>
            <div className="banner-head" style={{ paddingBottom: 26 }}>
              <h2 className="h-display">Research. <span className="soft">Notes from running a sandbox cloud in production.</span></h2>
              <a href="/brand/concepts/lab/blog" className="btn btn-solid">Discover <span className="chev">›</span></a>
            </div>
          </div>
          <div className="cells research">
            <a href={`/brand/concepts/lab/blog#${featured.slug}`} className="feature-cover" style={{ ['--accent' as string]: featured.accent }}>
              <div className="plate"><Plate gen={featured.gen} seed={featured.seed} accent={featured.accent} cover={{ title: featured.cover, sub: featured.sub }} /></div>
              <div className="txt">
                <span className="tag">Research</span>
                <div style={{ fontSize: 20, color: 'var(--paper)', marginTop: 14, maxWidth: 520, lineHeight: 1.3 }}>{featured.title}</div>
                <div className="code" style={{ marginTop: 14, display: 'inline-block', padding: '8px 10px', border: '1px solid var(--hair-2)', background: 'rgba(11,11,13,0.8)' }}>
                  <span className="p">$</span>{" "}pt sandbox egress &lt;id&gt; --mode allow
                </div>
              </div>
            </a>
            <div className="rlist">
              {list.map((p) => (
                <a key={p.slug} href={`/brand/concepts/lab/blog#${p.slug}`}>
                  <div><div className="t">{p.title}</div><div className="d">{p.tag.toLowerCase()} · {p.date.toLowerCase()}</div></div>
                  <span className="go">›</span>
                </a>
              ))}
              <a href="/brand/concepts/lab/blog" style={{ display: 'flex', justifyContent: 'center', borderBottom: 0 }}>
                <span className="navlink">View all posts ›</span>
              </a>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '64px 0 18px' }}>
            <h3 className="h-display" style={{ margin: 0, fontSize: 22 }}>Latest research.</h3>
            <a href="/brand/concepts/lab/blog" className="btn btn-solid">See all <span className="chev">›</span></a>
          </div>
          <div className="cells latest">
            {latest.map((p) => <PostCard key={p.slug} p={p} />)}
          </div>
        </section>

        {/* ── hiring ─────────────────────────────────────────────────── */}
        <section className="banner banner-side" style={{ marginTop: 120 }}>
          <div className="banner-head" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            <span className="label">We&apos;re hiring</span>
            <div>
              <h2 className="h-display" style={{ fontSize: 26 }}>Join Platinum</h2>
              <p className="lede" style={{ fontSize: 14, margin: '0 0 22px' }}>
                Kernel, storage, networking and product engineers who want to build the computers agents run on. Remote or in person.
              </p>
              <a href="/contact" className="btn btn-solid">Join us <span className="chev">›</span></a>
            </div>
          </div>
          <div className="banner-art"><Plate gen="circuit" seed={42} accent="#8b7bff" /></div>
        </section>
      </div>

      <Footer />
    </div>
  );
}
