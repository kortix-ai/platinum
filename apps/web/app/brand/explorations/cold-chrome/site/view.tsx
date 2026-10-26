'use client';

// The Cold Chrome homepage on the shared skeleton: announcement bar, indexed
// tabs, full-bleed hero, spec wall, a banner + visual per product with FIG
// plates and 1.1/1.2 sub-points, the log, a dense footer.

import MetalCanvas, { type Render } from '../metal-canvas';
import { Bar, Footer, Header } from '../parts';
import { POSTS, coverRender, rDisc, rFleet, rIngot, rLattice, rLiquid, rScan, type Post } from '../art';
import { COBALT, INFRARED, LUMEN } from '../metal';

const R = '/brand/explorations/cold-chrome';

const SPECS = [
  { v: '0.400 s', k: 'Cold start, create to running', c: 'Docs' },
  { v: '1 s', k: 'Billed by the second', c: 'Pricing' },
  { v: 'Stop ⇄ Resume', k: 'At any time, right where it was', c: 'Docs' },
  { v: 'Snapshot → Fork', k: 'One state, a hundred identical runs', c: 'Docs' },
  { v: 'Egress', k: 'Allowlists; secrets reach only their host', c: 'Docs' },
  { v: 'microVM', k: 'Cloud Hypervisor, own kernel each', c: 'Docs' },
  { v: 'Any harness', k: 'Codex, Claude Code, OpenCode, Pi', c: 'Agents' },
  { v: 'Any image', k: 'Templates from an image or Dockerfile', c: 'Docs' },
  { v: 'TS · Python', k: 'SDKs, plus the pt CLI', c: 'SDK' },
  { v: 'Ports → URLs', k: 'Signed preview URLs per port', c: 'Docs' },
];

const FEATURES: { n: string; h: string; fig: string; art: Render; p: string; pts: string[]; cta: string }[] = [
  { n: '01', h: 'Boot', fig: 'FIG. 1', art: rDisc(COBALT, 11), p: 'A full microVM, not a container: its own kernel, its own disk, running in 400 ms.', pts: ['Cloud Hypervisor isolation per sandbox', 'Templates from any image or Dockerfile', 'CPU, RAM and disk sized per sandbox'], cta: 'Create a sandbox' },
  { n: '02', h: 'Stop & resume', fig: 'FIG. 2', art: rScan(COBALT), p: 'Stop a sandbox while the agent thinks, resume it when it acts. Billing follows the running time.', pts: ['Pause, resume, stop, start, archive', 'Billed per second while running', 'Exposed ports wake a paused sandbox'], cta: 'Read the lifecycle' },
  { n: '03', h: 'Snapshot & fork', fig: 'FIG. 3', art: rFleet(COBALT), p: 'Freeze one state and fork it into identical parallel runs for evals and search.', pts: ['Point-in-time disk snapshots', 'Fork a running sandbox', 'Restore from any snapshot'], cta: 'Fork a sandbox' },
  { n: '04', h: 'Egress control', fig: 'FIG. 4', art: rIngot(INFRARED, false, 'EGRESS-01', 0.85), p: 'Decide what a sandbox can reach. Bind a secret and only its exact HTTPS host ever sees it.', pts: ['Allowlists by host, CIDR or wildcard', 'Secrets bound per sandbox', 'Signed preview URLs per port'], cta: 'Lock down egress' },
];

function Cover({ p, ratio = '16 / 9' }: { p: Post; ratio?: string }) {
  return <div className="plate" style={{ aspectRatio: ratio, position: 'relative' }}><MetalCanvas render={coverRender(p)} animate deps={[p.slug]} /></div>;
}

