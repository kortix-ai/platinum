// /split — the homepage concept's classic variant: the live
// landing's own skeleton (split pane: the scale journey on the left, a
// scrolling document on the right) set in the /brand system: Geist headlines
// and body, IBM Plex Mono labels and code, Doto readouts, the drawn wordmark,
// one light per product. The full-page variant at / leads; this one
// keeps the journey for the team that loves it.

import type { Metadata } from 'next';
import '../../_landing/landing.css';
import InstallCode from '../../_landing/install-code';
import { highlight } from '../../_landing/highlight';
import { SNIPPETS, type Tab } from '../../_landing/snippets';
import LeftPane from '../_parts/left-pane';
import SitePane from '../_parts/site-pane';
import Viewfinder from '../_parts/viewfinder';
import ProductVisual from '../_parts/product-visual';
import { MODELS, product } from '../_parts/products';
import ProductCards from '../_parts/product-cards';
import FleetPricing from '../_parts/fleet-pricing';
import { ContactButton, ContactDialog } from '../_parts/contact';
import RevealFooter from '../../brand/_kit/reveal-footer';
import SiteFooter from '../_parts/site-footer';
import { POSTS } from '../_parts/posts';
import SwarmGrid from '../_parts/swarm-grid';
import '../site.css';
import '../full.css';

export const metadata: Metadata = {
  title: { absolute: 'Platinum: the AI agent cloud' },
  description: 'Sandboxes, volumes and inference for AI agents.',
  alternates: { canonical: '/' },
  robots: { index: false },
};

const PAD = 'px-6 sm:px-10 lg:px-14';

const SBX = product('sandboxes'), VOL = product('volumes'), INF = product('inference');

const SANDBOX = [
  { k: 'On demand', v: 'Started when you ask, billed by the second.', c: 'pt sandbox create -t pt-base' },
  { k: 'Stop and resume', v: 'Resume where it stopped.', c: 'pt sandbox stop <id>' },
  { k: 'Egress and secrets', v: 'Allowlists, and secrets only their host sees.', c: 'pt sandbox egress <id> --mode allow' },
  { k: 'Preview URLs', v: 'Expose a port as a signed link.', c: 'pt sandbox expose <id> 8080' },
];

const VOLUME = [
  { k: 'Always in sync', v: 'One shared state. Writes reach every mount.', c: 'pt sandbox create -v data:/data' },
  { k: 'Commit and pull', v: 'Private copies, merged per file.', c: 'pt vol log data' },
  { k: 'Branch any version', v: 'Fork a volume from any commit or tag.', c: 'pt vol fork data exp --at v1' },
  { k: 'No sandbox needed', v: 'Read and write from the CLI or API.', c: 'pt vol cp -r ./ds data:/' },
];

const INFERENCE = [
  { k: 'Any OpenAI client', v: 'Set the base URL and a Platinum key.' },
  { k: 'Tools and vision', v: 'Function calling on every model; images where listed.' },
  { k: 'One price per model', v: 'The maker’s list price, at every hour.' },
];

const HARNESSES = ['Codex', 'Claude Code', 'OpenCode', 'Pi', 'your own'];

function Band({ name, ix, light, meta }: { name: string; ix?: string; light?: string; meta?: React.ReactNode }) {
  return (
    <div className="pt-band ps-band" style={light ? { ['--light' as string]: light } : undefined}>
      <span className="pt-label">
        {light && <span className="ps-sq" aria-hidden />}{name}{ix && <span className="ps-ix">{ix}</span>}
      </span>
      {meta && <span className="pt-band-meta">{meta}</span>}
    </div>
  );
}

function Rows({ rows, ix, light }: { rows: { k: string; v: string; c?: string }[]; ix: string; light: string }) {
  return (
    <div className="ps-rows" style={{ ['--light' as string]: light }}>
      {rows.map((r, i) => (
        <div key={r.k} className="ps-row" data-code={r.c ? '1' : '0'}>
          <span className="n">{ix}.{i + 1}</span>
          <div style={{ minWidth: 0 }}>
            <div className="k">{r.k}</div>
            <div className="v">{r.v}</div>
          </div>
          {r.c && <code className="c"><b>$</b> {r.c}</code>}
        </div>
      ))}
    </div>
  );
}

// Hero options for the right pane's README, picked with ?hero=: 'journey'
// (the left pane alone, as live) or 'a' the fleet floor (default).
const SPLIT_HEROES = ['journey', 'a'] as const;

