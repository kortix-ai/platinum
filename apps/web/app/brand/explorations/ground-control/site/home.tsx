'use client';

// Ground Control homepage mock, in the shared skeleton: announcement bar,
// indexed tabs, full-bleed hero visual, spec wall, a banner + visual per
// product with numbered FIG plates, the swarm, the flight log, dense footer.

import { C, Checklist, ComputeUnit, Countdown, Cover, Formation, MotifSvg, Trajectory, type CoverKind } from '../art';
import { AnnounceBar, Footer, Header } from '../chrome';

const SPEC = [
  ['400 ms', 'Cold start, create → running'], ['1 s', 'Billing granularity'], ['Pause', 'Stop and resume at any time'],
  ['Fork', 'From any snapshot'], ['MicroVM', 'Cloud Hypervisor, own kernel'], ['Volumes', 'Commit, pull, per-file merge'],
  ['Egress', 'Allow-list by host or CIDR'], ['Secrets', 'Bound per sandbox'], ['Ports', 'Signed preview URLs'],
  ['Any harness', 'Codex · Claude Code · OpenCode · Pi'],
];

function Fig({ n, title, lede, pts, children }: { n: string; title: string; lede: string; pts: string[]; children: React.ReactNode }) {
  return (
    <article style={{ display: 'flex', flexDirection: 'column' }}>
      <div style={{ position: 'relative', padding: '34px 22px 18px', background: C.paper, borderBottom: `1px solid ${C.ink}52`, minHeight: 240, display: 'grid', alignItems: 'center' }}>
        <span className="k k-mute" style={{ position: 'absolute', top: 10, left: 12, fontSize: 10 }}>Fig. {n}</span>
        {children}
      </div>
      <div className="gc-fig-text" style={{ padding: 22, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 20, flex: 1 }}>
        <div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'baseline' }}>
            <span className="mono" style={{ color: C.mute, fontSize: 14 }}>{n}</span>
            <span style={{ fontSize: 21, fontWeight: 500, letterSpacing: '-0.02em' }}>{title}</span>
          </div>
          <p style={{ margin: '10px 0 0', fontSize: 16, lineHeight: 1.45, color: C.ink2 }}>{lede}</p>
        </div>
        <div>
          {pts.map((p, i) => (
            <div key={p} style={{ display: 'flex', gap: 12, fontSize: 13, padding: '8px 0', borderTop: `1px solid ${C.ink}26` }}>
              <span className="mono" style={{ color: C.mute }}>{n.replace(/^0/, '')}.{i + 1}</span>{p}
            </div>
          ))}
        </div>
      </div>
    </article>
  );
}

function Band({ id, name, line, cta, children }: { id: string; name: string; line: string; cta: string; children: React.ReactNode }) {
  return (
    <section id={id} className="wrap" style={{ paddingTop: 96, scrollMarginTop: 100 }}>
      <div className="band">
        <div>
          <h2 className="h" style={{ fontSize: 'clamp(32px, 3.8vw, 52px)' }}>{name}. <span style={{ color: C.mute }}>{line}</span></h2>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'auto' }}>
            <a href="/dashboard" className="btn btn-ink">{cta} ›</a>
            <a href="/docs" className="btn">Docs</a>
          </div>
        </div>
        <div>{children}</div>
      </div>
    </section>
  );
}

const LOG: { kind: CoverKind; title: [string, string?]; tag: string; accent: string; date: string }[] = [
  { kind: 'inference', title: ['Every inference', 'request, recorded'], tag: 'Inference', accent: C.mission, date: 'Oct 21, 2026' },
  { kind: 'fence', title: ['Hosts that fence a', 'stranded mount'], tag: 'Infrastructure', accent: C.caution, date: 'Oct 20, 2026' },
  { kind: 'secret', title: ['A secret bound to', 'one sandbox'], tag: 'Security', accent: C.signal, date: 'Oct 20, 2026' },
];

