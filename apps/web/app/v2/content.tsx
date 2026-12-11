// The /v2 homepage's content (everything between the header and the footer), shared by /v2 and /v2-og-scroller.
// /v2 — the light, panel-and-hairline homepage for the self-hostable infrastructure cloud. "/" keeps the dark
// split landing until this one replaces it. Products and their stages come from lib/roadmap.ts; prices are the
// list rates in apps/api/src/config.ts; code is verbatim from docs/declarative-builder.md and docs/volumes.md.
// Product screens are mock-ups with fictional ids, not live data.

import type { ReactNode } from 'react';
import {
  AppWindow, ArrowRight, Browser, Cpu, Cube, Database, GitFork,
  HardDrives, House, Lightning, Lock, Package, TreeStructure,
} from '@phosphor-icons/react/dist/ssr';
import { ROADMAP_STAGES } from '@/lib/roadmap';
import { formatStars, kortixStars } from '@/lib/github-stars';
import { MATURITY } from './maturity';
import { BandShader, CopyPromptButton, PriceCompare, SectionIndex } from './parts';



export const ICON: Record<string, ReactNode> = {
  Sandboxes: <Cube size={18} />,
  Volumes: <Database size={18} />,
  Templates: <Package size={18} />,
  'Networking and secrets': <Lock size={18} />,
  'From any Docker image': <Package size={18} />,
  'Egress and secrets': <Lock size={18} />,
  'Self-hosting and regions': <HardDrives size={18} />,
  'CI/CD Runners': <TreeStructure size={18} />,
  Apps: <AppWindow size={18} />,
  Workers: <Lightning size={18} />,
  Browsers: <Browser size={18} />,
  'AI Gateway': <Cpu size={18} />,
};

const SHIPPED = ROADMAP_STAGES.filter((s) => s.stage !== 'Planned').flatMap((s) => s.items.map((i) => ({ ...i, stage: s.stage })));
const product = (title: string) => SHIPPED.find((p) => p.title === title)!;

// The early-access products, one card each: a one-line summary and three facts, all from lib/roadmap.ts and the docs.
export const EARLY: { title: string; line: string; facts: string[] }[] = [
  { title: 'CI/CD Runners', line: 'GitHub Actions jobs, each in a fresh single-use micro-VM.', facts: ['Change one runs-on: line', 'GitHub’s cache served on every host', 'Nothing carries over between jobs'] },
  { title: 'Browsers', line: 'Stealth Chromium, each in its own micro-VM.', facts: ['Residential exit IPs', 'Profiles keep their logins', 'Playwright over CDP'] },
  { title: 'Apps', line: 'Deploy a web app from a Git repository.', facts: ['Blue-green deploys', 'Traffic moves after the health check', 'Runs next to your sandboxes'] },
];

// Workers are the one early-access product not on the micro-VM: a second runtime (docs/runtimes.md, "cell"), so the
// section shows them on their own row.
export const WORKERS = { title: 'Workers', line: 'Cloudflare Workers projects on your own hosts, unmodified. V8 isolates, each with its own SQLite database replicated to object storage, holding no memory while idle.', facts: ['Durable Objects, KV, R2, D1', 'Queues and Workflows', 'Cron triggers'] };

// The AI Gateway's public models and prices, from apps/api/src/inferenceModels.ts ($ per 1M tokens).
export const MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', mono: 'DS', input: '0.30', cached: '0.006', output: '1.20', vision: true },
  { id: 'ergo-1.0', name: 'Amazon Ergo', mono: 'A', input: '1.50', cached: '0.04', output: '3.75', vision: false },
  { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', mono: 'Z', input: '0.15', cached: '0.03', output: '0.50', vision: true },
];

export const SECTIONS = [
  { id: 'compute', label: 'Sandboxes' },
  { id: 'storage', label: 'Volumes' },
  { id: 'inference', label: 'AI Gateway' },
  { id: 'ship', label: 'Early access' },
  { id: 'pricing', label: 'Pricing' },
  { id: 'selfhost', label: 'Self-host' },
];

