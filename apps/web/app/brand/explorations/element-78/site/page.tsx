// /brand/explorations/element-78/site — the full homepage in the Element 78
// direction, on the shared skeleton (bar, indexed tabs, full-bleed hero,
// spec wall, product banners, FIG features, log, dense footer).

import type { Metadata } from 'next';
import { Announce, Footer, Header } from '../_parts/chrome78';
import { BootFig, EgressFig, ForkFig, LifeFig, VolFig } from '../_parts/diag78';
import { ENTRIES } from '../_parts/posts78';
import { CHART, COBALT, Cover, EMBER, Plate, Tile } from '../_parts/ui78';

export const metadata: Metadata = {
  title: 'Element 78 — homepage',
  description: 'Platinum homepage in the Element 78 exploration.',
  robots: { index: false },
};

const B = '/brand/explorations/element-78';

const SPECS = [
  ['400 ms', 'Create to running'], ['1 s', 'Billing granularity'], ['microVM', 'Own kernel per sandbox'], ['Pause ⇄ resume', 'Stop at any time'], ['Snapshot → fork', 'One state, many runs'],
  ['Egress', 'Allowlists, bound secrets'], ['Volumes', 'Commit, pull, merge per file'], ['OpenAI API', 'Inference next to the box'], ['TS · Python', 'SDKs plus the pt CLI'], ['Any harness', 'Codex · Claude Code · OpenCode · Pi'],
];

const FEATS = [
  { n: '01', h: 'Boot', Art: BootFig, p: 'A full microVM, not a container: its own kernel and disk, running in 400 ms.', pts: ['Cloud Hypervisor isolation per sandbox', 'Templates from any image or Dockerfile', 'CPU, RAM and disk sized per sandbox'] },
  { n: '02', h: 'Pause & resume', Art: LifeFig, p: 'Stop a sandbox while the agent thinks, resume it when it acts. Billed by the second while it runs.', pts: ['Pause, resume, stop, start, archive', 'Per-second billing for running time', 'Exposed ports wake a paused sandbox'] },
  { n: '03', h: 'Snapshot & fork', Art: ForkFig, p: 'Freeze one state and fork it into identical runs for evals and search.', pts: ['Point-in-time disk snapshots', 'Fork a running sandbox', 'Restore from any snapshot'] },
  { n: '04', h: 'Egress control', Art: EgressFig, p: 'Decide what a sandbox can reach. Bind a secret and only its host ever sees it.', pts: ['Allowlists by host, CIDR or wildcard', 'Secrets bound per sandbox', 'Signed preview URLs per port'] },
];