export default function Home() {
  return (
    <div className="gc">
      <AnnounceBar />
      <Header />

      {/* full-bleed hero visual */}
      <section style={{ position: 'relative', background: C.paper2, borderBottom: `1.5px solid ${C.ink}`, overflow: 'hidden' }}>
        <div aria-hidden style={{ position: 'absolute', inset: 0, backgroundImage: `linear-gradient(${C.ink}12 1px, transparent 1px), linear-gradient(90deg, ${C.ink}12 1px, transparent 1px)`, backgroundSize: '40px 40px' }} />
        <div className="wrap gc-hero2" style={{ position: 'relative', display: 'grid', gridTemplateColumns: 'minmax(0, 5fr) minmax(0, 7fr)', gap: 32, alignItems: 'end', minHeight: 'min(86vh, 820px)', paddingTop: 48, paddingBottom: 48 }}>
          <div>
            <div className="k" style={{ marginBottom: 22 }}>The sandbox cloud for AI agents</div>
            <h1 className="h" style={{ fontSize: 'clamp(46px, 6.4vw, 96px)' }}>Launch a computer for every agent.</h1>
            <p className="lede" style={{ marginTop: 24 }}>Cloud Hypervisor microVMs that boot in 400 ms, pause and resume at any time, fork from a snapshot, and bill by the second.</p>
            <div style={{ display: 'flex', gap: 6, marginTop: 28, flexWrap: 'wrap' }}>
              <a href="/dashboard" className="btn btn-signal">Launch a sandbox ›</a>
              <a href="/contact" className="btn">Talk to ground control</a>
            </div>
            <div className="mono" style={{ fontSize: 13, marginTop: 24, color: C.ink2 }}><span style={{ color: C.signal }}>$</span> npm install -g @platinum-dev/cli</div>
          </div>
          <div style={{ display: 'grid', gap: 22 }}>
            <ComputeUnit />
            <div style={{ borderTop: `1.5px solid ${C.ink}`, paddingTop: 16 }}><Countdown /></div>
          </div>
        </div>
        <style>{`@media (max-width: 960px){ .gc .gc-hero2{grid-template-columns:1fr!important; min-height:0!important} } @media (max-width: 720px){ .gc .gc-fig-text{grid-template-columns:1fr!important} }`}</style>
      </section>

      {/* spec wall */}
      <section className="wrap" style={{ paddingTop: 40 }}>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))' }}>
          {SPEC.map(([v, k], i) => (
            <div key={v} style={{ padding: '22px 20px', minHeight: 116, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
              <span className="k k-mute" style={{ fontSize: 10 }}>Spec {String(i + 1).padStart(2, '0')}</span>
              <div>
                <div className="mono" style={{ fontSize: 24, fontWeight: 700, letterSpacing: '-0.03em' }}>{v}</div>
                <div style={{ fontSize: 13, color: C.ink2, marginTop: 4 }}>{k}</div>
              </div>
            </div>
          ))}
        </div>
      </section>

      <Band id="sandboxes" name="Sandboxes" line="Small computers, sealed at the boundary. Each one a launch." cta="Create a sandbox">
        <Trajectory />
      </Band>
      <section className="wrap">
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 520px), 1fr))', borderTop: 0 }}>
          <Fig n="01" title="Cold start" lede="A fresh microVM, running, in 400 ms." pts={['Cloud Hypervisor, own kernel', 'Restored from a warm snapshot', 'Billing starts at boot, per second']}>
            <Countdown />
          </Fig>
          <Fig n="02" title="Pause & resume" lede="Stop a sandbox when the agent waits; resume it where it stopped." pts={['pt sandbox pause / resume', 'Disk kept across stop and start', 'Exposed ports wake a paused sandbox']}>
            <Trajectory compact />
          </Fig>
          <Fig n="03" title="Snapshot & fork" lede="Freeze one state and fork it into identical parallel runs." pts={['pt sandbox snapshot <id>', 'pt sandbox fork <id>', 'Signed snapshot manifests']}>
            <MotifSvg kind="fork" accent={C.mission} />
          </Fig>
          <Fig n="04" title="Egress control" lede="Decide what a sandbox can reach. Bind a secret and only its host sees it." pts={['Allow-lists by host, CIDR or wildcard', 'Secrets bound per sandbox', 'Signed preview URLs per port']}>
            <MotifSvg kind="allowlist" />
          </Fig>
        </div>
      </section>

      <Band id="volumes" name="Volumes" line="One filesystem, mounted into any sandbox, kept when the sandbox is gone." cta="Create a volume">
        <MotifSvg kind="volumes" />
      </Band>
      <section className="wrap">
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', borderTop: 0 }}>
          {[['Mount anywhere', 'Attach at create time. Every sandbox that mounts it sees the same files.', 'pt sandbox create -v data:/data'], ['Commit & pull', "Commit a sandbox's changes, pull everyone else's. Last writer wins, per file.", 'pt vol commit <sbx>:/data'], ['No sandbox needed', 'List and read a volume straight from the API, with nothing running.', 'pt vol ls data:/']].map(([t, d, c]) => (
            <div key={t} style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontSize: 18, fontWeight: 500 }}>{t}</div>
              <p style={{ margin: 0, fontSize: 14, color: C.ink2, lineHeight: 1.5 }}>{d}</p>
              <div className="mono" style={{ fontSize: 12, marginTop: 'auto', padding: '10px 12px', background: C.ink, color: C.paper }}><span style={{ color: C.signal }}>$</span> {c}</div>
            </div>
          ))}
        </div>
      </section>

      <Band id="inference" name="Inference" line="Open models through one OpenAI-compatible API, next to your sandboxes." cta="Try the API">
        <MotifSvg kind="inference" accent={C.mission} />
      </Band>
      <section className="wrap">
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', borderTop: 0 }}>
          {[['One API', 'Point any OpenAI SDK at Platinum: one base URL, one key.'], ['Zero retention', 'Named models run with no data retention.'], ['Standard price, all hours', "The model maker's standard price, at every hour of the day, on one bill with your sandboxes."]].map(([t, d]) => (
            <div key={t} style={{ padding: 22 }}>
              <div style={{ fontSize: 18, fontWeight: 500 }}>{t}</div>
              <p style={{ margin: '8px 0 0', fontSize: 14, color: C.ink2, lineHeight: 1.5 }}>{d}</p>
            </div>
          ))}
        </div>
      </section>

      <Band id="swarms" name="Agent swarms" line="One agent, one box. Then a thousand of them, none touching." cta="Fork a fleet">
        <Formation />
      </Band>
      <section className="wrap">
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', borderTop: 0 }}>
          <div style={{ padding: 24 }}><Checklist /></div>
          <div style={{ padding: 24, display: 'grid', gap: 16, alignContent: 'start' }}>
            <div style={{ fontSize: 18, fontWeight: 500 }}>Fan out from one snapshot</div>
            <p style={{ margin: 0, fontSize: 14, color: C.ink2, lineHeight: 1.5 }}>Prepare one sandbox, snapshot it, and fork it into hundreds of identical runs for evals, search or parallel agents — each with reproducible state, each billed by the second.</p>
            <p style={{ margin: 0, fontSize: 14, color: C.ink2, lineHeight: 1.5 }}>Bring any harness: Codex, Claude Code, OpenCode, Pi.</p>
          </div>
        </div>
      </section>

      <section id="log" className="wrap" style={{ paddingTop: 96 }}>
        <div className="sheet-head"><span className="n">05</span><span className="t">Flight log</span><a href="/brand/explorations/ground-control/blog" className="k r" style={{ textDecoration: 'underline' }}>All notes →</a></div>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))' }}>
          {LOG.map((p, i) => (
            <a key={p.kind} href="/brand/explorations/ground-control/blog">
              <Cover kind={p.kind} title={p.title} n={47 - i} tag={p.tag} accent={p.accent} />
              <div style={{ padding: '14px 16px 20px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}><span className="chip">{p.tag}</span><span className="k k-mute">{p.date}</span></div>
                <div style={{ fontSize: 16, marginTop: 12, fontWeight: 500 }}>{p.title.join(' ')}</div>
              </div>
            </a>
          ))}
        </div>
      </section>

      <Footer />
    </div>
  );
}