export default function SiteView() {
  const featured = POSTS[4];
  const list = [POSTS[0], POSTS[3], POSTS[7]];
  const latest = POSTS.slice(0, 3);
  return (
    <div className="bb cc">
      <Bar />
      <Header />

      <section className="hero">
        <div className="hero-art"><MetalCanvas render={rLiquid(COBALT, false, 3)} /></div>
        <div className="hero-fade" />
        <div className="wrap hero-in">
          <div className="hero-row">
            <div style={{ maxWidth: 620 }}>
              <div className="label">The sandbox cloud for AI agents</div>
              <h1 className="h-display">Compute, <span className="chrome-type">cast in platinum.</span></h1>
              <p className="lede" style={{ margin: 0 }}>Small, powerful computers for AI agents. MicroVMs that boot in 400 ms, stop and resume at any time, and bill by the second.</p>
              <div style={{ display: 'flex', gap: 4, marginTop: 28 }}>
                <a href="/dashboard" className="btn btn-solid">Start building <span className="chev">›</span></a>
                <a href="/contact" className="btn btn-ghost">Book a call</a>
              </div>
              <div className="code" style={{ marginTop: 22 }}><span className="p">$</span> npm install -g @platinum-dev/cli</div>
            </div>
            <dl className="readout" style={{ margin: 0 }}>
              <dt>Fineness</dt><dd>PT 999.5</dd>
              <dt>Isolation</dt><dd>microVM</dd>
              <dt>Cold start</dt><dd>0.400 s</dd>
              <dt>Billing</dt><dd>per second</dd>
              <dt style={{ color: 'var(--accent)' }}>Status</dt><dd style={{ color: 'var(--accent)' }}>running</dd>
            </dl>
          </div>
        </div>
      </section>

      <div className="wrap">
        <div className="cells spec-wall" style={{ marginTop: 40 }}>
          {SPECS.map((s) => (
            <a key={s.v} href="/docs" className="spec"><span className="corner">{s.c} ↗</span><span className="v">{s.v}</span><span className="k">{s.k}</span></a>
          ))}
        </div>

        <section id="sandboxes" style={{ scrollMarginTop: 80 }}>
          <div className="banner">
            <div className="banner-head">
              <h2 className="h-display">Sandboxes. <span className="soft">MicroVMs that boot in 400 ms, for every agent you run.</span></h2>
              <div style={{ display: 'flex', gap: 4 }}>
                <a href="/dashboard" className="btn btn-solid">Start building <span className="chev">›</span></a>
                <a href="/docs" className="btn btn-ghost">Read the docs</a>
              </div>
            </div>
            <div className="banner-art"><MetalCanvas render={rScan(COBALT)} animate /></div>
          </div>
          <div className="cells feat-grid">
            {FEATURES.map(({ n, h, fig, art, p, pts, cta }, i) => (
              <div key={n} className="feat">
                <span className="fig">{fig}</span>
                <div className="art" style={{ position: 'relative', padding: 0 }}><MetalCanvas render={art} animate /></div>
                <div className="body">
                  <div><h3><span className="n">{n}</span>{h}</h3><p>{p}</p></div>
                  <ul className="subpts">{pts.map((t, j) => <li key={t}><span>{i + 1}.{j + 1}</span>{t}</li>)}</ul>
                </div>
                <div className="act"><a href="/docs" className="btn btn-solid">{cta} <span className="chev">›</span></a></div>
              </div>
            ))}
          </div>
        </section>

        <section id="volumes" style={{ scrollMarginTop: 80 }}>
          <div className="banner banner-side silver">
            <div className="banner-head">
              <h2 className="h-display" style={{ color: 'var(--ink)' }}>Volumes. <span className="soft">One filesystem, mounted into any sandbox, kept when the sandbox is gone.</span></h2>
              <a href="/docs" className="btn" style={{ background: 'var(--ink)', color: 'var(--paper)' }}>Create a volume <span className="chev">›</span></a>
            </div>
            <div className="banner-art"><MetalCanvas render={rLattice(COBALT, true)} animate /></div>
          </div>
          <div className="cells tri">
            <div><h4>Mount anywhere</h4><p>Attach a volume at create time. Every sandbox that mounts it sees the same files.</p><pre><span style={{ color: 'var(--accent)' }}>$</span> pt sandbox create -v data:/data</pre></div>
            <div><h4>Commit and pull</h4><p>Commit a sandbox&apos;s changes, pull everyone else&apos;s. The last writer wins, file by file.</p><pre><span style={{ color: 'var(--accent)' }}>$</span> pt vol create data</pre></div>
            <div><h4>No sandbox required</h4><p>Read and write a volume&apos;s files straight from the API, with nothing running.</p><pre><span style={{ color: 'var(--accent)' }}>$</span> pt vol info data</pre></div>
          </div>
        </section>

        <section id="inference" style={{ scrollMarginTop: 80 }}>
          <div className="banner">
            <div className="banner-art" style={{ position: 'absolute', inset: 0, height: 'auto', margin: 0 }}><MetalCanvas render={rLiquid(COBALT, false, 19)} /></div>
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

        <section id="swarms" style={{ scrollMarginTop: 80 }}>
          <div className="banner banner-side">
            <div className="banner-head">
              <span className="tag" style={{ color: LUMEN }}>Agent swarms</span>
              <h2 className="h-display" style={{ marginTop: 16 }}>Swarms. <span className="soft">One agent, one box. A hundred agents, a hundred boxes, none touching.</span></h2>
              <div className="code" style={{ marginTop: 6 }}><span className="p">$</span> pt sandbox fork &lt;id&gt;</div>
            </div>
            <div className="banner-art"><MetalCanvas render={rFleet(LUMEN)} animate /></div>
          </div>
          <div className="cells tri">
            <div><h4>Fan out from one snapshot</h4><p>Snapshot a prepared sandbox once, then fork it for every agent in the run.</p></div>
            <div><h4>Any harness</h4><p>Codex, Claude Code, OpenCode, Pi: each agent runs as-is inside its own microVM.</p></div>
            <div><h4>Pay for the swarm, not the idle</h4><p>Stop the boxes that wait, resume them when work arrives, billed per second.</p></div>
          </div>
        </section>

        <section id="log" style={{ scrollMarginTop: 80 }}>
          <div className="banner" style={{ borderBottom: 0 }}>
            <div className="banner-head" style={{ paddingBottom: 26 }}>
              <h2 className="h-display">Log. <span className="soft">Notes from running a sandbox cloud in production.</span></h2>
              <a href={`${R}/blog`} className="btn btn-solid">Read the log <span className="chev">›</span></a>
            </div>
          </div>
          <div className="cells research">
            <a href={`${R}/blog#${featured.slug}`} className="feature-cover">
              <div className="plate" style={{ position: 'relative' }}><MetalCanvas render={coverRender(featured)} /></div>
              <div className="txt">
                <span className="tag">{featured.tag}</span>
                <div style={{ fontSize: 20, color: 'var(--paper)', marginTop: 14, maxWidth: 520, lineHeight: 1.3 }}>{featured.title}</div>
                <div style={{ fontSize: 14, color: 'var(--dim)', marginTop: 8 }}>{featured.dek}</div>
              </div>
            </a>
            <div className="rlist">
              {list.map((p) => (
                <a key={p.slug} href={`${R}/blog#${p.slug}`}>
                  <div><div className="t">{p.title}</div><div className="d">{p.tag.toLowerCase()} · {p.date.toLowerCase()}</div></div>
                  <span className="go">›</span>
                </a>
              ))}
              <a href={`${R}/blog`} style={{ display: 'flex', justifyContent: 'center', borderBottom: 0 }}><span className="navlink">View all entries ›</span></a>
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '64px 0 18px' }}>
            <h3 className="h-display" style={{ margin: 0, fontSize: 22 }}>Latest entries.</h3>
            <a href={`${R}/blog`} className="btn btn-solid">See all <span className="chev">›</span></a>
          </div>
          <div className="cells latest">
            {latest.map((p) => (
              <a key={p.slug} href={`${R}/blog#${p.slug}`} className="post">
                <Cover p={p} />
                <div className="m"><span className="tag">{p.tag}</span><span className="meta">{p.date}</span></div>
                <div className="t">{p.title}</div>
              </a>
            ))}
          </div>
        </section>

        <section className="banner banner-side" style={{ marginTop: 120 }}>
          <div className="banner-head" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            <span className="label">Supply</span>
            <div>
              <h2 className="h-display" style={{ fontSize: 26 }}>The hallmark drop</h2>
              <p className="lede" style={{ fontSize: 14, margin: '0 0 22px' }}>A machined ingot, a hallmark tee, a lattice hoodie. Cast for the people who build on Platinum.</p>
              <a href={`${R}#merch`} className="btn btn-solid">See the drop <span className="chev">›</span></a>
            </div>
          </div>
          <div className="banner-art"><MetalCanvas render={rIngot(COBALT, false)} /></div>
        </section>
      </div>
      <Footer />
    </div>
  );
}