export default async function HomeConcept({ searchParams }: { searchParams: Promise<{ hero?: string }> }) {
  const q = (await searchParams).hero;
  const hero = (SPLIT_HEROES as readonly string[]).includes(q ?? '') ? q! : 'a';
  const codeHtml = Object.fromEntries(
    await Promise.all((Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)])),
  ) as Record<Tab, string>;

  return (
    <div className="landing-root pt-site" style={{ display: 'flex', height: '100vh', overflow: 'hidden' }}>
      <LeftPane />
      <SitePane>
        <div className="reveal-page">
        {/* ── README ─────────────────────────────────────────────────── */}
        <section id="readme" className={`${PAD} pt-14 pb-16`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">README</span></div>
          {hero === 'a' && <div className="sp-hero sp-swarm" aria-hidden><SwarmGrid /></div>}
          <h1 className="ps-h1">The AI agent cloud.</h1>
          <p className="pt-lede">Sandboxes, volumes and inference for billions of agents.</p>
          <div className="pt-readouts">
            <div><div className="doto">2.1 s</div><div className="k">Create</div></div>
            <div><div className="doto">1.5 s</div><div className="k">Resume</div></div>
            <div><div className="doto">0.2 s</div><div className="k">Command</div></div>
          </div>
          <div className="pt-frame" style={{ maxWidth: 760 }}><InstallCode html={codeHtml} /></div>
        </section>

        {/* ── PRODUCTS ───────────────────────────────────────────────── */}
        <section id="products" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Products</span><span className="pt-band-meta">One account · one bill</span></div>
          <h2 className="ps-h2" style={{ marginBottom: 28 }}>One cloud, <span className="dim">three products.</span></h2>
          <ProductCards />
        </section>

        {/* ── SANDBOXES ──────────────────────────────────────────────── */}
        <section id="sandboxes" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60, ['--light' as string]: SBX.light }}>
          <Band name="Sandboxes" ix={SBX.ix} light={SBX.light} meta="A computer per agent" />
          <h2 className="ps-h2">A computer per agent. <span className="dim">Sealed at the boundary.</span></h2>
          <p className="pt-lede">Its own kernel, disk and network, isolated like a virtual machine.</p>
          <Viewfinder g="boot" seed={400} accent={SBX.light} tag={<>Cold starts · <b style={{ color: SBX.light }}>on demand</b></>} label="template · pt-base" className="ps-plate" />
          <Rows rows={SANDBOX} ix="1" light={SBX.light} />
          <p className="fl-tech" style={{ margin: '12px 0 0', fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--pt-500)' }}>Under the hood: each sandbox is a Cloud Hypervisor microVM.</p>
        </section>

        {/* ── AGENT SWARMS ───────────────────────────────────────────── */}
        <section id="swarms" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60, ['--light' as string]: SBX.light }}>
          <Band name="Agent swarms" light={SBX.light} meta="Built on sandboxes" />
          <h2 className="ps-h2">One snapshot. <span className="dim">Billions of agents.</span></h2>
          <p className="pt-lede">Fork one sandbox as often as you need. Every copy starts identical.</p>
          <div className="ps-split">
            <Viewfinder g="swarm" seed={100} accent={SBX.light} tag={<>Fleet · <b style={{ color: SBX.light }}>× billions</b></>} label="one sandbox per agent" className="ps-split-vf" />
            <div className="ps-split-b">
              <div className="ps-code">
                <div className="ps-code-h"><span>fork.sh</span><span>bash</span></div>
                <pre>
                  <span className="p">$</span> BASE=$(pt sandbox create -t pt-base -q){'\n'}
                  <span className="p">$</span> pt sandbox snapshot $BASE{'\n'}
                  <span className="p">$</span> <span className="m">for</span> i <span className="m">in</span> $(seq 1000); <span className="m">do</span>{'\n'}
                  {'    '}pt sandbox fork $BASE -q &amp;{'\n'}
                  {'  '}<span className="m">done</span>
                </pre>
              </div>
              <div className="ps-harness">
                <span className="pt-label">Any harness</span>
                <div className="pt-chips">{HARNESSES.map((h) => <span key={h} className="pt-chip">{h}</span>)}</div>
              </div>
            </div>
          </div>
        </section>

        {/* ── VOLUMES ────────────────────────────────────────────────── */}
        <section id="volumes" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60, ['--light' as string]: VOL.light }}>
          <Band name="Volumes" ix={VOL.ix} light={VOL.light} meta="Versioned, shared disks" />
          <h2 className="ps-h2">One filesystem. <span className="dim">For every agent.</span></h2>
          <p className="pt-lede">Mount one volume into every sandbox. Every agent sees the same files.</p>
          <div className="ps-plate ps-art"><ProductVisual kind="volumes" light={VOL.light} /></div>
          <Rows rows={VOLUME} ix="2" light={VOL.light} />
        </section>

        {/* ── INFERENCE ──────────────────────────────────────────────── */}
        <section id="inference" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60, ['--light' as string]: INF.light }}>
          <Band name="Inference" ix={INF.ix} light={INF.light} />
          <h2 className="ps-h2">Models from China. <span className="dim">Zero retention.</span></h2>
          <p className="pt-lede">DeepSeek and GLM through one OpenAI-compatible API, next to your sandboxes.</p>
          <div className="ps-plate ps-plate-short ps-art"><ProductVisual kind="inference" light={INF.light} /></div>

          <div className="ps-models">
            {MODELS.map((m) => (
              <article key={m.id} id={m.anchor} className="ps-model" style={{ scrollMarginTop: 80 }}>
                <header>
                  <span className="mono-sq" aria-hidden>{m.mono}</span>
                  <span style={{ minWidth: 0 }}>
                    <span className="nm">{m.name}</span>
                    <span className="mk">{m.maker} · China</span>
                  </span>
                  <span className="zdr">Zero retention</span>
                </header>
                <code className="id">{m.id}</code>
                <dl className="specs">
                  <div><dt>Context</dt><dd>{m.context}</dd></div>
                  <div><dt>Max output</dt><dd>{m.maxOut}</dd></div>
                  <div><dt>Vision</dt><dd>{m.vision ? 'Yes' : 'No'}</dd></div>
                  <div><dt>Reasoning</dt><dd>{m.efforts.join(' · ')}</dd></div>
                </dl>
                <div className="price">
                  <div><span className="doto">${m.price.input}</span><span className="u">input</span></div>
                  <div><span className="doto">${m.price.cached}</span><span className="u">cached</span></div>
                  <div><span className="doto">${m.price.output}</span><span className="u">output</span></div>
                </div>
                <div className="per">USD per 1M tokens</div>
              </article>
            ))}
          </div>

          <div className="ps-split ps-split-code">
            <div className="ps-code" style={{ border: 0 }}>
              <div className="ps-code-h"><span>agent.py</span><span>openai sdk</span></div>
              <pre>
                <span className="m">import</span> os{'\n'}
                <span className="m">from</span> openai <span className="m">import</span> OpenAI{'\n\n'}
                client = OpenAI({'\n'}
                {'    '}base_url=<span className="s">&quot;https://api.platinum.dev/v1/inference&quot;</span>,{'\n'}
                {'    '}api_key=os.environ[<span className="s">&quot;PLATINUM_API_KEY&quot;</span>],{'\n'}
                ){'\n\n'}
                client.chat.completions.create({'\n'}
                {'    '}model=<span className="s">&quot;deepseek-v4.1-flash&quot;</span>,{'\n'}
                {'    '}messages=[{'{'}<span className="s">&quot;role&quot;</span>: <span className="s">&quot;user&quot;</span>, <span className="s">&quot;content&quot;</span>: <span className="s">&quot;…&quot;</span>{'}'}],{'\n'}
                )
              </pre>
            </div>
            <div className="ps-split-b">
              <Rows rows={INFERENCE} ix="3" light={INF.light} />
              <div className="ps-access">
                <a href="/dashboard#signup" className="ps-btn">Start building <span aria-hidden>›</span></a>
                <a href="/docs/inference" className="ps-btn ps-btn-q">Inference docs</a>
              </div>
            </div>
          </div>
        </section>

        {/* ── PRICING (the live calculator) ─────────────────────────── */}
        <section id="pricing" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Pricing</span><span className="pt-band-meta">Billed by the second</span></div>
          <h2 className="ps-h2">Competitive pricing. <span className="dim">Cheaper than every cloud we compare.</span></h2>
          <p className="pt-lede" style={{ marginBottom: 32 }}>Pick a size and a fleet. Every provider at its published rates.</p>
          <FleetPricing />
        </section>

        {/* ── LOG ────────────────────────────────────────────────────── */}
        <section id="log" className={`${PAD} py-16 pt-frame-t`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Log</span><a href="/blog" className="pt-band-meta" style={{ color: 'var(--pt-400)' }}>All entries →</a></div>
          <h2 className="ps-h2" style={{ marginBottom: 28 }}>How Platinum works.</h2>
          <div className="pt-log ps-log">
            {POSTS.slice(0, 4).map((p) => (
              <a key={p.slug} href={`/blog#${p.slug}`} className="pt-entry">
                <div className="date"><span className="doto">{p.day}</span><span>{p.month} 2026</span></div>
                <div style={{ minWidth: 0 }}><div className="tag">{p.tag}</div><div className="title">{p.title}</div></div>
                <span className="arrow" aria-hidden>→</span>
              </a>
            ))}
          </div>
        </section>

        {/* ── GET STARTED ───────────────────────────────────────────── */}
        <section id="start" className={`${PAD} py-20 pt-frame-t`} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Get started</span></div>
          <h2 className="ps-h2" style={{ marginBottom: 40 }}>Start building.</h2>
          <div className="ps-start">
            <a href="/dashboard#signup" className="ps-start-c">
              <div className="pt-label">Cloud</div>
              <div className="t">Open the dashboard</div>
              <div className="s">Create a sandbox in a minute. Billed by the second.</div>
              <div className="cta">Start building<span>→</span></div>
            </a>
            <a href="/docs" className="ps-start-c">
              <div className="pt-label">Migrate</div>
              <div className="t">Switch in an afternoon</div>
              <div className="s">The CLI, SDKs and API reference.</div>
              <div className="cta">Read the docs<span>→</span></div>
            </a>
            <ContactButton className="ps-start-c">
              <span className="pt-label">Enterprise</span>
              <span className="t">Talk to us</span>
              <span className="s">Volume, regions, inference access.</span>
              <span className="cta">Get in touch<span>→</span></span>
            </ContactButton>
          </div>
        </section>
        <SiteFooter base="" />
        </div>
        <RevealFooter base={false} />
      </SitePane>
      <ContactDialog />
    </div>
  );
}