export default function Element78Site() {
  const [feat, ...rest] = ENTRIES;
  return (
    <div className="e78">
      <Announce />
      <Header on="Sandboxes" />

      <section className="hero">
        <div className="hero-art"><Plate draw="powder" accent={EMBER} seed={78} h="100%" /></div>
        <div className="hero-fade" />
        <div className="wrap hero-in">
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 40, flexWrap: 'wrap' }}>
            <div style={{ maxWidth: 640 }}>
              <div className="lbl" style={{ color: EMBER }}>Sample PT-78 · sandbox grade</div>
              <h1 className="display" style={{ fontSize: 'clamp(40px, 6vw, 80px)', margin: '16px 0 18px' }}>The sandbox cloud<br />for AI agents.</h1>
              <p className="lede" style={{ margin: 0 }}>Small, powerful computers for agents. MicroVMs that boot in 400 ms, stop and resume at any time, and bill by the second.</p>
              <div style={{ display: 'flex', gap: 6, marginTop: 28, flexWrap: 'wrap' }}>
                <a href="/dashboard" className="btn btn-on">Start building ›</a><a href="/contact" className="btn">Book a call</a>
              </div>
              <div className="mono" style={{ marginTop: 22, fontSize: 13, color: 'var(--dim)' }}><span style={{ color: EMBER }}>$</span> npm install -g @platinum-dev/cli</div>
            </div>
            <div className="only-lg"><Tile size={190} /></div>
          </div>
        </div>
      </section>

      <div className="wrap">
        <div className="spec-wall" style={{ marginTop: 40 }}>
          {SPECS.map(([v, k], i) => (
            <div key={v} className="spec"><span className="no">{String(i + 1).padStart(2, '0')}</span><span className="v">{v}</span><span className="k">{k}</span></div>
          ))}
        </div>

        <section id="sandboxes" style={{ scrollMarginTop: 80 }}>
          <div className="banner">
            <div className="banner-head">
              <h2>Sandboxes. <span className="soft">One sealed microVM per agent, running in 400 ms.</span></h2>
              <div style={{ display: 'flex', gap: 6 }}><a href="/dashboard" className="btn btn-on">Create a sandbox ›</a><a href="/docs" className="btn">Docs</a></div>
            </div>
            <div className="banner-art"><Plate draw="spectrum" accent={EMBER} seed={400} h="100%" /></div>
          </div>
          <div className="feats">
            {FEATS.map(({ n, h, Art, p, pts }, i) => (
              <div key={n} className="feat">
                <span className="figl">FIG. {i + 1}</span>
                <div className="art"><Art /></div>
                <div className="body">
                  <div><h3><span className="n">{n}</span>{h}</h3><p>{p}</p></div>
                  <ul className="sub">{pts.map((t, j) => <li key={t}><span>{i + 1}.{j + 1}</span>{t}</li>)}</ul>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section id="swarms" style={{ scrollMarginTop: 80 }}>
          <div className="banner banner-side">
            <div className="banner-head">
              <h2>Agent swarms. <span className="soft">One snapshot, a hundred agents, none touching.</span></h2>
              <p className="lede" style={{ fontSize: 15, margin: '0 0 20px' }}>Fork one prepared sandbox into as many identical runs as the job needs: evals, search, parallel agents. Each fork is its own microVM with its own network policy.</p>
              <ul className="sub" style={{ maxWidth: 440 }}>
                {['Any harness runs as-is: Codex, Claude Code, OpenCode, Pi', 'Fork a running sandbox, or restore from a snapshot', 'Every fork billed by the second, stopped when done'].map((t, j) => <li key={t}><span>5.{j + 1}</span>{t}</li>)}
              </ul>
              <div className="mono" style={{ marginTop: 20, fontSize: 13, color: 'var(--dim)' }}><span style={{ color: CHART }}>$</span> pt sandbox fork &lt;id&gt;</div>
            </div>
            <div className="banner-art"><Plate draw="tray" accent={CHART} seed={100} h="100%" /></div>
          </div>
        </section>

        <section id="volumes" style={{ scrollMarginTop: 80 }}>
          <div className="banner banner-side">
            <div className="banner-head">
              <h2>Volumes. <span className="soft">One filesystem, mounted into any sandbox, kept when the sandbox is gone.</span></h2>
              <a href="/docs" className="btn btn-on">Create a volume ›</a>
              <div style={{ height: 190, marginTop: 24, maxWidth: 460 }}><VolFig /></div>
            </div>
            <div className="banner-art"><Plate draw="lattice" accent={COBALT} seed={1268} h="100%" /></div>
          </div>
          <div className="tri">
            <div><h4>Mount anywhere</h4><p>Attach a volume at create time; every sandbox that mounts it sees the same files.</p><pre><span style={{ color: COBALT }}>$</span> pt sandbox create -v data:/data</pre></div>
            <div><h4>Commit and pull</h4><p>Commit a sandbox&apos;s changes, pull everyone else&apos;s. The last writer wins, file by file.</p><pre><span style={{ color: COBALT }}>$</span> pt vol create data</pre></div>
            <div><h4>No sandbox required</h4><p>Read and write a volume&apos;s files from the API with nothing running.</p><pre><span style={{ color: COBALT }}>$</span> pt vol info data</pre></div>
          </div>
        </section>

        <section id="inference" style={{ scrollMarginTop: 80 }}>
          <div className="banner banner-side">
            <div className="banner-head">
              <span className="chip" style={{ borderColor: 'var(--metal)', color: 'var(--metal)' }}>Early access</span>
              <h2 style={{ marginTop: 16 }}>Inference. <span className="soft">Open models through one OpenAI-compatible API, next to your sandboxes.</span></h2>
              <a href="/dashboard" className="btn btn-on">Try the API ›</a>
            </div>
            <div className="banner-art"><Plate draw="ingot" accent="#d4d4da" seed={1839} h="100%" /></div>
          </div>
          <div className="tri">
            <div><h4>One API</h4><p>Point any OpenAI SDK at Platinum: streaming, tools and reasoning effort per model.</p></div>
            <div><h4>Zero retention</h4><p>Named models run with no data retention and no data collection.</p></div>
            <div><h4>One price per model</h4><p>A fixed per-token price per model, every hour of the day, on one bill with your sandboxes.</p></div>
          </div>
        </section>

        <section id="log" style={{ scrollMarginTop: 80 }}>
          <div className="banner" style={{ borderBottom: 0 }}>
            <div className="banner-head" style={{ paddingBottom: 26 }}>
              <h2>Log. <span className="soft">Samples from running a sandbox cloud in production.</span></h2>
              <a href={`${B}/blog`} className="btn btn-on">Open the log ›</a>
            </div>
          </div>
          <div className="research">
            <a href={`${B}/blog`} style={{ display: 'flex', flexDirection: 'column' }}>
              <Cover draw={feat.draw} accent={feat.accent} seed={feat.seed} title={feat.title} cat={feat.cat} tag={feat.area} date={feat.date.toUpperCase()} />
              <div style={{ padding: '18px 22px 24px' }}><span className="chip">{feat.area}</span><div style={{ fontSize: 20, color: '#fff', marginTop: 12, lineHeight: 1.3 }}>{feat.title}</div></div>
            </a>
            <div className="rl">
              {rest.slice(0, 4).map((e) => (
                <a key={e.cat} href={`${B}/blog`}>
                  <div><div style={{ fontSize: 15, color: '#fff', lineHeight: 1.35 }}>{e.title}</div><div className="lbl lbl-m" style={{ marginTop: 8 }}>{e.cat} · {e.area}</div></div>
                  <span className="mono" style={{ color: 'var(--mute)' }}>›</span>
                </a>
              ))}
            </div>
          </div>
          <div className="posts three" style={{ marginTop: 40 }}>
            {rest.slice(4, 7).map((e) => (
              <a key={e.cat} href={`${B}/blog`} className="post">
                <Cover draw={e.draw} accent={e.accent} seed={e.seed} title={e.title} cat={e.cat} tag={e.area} date={e.date.toUpperCase()} />
                <div className="m"><span className="chip">{e.area}</span><span className="lbl lbl-m">{e.date}</span></div>
                <div className="t">{e.title}</div>
              </a>
            ))}
          </div>
        </section>
      </div>
      <Footer />
    </div>
  );
}