function Stage({ stage, title }: { stage: string; title?: string }) {
  const m = title ? MATURITY[title] : undefined;
  if (m) return <span className={`v2-tag ${m === 'Alpha' ? 'is-alpha' : 'is-early'}`}>{m}</span>;
  if (stage === 'Early access') return <span className="v2-tag is-early">Early access</span>;
  if (stage === 'Planned') return <span className="v2-tag is-planned">Planned</span>;
  return null;
}

function Feat({ title, wide = false, body, link, icon }: { title: string; wide?: boolean; body?: string; link?: { href: string; label: string }; icon?: ReactNode }) {
  const p = SHIPPED.find((x) => x.title === title);
  const href = link ?? p?.link;
  return (
    <div className={`v2-feat${wide ? ' is-wide' : ''}`}>
      <div className="v2-feat-t">{icon ?? ICON[title]}{title}{p && <Stage stage={p.stage} title={title} />}</div>
      <div className="v2-feat-d">{(body ?? p?.body ?? '').replace(/`/g, '')}</div>
      {href && <a className="v2-link" href={href.href}>{href.label} <ArrowRight size={14} /></a>}
    </div>
  );
}

/** A strip of three hard numbers, each with what it measures. Every figure is from the docs or the config. */
export function Stats({ items }: { items: { v: string; k: string; src?: string }[] }) {
  return (
    <div className="v2-stats">
      {items.map((it) => (
        <div key={it.k} className="v2-stat">
          <div className="v">{it.v}</div>
          <div className="k">{it.k}</div>
        </div>
      ))}
    </div>
  );
}

function Panel({ id, n, label, head, children }: { id: string; n: number; label: string; head: ReactNode; children: ReactNode }) {
  return (
    <section id={id} className="v2-panel">
      <div className="v2-panel-head">
        <div className="v2-label"><span className="v2-num">{n}</span>{label}</div>
        <h2 className="v2-h2">{head}</h2>
      </div>
      {children}
    </section>
  );
}

// ── hero map: product tiles wired into the control-plane ring ──────────────────────────────────────────────────
const RING = { cx: 735, cy: 300, r: 150 };
const pct = (x: number, y: number) => ({ left: `${(x / 900) * 100}%`, top: `${(y / 640) * 100}%` });

function HeroMap() {
  const tiles: { cap: string; x: number; y: number; w: number; h: number; capAt: 'tr' | 'tl'; wire: [number, number]; to: number; body: ReactNode }[] = [
    {
      cap: 'Coding agents', x: 40, y: 30, w: 250, h: 150, capAt: 'tr', wire: [290, 30], to: 200,
      body: (
        <div className="mini is-dark">
          <div><span className="m">sbx_7f3k2 ·</span> <span className="g">running</span> <span className="m">&lt; 1 s</span></div>
          <div><span className="k">$</span> <span className="w">claude</span> -p &quot;fix the failing test&quot;</div>
          <div className="m">● Reading src/auth/session.ts</div>
          <div className="m">● Editing 2 files</div>
          <div><span className="g">✓</span> 214 tests passed</div>
          <div><span className="k">$</span> <span className="w">git</span> push origin fix/session</div>
        </div>
      ),
    },
    {
      cap: 'Browsers', x: 420, y: 18, w: 190, h: 120, capAt: 'tr', wire: [610, 18], to: 235,
      body: (
        <div className="mini" style={{ background: 'var(--surface)', boxShadow: 'inset 0 0 0 1px var(--line-2)' }}>
          <div style={{ display: 'flex', gap: 4, padding: '7px 8px', borderBottom: '1px solid var(--line)' }}>
            <i style={{ width: 6, height: 6, background: 'var(--line-2)' }} /><i style={{ width: 6, height: 6, background: 'var(--line-2)' }} /><i style={{ width: 6, height: 6, background: 'var(--line-2)' }} />
            <span style={{ marginLeft: 8, color: 'var(--mute-2)' }}>cdp://brw_2m8q</span>
          </div>
          <div style={{ padding: '10px 10px 0', display: 'grid', gap: 6 }}>
            <i style={{ height: 8, width: '70%', background: 'var(--ink)' }} />
            <i style={{ height: 5, width: '90%', background: 'var(--line)' }} />
            <i style={{ height: 5, width: '80%', background: 'var(--line)' }} />
            <i style={{ height: 16, width: 64, background: 'var(--violet)', marginTop: 4 }} />
          </div>
        </div>
      ),
    },
    {
      cap: 'CI/CD runners', x: 250, y: 300, w: 200, h: 124, capAt: 'tl', wire: [450, 300], to: 175,
      body: (
        <div className="mini is-dark">
          <div className="m">one runs-on: line changed</div>
          <div><span className="g">✓</span> <span className="w">build</span> <span className="m">· 1m 12s</span></div>
          <div><span className="g">✓</span> <span className="w">test (node 22)</span> <span className="m">· 2m 40s</span></div>
          <div><span className="k">●</span> <span className="w">e2e</span> <span className="m">· running</span></div>
          <div><span className="m">○ deploy · queued</span></div>
        </div>
      ),
    },
    {
      cap: 'AI Gateway', x: 440, y: 490, w: 220, h: 120, capAt: 'tl', wire: [660, 490], to: 125,
      body: (
        <div className="mini is-dark">
          <div className="m">POST /v1/chat/completions</div>
          <svg viewBox="0 0 200 50" style={{ width: '100%', height: 54, marginTop: 6 }} aria-hidden>
            <polyline fill="none" stroke="#a78bfa" strokeWidth="1.4" points="0,40 14,36 28,38 42,30 56,33 70,24 84,27 98,18 112,22 126,14 140,19 154,10 168,15 182,8 200,12" />
            <polyline fill="none" stroke="#3a3a46" strokeWidth="1" points="0,46 200,46" />
          </svg>
          <div><span className="g">200</span> <span className="m">· failover ready</span></div>
        </div>
      ),
    },
  ];
  const onRing = (deg: number) => [RING.cx + RING.r * Math.cos((deg * Math.PI) / 180), RING.cy + RING.r * Math.sin((deg * Math.PI) / 180)];
  return (
    <div className="v2-map" aria-hidden>
      <svg className="v2-wires" viewBox="0 0 900 640" preserveAspectRatio="none" style={{ color: 'var(--line-2)' }}>
        <circle cx={RING.cx} cy={RING.cy} r={RING.r} fill="none" stroke="currentColor" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
        {tiles.map((t) => {
          const [x, y] = onRing(t.to);
          return <line key={t.cap} x1={t.wire[0]} y1={t.wire[1]} x2={x} y2={y} stroke="currentColor" strokeWidth="1" vectorEffect="non-scaling-stroke" />;
        })}
        <path d={`M ${RING.cx + 6} ${RING.cy + RING.r - 8} l -8 8 l 8 8`} fill="none" stroke="var(--ink)" style={{ stroke: 'var(--ink)' }} strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
      </svg>
      {tiles.map((t) => (
        <div key={t.cap} className="v2-tile" style={{ ...pct(t.x, t.y), width: `${(t.w / 900) * 100}%`, height: `${(t.h / 640) * 100}%` }}>
          <div className="v2-tile-box">{t.body}</div>
          <div className="v2-tile-cap" style={t.capAt === 'tr' ? { left: '100%', bottom: '100%', marginLeft: 4 } : { right: '100%', top: -2, marginRight: 6, textAlign: 'right' }}>{t.cap}</div>
        </div>
      ))}
      {[
        { t: 'Schedule', deg: 270 },
        { t: 'Isolate', deg: 150 },
        { t: 'Persist', deg: 30 },
      ].map((l) => {
        const [x, y] = onRing(l.deg);
        return <div key={l.t} className="v2-ring-label" style={pct(x, y)}>{l.t}</div>;
      })}
      <div className="v2-ring-center" style={pct(RING.cx, RING.cy)}>One control plane.<br />Every host you own.</div>
    </div>
  );
}

// ── product screen mock-ups ────────────────────────────────────────────────────────────────────────────────────
// The product explainers: each shows how the thing works, with the real calls from the docs. No mock dashboards.
function Explain({ title, children, code }: { title: string; children: ReactNode; code: string }) {
  return (
    <figure className="v2-x">
      <figcaption className="v2-x-h">{title}</figcaption>
      <div className="v2-x-body">{children}</div>
      <pre className="v2-x-code"><code>{code}</code></pre>
    </figure>
  );
}

// docs/billing.md "Sandboxes": what each state bills.
const LIFECYCLE = [
  { act: 'create', state: 'Running', bill: 'vCPU, RAM and disk, per second', note: 'under a second from the call' },
  { act: 'stop', state: 'Stopped', bill: 'disk only', note: 'start or resume when you need it' },
  { act: 'archive', state: 'Archived', bill: 'half the disk rate', note: 'nothing deleted' },
];

export function SandboxScreen() {
  return (
    <Explain
      title="A sandbox's life, and what each state bills"
      code={`const sbx = await client.sandboxes.create({ template: "pt-base" });
await sbx.waitRunning();
const { stdout } = await sbx.exec(["uname", "-a"]);

const snap = await sbx.snapshot();  // freeze this state
const f = await sbx.fork();         // an identical copy`}
    >
      <ol className="v2-life">
        {LIFECYCLE.map((s) => (
          <li key={s.state}>
            <span className="act">{s.act}</span>
            <div className="st">
              <b>{s.state}</b>
              <span className="bill">{s.bill}</span>
              <span className="note">{s.note}</span>
            </div>
          </li>
        ))}
      </ol>
      <div className="v2-fork">
        <span className="act">snapshot · fork</span>
        <div className="kids">{['eval 1', 'eval 2', 'eval 3', 'eval 4'].map((k) => <span key={k}>{k}</span>)}</div>
        <span className="note">every copy starts from the same state</span>
      </div>
    </Explain>
  );
}

export function VolumeScreen() {
  const boxes = [
    { name: 'agent 1', st: 'running' },
    { name: 'agent 2', st: 'running' },
    { name: 'agent 3', st: 'deleted' },
  ];
  return (
    <Explain
      title="One volume, many sandboxes"
      code={`pt sandbox create -t pt-base -v data:/data

# inside the sandbox: save its changes as a commit
pt-vol commit /data`}
    >
      <div className="v2-vol">
        <div className="boxes">
          {boxes.map((b) => (
            <div key={b.name} className={`box${b.st === 'deleted' ? ' is-gone' : ''}`}>
              <span className="n">{b.name}</span>
              <span className="s">{b.st === 'deleted' ? 'deleted · files kept' : 'mounts /data'}</span>
            </div>
          ))}
        </div>
        <div className="wire" aria-hidden />
        <div className="vol">
          <span className="n">volume “data”</span>
          <div className="commits">{['c1', 'c2', 'c3', 'c4'].map((c, i) => <span key={c} className={i === 3 ? 'is-head' : undefined}>{i === 3 ? 'head' : c}</span>)}</div>
          <span className="s">every change a commit · tag, restore or fork it</span>
        </div>
        <div className="wire" aria-hidden />
        <div className="store">object storage, the source of truth</div>
      </div>
    </Explain>
  );
}

export function InferenceScreen() {
  return (
    <Explain
      title="One endpoint, any OpenAI client"
      code={`client = OpenAI(
    base_url="https://api.platinum.dev/v1/inference",
    api_key=os.environ["PLATINUM_API_KEY"],
)
completion = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{"role": "user", "content": "What is 2 + 2? Answer with the number only."}],
)
print(completion.usage)  # includes \`cost\` in USD`}
    >
      <div className="v2-flow-x">
        <div className="node">Your agent<span>any OpenAI client</span></div>
        <div className="arrow" aria-hidden>→</div>
        <div className="node is-us">AI Gateway<span>one key · zero retention</span></div>
        <div className="arrow" aria-hidden>→</div>
        <div className="node models">{MODELS.map((m) => <code key={m.id}>{m.id}</code>)}</div>
      </div>
      <div className="v2-flow-foot">
        <span>A slow or failing upstream: the request moves to the next one.</span>
        <span>Each response carries <code>usage.cost</code>, billed to the credits your sandboxes use.</span>
      </div>
    </Explain>
  );
}

export function HostsViz() {
  const hosts = [
    { name: 'eu-west', vms: 6 },
    { name: 'us-east', vms: 4 },
    { name: 'your rack', vms: 5 },
  ];
  return (
    <Explain
      title="One control plane, any number of hosts"
      code={`# the control plane, on one server
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \\
  | bash -s -- --domain api.example.com --email you@example.com

# each sandbox host: the install command the control plane prints
curl -fsSL -H 'Authorization: Bearer htok_…' https://api.example.com/install.sh \\
  | sudo bash -s -- htok_… https://api.example.com eu-west eu-west`}
    >
      <div className="v2-arch">
        <div className="cp">
          <b>Control plane</b>
          <span>API · Postgres as the queue · object storage</span>
        </div>
        <div className="links" aria-hidden>{hosts.map((h) => <i key={h.name} />)}</div>
        <div className="hosts">
          {hosts.map((h) => (
            <div key={h.name} className="host">
              <b>{h.name}</b>
              <span>KVM host</span>
              <div className="vms">{Array.from({ length: 8 }, (_, i) => <i key={i} className={i < h.vms ? 'on' : undefined} />)}</div>
            </div>
          ))}
        </div>
        <div className="v2-flow-foot"><span>Each square is a micro-VM with its own kernel.</span></div>
      </div>
    </Explain>
  );
}

// ── content ────────────────────────────────────────────────────────────────────────────────────────────────────
/** The page body. `scroller`: the /v2-og-scroller layout, where the left journey pane is the visual and carries the
 *  section index, so the hero drops its map and the panels drop their own index. */
export async function V2Main({ scroller = false }: { scroller?: boolean }) {
  const stars = await kortixStars();
  return (
  <main>
    {/* ── hero ─────────────────────────────────────────────────────────── */}
    <section className="v2-wrap">
      <div className={`v2-hero${scroller ? ' is-solo' : ''}`}>
        <div style={{ position: 'relative', zIndex: 1 }}>
          <div className="v2-label">[ The self-hostable AI cloud ]</div>
          <h1 className="v2-h1">The AI agent cloud.</h1>
          <p className="v2-lede">Sandboxes, Volumes, AI Gateway &amp; more.</p>
          <div className="v2-hero-actions">
            <CopyPromptButton />
            <a href="/dashboard#signup" className="v2-btn is-grey">Get started</a>
          </div>
          <div className="v2-hero-hint"><span className="dot" />Paste the prompt into Claude Code, Codex or any coding agent.</div>
        </div>
        {!scroller && <HeroMap />}
      </div>
    </section>

    {/* ── works with ───────────────────────────────────────────────────── */}
    <section className="v2-wrap" style={{ paddingBottom: 20 }}>
      <div className="v2-strip">
        {['Cloud Hypervisor', 'Any Docker image', 'TypeScript SDK', 'Python SDK', 'MCP server', 'GitHub Actions'].map((t) => <div key={t}>{t}</div>)}
      </div>
      <div className="v2-backed">
        <span className="v2-label">Runs agents like</span>
        {['Claude Code', 'Codex', 'OpenCode', 'Pi', 'Your own harness'].map((t) => <span key={t} className="v2-label is-mute">{t}</span>)}
      </div>
    </section>

    {/* ── gradient band ────────────────────────────────────────────────── */}
    <section className="v2-band">
      <div className="v2-band-fx"><BandShader /></div>
      <div className="v2-wrap v2-band-inner">
        <h2>Run your own<br />AI cloud.</h2>
        <div>
          <p>Every primitive your agents need, on hardware you control. One control plane schedules every host, in one region or many.</p>
          <div className="v2-hero-actions" style={{ marginTop: 28 }}>
            <CopyPromptButton tone="is-white" />
            <a href="/docs/self-hosting" className="v2-btn is-glass">Self-host it</a>
          </div>
        </div>
      </div>
    </section>

    {/* ── products, with the sticky index ──────────────────────────────── */}
    <div className={`v2-wrap v2-flow${scroller ? ' is-solo' : ''}`}>
      {!scroller && <SectionIndex items={SECTIONS} />}
      <div>
        <Panel id="compute" n={1} label="Sandboxes" head={<>Sandboxes. <span className="soft">A full computer per agent, started when you ask. Its own kernel, disk and network, isolated like a virtual machine.</span></>}>
          <Stats items={[
            { v: '< 1 s', k: 'from create call to running code' },
            { v: '$0', k: 'compute while stopped: only the disk bills' },
            { v: 'Any', k: 'Docker image becomes the starting disk' },
          ]} />
          <div className="v2-panel-body">
            <div className="v2-feats">
              <Feat title="On demand" icon={<Cube size={18} />} body="Started when you ask, billed by the second. Stop keeps memory where it can, and resume picks up mid-task." link={{ href: '/docs/sandboxes', label: 'Sandboxes docs' }} />
              <Feat title="Snapshot and fork" icon={<GitFork size={18} />} body="Freeze one state and fork it as often as you need. Every copy starts identical: one per eval, branch or attempt." link={{ href: '/docs/snapshots', label: 'Snapshots docs' }} />
              <Feat title="From any Docker image" icon={<Package size={18} />} body="Build the starting disk from any Linux container image, or from a declarative spec." link={{ href: '/docs/templates', label: 'Templates docs' }} />
              <Feat title="Egress and secrets" icon={<Lock size={18} />} body="Allowlists per sandbox, and secrets only its host sees: the agent calls your APIs without holding the keys. Expose a port as a signed preview URL." link={{ href: '/docs/networking', label: 'Networking docs' }} />
            </div>
            <SandboxScreen />
          </div>
        </Panel>

        <Panel id="storage" n={2} label="Volumes" head={<>Volumes. <span className="soft">One filesystem for every agent. Mount one volume into every sandbox and every agent sees the same files, long after the sandbox is gone.</span></>}>
          <Stats items={[
            { v: '1 TiB', k: 'per volume on paid plans; it grows on its own, no size to pick' },
            { v: '~40 ms', k: 'per fsync in durable mode, copied off the host' },
            { v: '$0.0599', k: 'per GiB-month of compressed unique data' },
          ]} />
          <div className="v2-panel-body is-flip">
            <VolumeScreen />
            <div className="v2-feats">
              <Feat title="Files that outlive the sandbox" icon={<Database size={18} />} body="Delete the sandbox, keep the work. The next sandbox mounts the same files where the last one left them." link={{ href: '/docs/volumes', label: 'Volumes docs' }} />
              <Feat title="Always in sync" icon={<HardDrives size={18} />} body="One shared state. Every mount reads and writes the same files and sees the others’ writes within moments." />
              <Feat title="Every change is a commit" icon={<GitFork size={18} />} body="On block volumes, tag a version, restore an old one, or fork it into a new volume. A restore is a new commit, so nothing is lost." />
              <Feat title="No sandbox needed" icon={<Lightning size={18} />} body="Read, write and list files straight from the API: ingest data before an agent starts, collect results after." />
            </div>
          </div>
        </Panel>

        <Panel id="inference" n={3} label="AI Gateway" head={<>AI Gateway. <span className="soft">Open and frontier models with zero data retention, through one OpenAI-compatible API, next to your sandboxes.</span></>}>
          <Stats items={[
            { v: '1M', k: 'tokens of context on every model' },
            { v: '0', k: 'prompts or outputs stored or trained on' },
            { v: '1 price', k: 'per model, at every hour of the day' },
          ]} />
          <div className="v2-models">
            {MODELS.map((m) => (
              <div key={m.id} className="v2-model">
                <div className="v2-model-h"><span className="mk">{m.mono}</span><span>{m.name}</span><span className="v2-tag is-live">Live</span></div>
                <div className="v2-model-id">{m.id}</div>
                <dl>
                  <div><dt>Input</dt><dd>${m.input} / 1M</dd></div>
                  <div><dt>Cached input</dt><dd>${m.cached} / 1M</dd></div>
                  <div><dt>Output</dt><dd>${m.output} / 1M</dd></div>
                  <div><dt>Context</dt><dd>1M · {m.vision ? 'vision · ' : ''}tools</dd></div>
                </dl>
              </div>
            ))}
          </div>
          <div className="v2-panel-body is-flip">
            <InferenceScreen />
            <div className="v2-feats">
              <Feat title="Any OpenAI client" icon={<Cpu size={18} />} body="Set the base URL and a Platinum key. Function calling on every model; images and reasoning where listed." link={{ href: '/docs/inference', label: 'AI Gateway docs' }} />
              <Feat title="Failover built in" icon={<TreeStructure size={18} />} body="When a provider slows or fails, the request moves to the next one. Your agent sees one endpoint." />
              <Feat title="Billed with everything else" icon={<Database size={18} />} body="Every response reports its own cost, drawn from the same credits as your sandboxes." />
              <Feat title="Your own GPUs, next" icon={<HardDrives size={18} />} body="GPU compute and inference on your own hardware are planned, behind this same endpoint." link={{ href: '/roadmap', label: 'Roadmap' }} />
            </div>
          </div>
        </Panel>

        <Panel id="ship" n={4} label="Early access" head={<>In the age of AI, infrastructure keeps being reinvented. <span className="soft">Agents keep needing new pieces. We build each one on the same sandbox compute primitive, so it gets the same isolation, speed and price. More are coming.</span></>}>
          <div className="v2-early">
            {EARLY.map((e) => (
              <a key={e.title} href="/dashboard#signup" className="v2-early-card">
                <div className="v2-early-h">
                  <span className="v2-early-icon">{ICON[e.title]}</span>
                  <span className={`v2-tag ${MATURITY[e.title] === 'Alpha' ? 'is-alpha' : 'is-early'}`}>{MATURITY[e.title]}</span>
                </div>
                <div className="v2-early-t">{e.title}</div>
                <div className="v2-early-d">{e.line}</div>
                <ul>{e.facts.map((f) => <li key={f}>{f}</li>)}</ul>
                <span className="v2-early-l">Get access <ArrowRight size={14} /></span>
              </a>
            ))}
          </div>
          <a href="/dashboard#signup" className="v2-early-card v2-early-alt">
            <div className="v2-early-h">
              <span className="v2-early-icon">{ICON[WORKERS.title]}</span>
              <span className="v2-label is-mute">A second runtime</span>
              <span className={`v2-tag ${MATURITY[WORKERS.title] === 'Alpha' ? 'is-alpha' : 'is-early'}`}>{MATURITY[WORKERS.title]}</span>
            </div>
            <div>
              <div className="v2-early-t">{WORKERS.title}</div>
              <div className="v2-early-d">{WORKERS.line}</div>
            </div>
            <ul>{WORKERS.facts.map((f) => <li key={f}>{f}</li>)}</ul>
            <span className="v2-early-l">Get access <ArrowRight size={14} /></span>
          </a>
        </Panel>

        <Panel id="pricing" n={5} label="Pricing" head={<>Pay for what runs. <span className="soft">Billed by the second from prepaid credits, a third under other sandbox clouds. Self-hosted, there is no per-sandbox fee.</span></>}>
          <div className="v2-rates">
            <div className="v2-rate">
              <div className="v2-rate-h"><Cube size={18} />Sandboxes</div>
              <div className="v2-rate-big">$0.0324<span> / vCPU-hour</span></div>
              <dl>
                <dt>RAM</dt><dd>$0.0108 / GiB-hour</dd>
                <dt>Disk</dt><dd>$0.0526 / GB-month</dd>
                <dt>Stopped</dt><dd>disk only</dd>
              </dl>
            </div>
            <div className="v2-rate">
              <div className="v2-rate-h"><Database size={18} />Volumes</div>
              <div className="v2-rate-big">$0.0599<span> / GiB-month</span></div>
              <dl>
                <dt>Billed on</dt><dd>compressed unique data</dd>
                <dt>Snapshots</dt><dd>$0.0526 / GiB-month</dd>
                <dt>Egress</dt><dd>$0.04 / GiB</dd>
              </dl>
            </div>
            <div className="v2-rate">
              <div className="v2-rate-h"><Cpu size={18} />AI Gateway</div>
              <div className="v2-rate-big">$0.15<span> / 1M input tokens, from</span></div>
              <dl>
                <dt>Per 1M tokens</dt><dd>in · cached · out</dd>
                <dt>GLM 5.3 Flash</dt><dd>$0.15 · $0.03 · $0.50</dd>
                <dt>DeepSeek V4.1 Flash</dt><dd>$0.30 · $0.006 · $1.20</dd>
                <dt>Amazon Ergo</dt><dd>$1.50 · $0.04 · $3.75</dd>
                <dt>Data</dt><dd>zero retention</dd>
              </dl>
            </div>
          </div>
          <PriceCompare />
          <div className="v2-hero-actions" style={{ padding: '0 40px 44px' }}>
            <CopyPromptButton />
            <a href="/dashboard#signup" className="v2-btn is-grey">Get started</a>
            <a className="v2-link" href="/pricing" style={{ marginLeft: 18 }}>Full pricing <ArrowRight size={14} /></a>
          </div>
        </Panel>

        <Panel id="selfhost" n={6} label="Self-host" head={<>Your machines. Your cloud. <span className="soft">Run the whole platform on hardware you own. Start the control plane with one command, then add machines with KVM as capacity.</span></>}>
          <Stats items={[
            { v: '1', k: 'command to start the control plane' },
            { v: '~51', k: 'sandboxes of 2 vCPU and 4 GiB on one 256 GB host' },
            { v: '$0', k: 'per-sandbox fee: you pay for your hardware' },
          ]} />
          <div className="v2-panel-body" style={{ paddingBottom: 0 }}>
            <div className="v2-feats">
              <Feat title="Sovereign" body="Run it in your datacenter, on rented bare metal, or in the region your compliance rules require." />
              <Feat title="Orchestrated" body="Every Linux machine with KVM you add is capacity. One control plane schedules across all your hosts and regions." />
              <Feat title="Isolated" body="Every sandbox, runner job, app and browser runs in its own Cloud Hypervisor micro-VM with its own kernel." />
              <Feat title="Simple to run" body="Postgres is the queue. No message broker, no service mesh, no Kubernetes." />
            </div>
            <div className="v2-arch-wrap"><HostsViz /></div>
          </div>
          <div className="v2-hero-actions" style={{ padding: '36px 40px 44px', alignItems: 'center' }}>
            <CopyPromptButton />
            <a href="/dashboard#signup" className="v2-btn is-grey">Get started</a>
            <a className="v2-link" href="/docs/self-hosting" style={{ marginLeft: 18 }}>Self-hosting guide <ArrowRight size={14} /></a>
          </div>
        </Panel>
      </div>
    </div>

    {/* ── about: the team, from the home page's About section ─────────────── */}
    <section className="v2-wrap v2-about" aria-labelledby="v2-about">
      <div className="v2-label">[ About ]</div>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/team.webp" width={1600} height={900} loading="lazy" decoding="async" alt="The Kortix team" className="v2-about-img" />
      <div className="v2-about-body">
        <h2 id="v2-about">Built by the Kortix team.</h2>
        <div>
          <p>
            <a href="https://kortix.com" target="_blank" rel="noopener noreferrer">Kortix</a> is the open-source Company OS, with{' '}
            <strong>{formatStars(stars)} stars</strong> on GitHub. Its agents ran <strong>3+ million sandboxes</strong> on other clouds, so we
            built our own. Platinum <strong>runs Kortix in production today</strong>.
          </p>
          <div className="v2-about-links">
            <a href="https://kortix.com" target="_blank" rel="noopener noreferrer" className="v2-btn is-grey is-sm">kortix.com</a>
            <a href="https://github.com/kortix-ai/suna" target="_blank" rel="noopener noreferrer" className="v2-btn is-grey is-sm">Kortix on GitHub · {formatStars(stars)} stars</a>
          </div>
        </div>
      </div>
    </section>

    {/* ── close ────────────────────────────────────────────────────────── */}
    <section className="v2-wrap v2-close">
      <div className="v2-label" style={{ marginBottom: 22 }}>One platform</div>
      <h2>Own your infrastructure.</h2>
      <p>Sandboxes, storage, CI and an AI Gateway for your agents, on hardware you control.</p>
      <div className="v2-hero-actions" style={{ justifyContent: 'center' }}>
        <CopyPromptButton />
        <a href="/dashboard#signup" className="v2-btn is-grey">Get started</a>
      </div>
    </section>
  </main>
  );
}
