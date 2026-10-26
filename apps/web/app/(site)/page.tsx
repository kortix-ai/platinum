// / — the homepage concept, v5: a regular full-page website, top
// to bottom, in the /brand system (Geist headlines and body, IBM Plex Mono
// labels and code, Doto readouts, the drawn wordmark, one light per product).
// The AI agent cloud, told as three products: Sandboxes, Volumes,
// Inference. One visual per section. The split-pane variant with the scale
// journey lives at /split. Hero A is the hero. B (the compute
// unit over the grain) is kept, unlinked: open it with ?hero=b
// (see _parts/heroes.tsx).

import type { Metadata } from 'next';
import { SITE_ORIGIN } from '@/lib/site';
import '../_landing/landing.css';
import { highlight } from '../_landing/highlight';
import { SNIPPETS, type Tab } from '../_landing/snippets';
import FullHeader from './_parts/full-header';
import ProductCards from './_parts/product-cards';
import FleetPricing from './_parts/fleet-pricing';
import ProductVisual from './_parts/product-visual';
import RevealFooter from '../brand/_kit/reveal-footer';
import SiteFooter from './_parts/site-footer';
import Hero, { HERO_IDS, type HeroId } from './_parts/heroes';
import { ContactButton, ContactDialog } from './_parts/contact';
import { MODELS, product } from './_parts/products';
import './site.css';
import './full.css';
import MobileBar from './_parts/mobile-bar';

export const metadata: Metadata = {
  title: { absolute: 'Platinum: the AI agent cloud' },
  description: 'Sandboxes, volumes and inference for AI agents. A computer per agent, started when you ask; one filesystem shared by every agent, and models with zero data retention. Billed by the second.',
  alternates: { canonical: '/' },
};

const SBX = product('sandboxes'), VOL = product('volumes'), INF = product('inference');

const SANDBOX = [
  { k: 'On demand', v: 'Started when you ask, billed by the second.', c: 'pt sandbox create -t pt-base' },
  { k: 'Stop, resume, fork', v: 'Resume where it stopped. Fork any state.', c: 'pt sandbox fork <id>' },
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

// one theme: how fast a sandbox moves through its life. Measured on
// production from a client in eu-west, 2026-10-22, n=20 each, p50, network
// included (scratchpad perf run; pt-base, 1 vCPU / 1 GB, cold boots). The old
// 400 ms / 104 ms / 4 ms figures were host-side numbers from the warm-pool era.
const READOUTS = [
  { v: '2.1 s', k: 'Create', s: 'API call to first command, from a client' },
  { v: '1.5 s', k: 'Resume', s: 'A paused sandbox, memory intact' },
  { v: '0.2 s', k: 'Run a command', s: 'Round trip from a client, network included' },
  { v: '2.1 s', k: 'Fork', s: 'To a running copy of the sandbox' },
]

const LOG = [
  { slug: 'volumes', tag: 'Volumes', title: 'How volumes work: one filesystem for billions of agents' },
  { slug: 'pricing', tag: 'Pricing', title: 'How we price a sandbox, to the second' },
  { slug: 'cold-start', tag: 'Sandboxes', title: 'How a sandbox starts' },
];

const HARNESSES = ['Codex', 'Claude Code', 'OpenCode', 'Pi', 'your own'];

function Band({ name, ix, light, meta }: { name: string; ix?: string; light?: string; meta?: React.ReactNode }) {
  return (
    <div className="pt-band ps-band" style={light ? { ['--light' as string]: light } : undefined}>
      <span className="pt-label">{light && <span className="ps-sq" aria-hidden />}{name}{ix && <span className="ps-ix">{ix}</span>}</span>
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
          <div style={{ minWidth: 0 }}><div className="k">{r.k}</div><div className="v">{r.v}</div></div>
          {r.c && <code className="c"><b>$</b> {r.c}</code>}
        </div>
      ))}
    </div>
  );
}

/** The one call to action that closes each product section: a primary button and a quiet docs link. */
function SectionCta({ label, docs }: { label: string; docs: string }) {
  return (
    <div className="fl-sec-cta">
      <a href="/dashboard#signup" className="ps-btn ps-btn-md">{label} <span aria-hidden>›</span></a>
      <a href={docs} className="fl-doclink">Read the docs <span aria-hidden>→</span></a>
    </div>
  );
}

/** Why Platinum, in four true lines (pricing claim: _parts/fleet-pricing.tsx; billing: docs/billing.md). */
const PROOF = [
  { k: 'Cheaper', v: 'Than every cloud we compare, at every listed size.' },
  { k: 'Per second', v: 'vCPU and memory metered by the second. Stop, and compute stops.' },
  { k: 'A computer per agent', v: 'Its own kernel, disk and network.' },
  { k: 'One filesystem', v: 'Mount one volume into every sandbox.' },
];

/** Answers from docs/billing.md, docs/inference.md and docs/volumes.md. */
const FAQ = [
  { q: 'What is a sandbox?', a: 'A full Linux computer for one agent, with its own kernel, disk and network. Start it, stop it, snapshot it and fork it from the CLI, the SDKs or the API.' },
  { q: 'How does billing work?', a: 'Prepaid credits. Running sandboxes are metered per vCPU-second and GiB-second of memory; compute charges stop when a sandbox stops. Set spend limits per organization or member.' },
  { q: 'Do you keep my prompts?', a: 'No. Inference has zero data retention: prompts and outputs are never stored or used for training.' },
  { q: 'Which agents can I run?', a: 'Any. A sandbox is a full computer, so Codex, Claude Code, OpenCode or your own harness run as they do on your machine.' },
  { q: 'Can sandboxes share files?', a: 'Yes. Mount one volume into any number of sandboxes. It stays in sync on its own, or you commit and pull, and every version stays in history.' },
  { q: 'What models are available?', a: 'DeepSeek V4.1 Flash and GLM 5.3 Flash, through one OpenAI-compatible API, at one fixed price per model.' },
];

/** A product banner: name and one line over the product's single plate. */
function Banner({ id, title, dim, lede, art, light, children }: {
  id: string; title: string; dim: string; lede: string; art: 'sandboxes' | 'volumes' | 'inference'; light: string; children?: React.ReactNode;
}) {
  return (
    <div className="fl-banner" style={{ ['--light' as string]: light }}>
      <div className="fl-banner-art"><ProductVisual kind={art} light={light} /></div>
      <div className="fl-banner-txt">
        <h2 className="ps-h2">{title} <span className="dim">{dim}</span></h2>
        <p className="pt-lede">{lede}</p>
        {children}
      </div>
      <span className="fl-banner-ix" aria-hidden>{id}</span>
    </div>
  );
}

// Structured data: who Platinum is, what it sells, and the FAQ.
const JSON_LD = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization', '@id': `${SITE_ORIGIN}/#org`, name: 'Platinum', url: SITE_ORIGIN,
      parentOrganization: { '@type': 'Organization', name: 'Kortix', url: 'https://kortix.com' },
      sameAs: ['https://github.com/kortix-ai/platinum'],
    },
    {
      '@type': 'SoftwareApplication', '@id': `${SITE_ORIGIN}/#app`, name: 'Platinum',
      applicationCategory: 'DeveloperApplication', operatingSystem: 'Cloud',
      description: 'The AI agent cloud: sandboxes started on demand, volumes shared by every sandbox, and inference with zero data retention. Billed by the second.',
      offers: {
        '@type': 'Offer', price: '0.0324', priceCurrency: 'USD',
        description: '$0.0324 per vCPU-hour + $0.0108 per GB RAM-hour, billed per second.',
      },
      provider: { '@id': `${SITE_ORIGIN}/#org` },
    },
    {
      '@type': 'FAQPage', '@id': `${SITE_ORIGIN}/#faq`,
      mainEntity: FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    },
  ],
};

export default async function HomeConcept({ searchParams }: { searchParams: Promise<{ hero?: string }> }) {
  const q = (await searchParams).hero;
  const hero: HeroId = HERO_IDS.includes(q as HeroId) ? (q as HeroId) : 'a';
  const codeHtml = Object.fromEntries(
    await Promise.all((Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)])),
  ) as Record<Tab, string>;

  return (
    <div className="landing-root pt-site fl">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(JSON_LD) }}
      />
      <div className="reveal-page">
      <FullHeader />

      {/* ── HERO ──────────────────────────────────────────────────────── */}
      <Hero v={hero} codeHtml={codeHtml} />

      {/* ── WHY ───────────────────────────────────────────────────────── */}
      <section className="fl-proof" aria-label="Why Platinum">
        <div className="fl-wrap">
          <ul className="fl-proof-row">
            {PROOF.map((p) => <li key={p.k}><span className="k">{p.k}</span><span className="v">{p.v}</span></li>)}
          </ul>
        </div>
      </section>

      {/* ── PRODUCTS ──────────────────────────────────────────────────── */}
      <section id="products" className="fl-sec">
        <div className="fl-wrap">
          <Band name="Products" />
          <h2 className="ps-h2">One cloud, <span className="dim">three products.</span></h2>
          <p className="pt-lede">One account, one bill. Use one, or all three.</p>
          <ProductCards />
        </div>
      </section>

      {/* ── SANDBOXES ─────────────────────────────────────────────────── */}
      <section id="sandboxes" className="fl-sec" style={{ ['--light' as string]: SBX.light }}>
        <div className="fl-wrap">
          <Band name="Sandboxes" ix={SBX.ix} light={SBX.light} />
          <Banner id={SBX.ix} title="Sandboxes." dim="A computer per agent." art="sandboxes" light={SBX.light}
            lede="Its own kernel, disk and network, isolated like a virtual machine." />
          <Rows rows={SANDBOX} ix="1" light={SBX.light} />
          <p className="fl-tech">Under the hood: each sandbox is a Cloud Hypervisor microVM.</p>
          <div id="swarms" className="fl-swarm">
            <div className="fl-swarm-t">
              <div className="pt-label" style={{ color: SBX.light }}>Agent swarms</div>
              <h3>One snapshot. Billions of agents.</h3>
              <p>Fork one sandbox as often as you need. Every copy starts identical.</p>
              <div className="pt-chips">{HARNESSES.map((h) => <span key={h} className="pt-chip">{h}</span>)}</div>
            </div>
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
          </div>
          <SectionCta label="Start a sandbox" docs="/docs/sandboxes" />
        </div>
      </section>

      {/* ── VOLUMES ───────────────────────────────────────────────────── */}
      <section id="volumes" className="fl-sec" style={{ ['--light' as string]: VOL.light }}>
        <div className="fl-wrap">
          <Band name="Volumes" ix={VOL.ix} light={VOL.light} />
          <Banner id={VOL.ix} title="Volumes." dim="One filesystem for every agent." art="volumes" light={VOL.light}
            lede="Mount one volume into every sandbox. Every agent sees the same files." />
          <Rows rows={VOLUME} ix="2" light={VOL.light} />
          <SectionCta label="Create a volume" docs="/docs/volumes" />
        </div>
      </section>

      {/* ── INFERENCE ─────────────────────────────────────────────────── */}
      <section id="inference" className="fl-sec" style={{ ['--light' as string]: INF.light }}>
        <div className="fl-wrap">
          <Band name="Inference" ix={INF.ix} light={INF.light} />
          <Banner id={INF.ix} title="Inference." dim="Models from China, zero retention." art="inference" light={INF.light}
            lede="DeepSeek and GLM through one OpenAI-compatible API, next to your sandboxes." />
          <div className="ps-models">
            {MODELS.map((m) => (
              <article key={m.id} id={m.anchor} className="ps-model" style={{ scrollMarginTop: 120 }}>
                <header>
                  <span className="mono-sq" aria-hidden>{m.mono}</span>
                  <span style={{ minWidth: 0 }}><span className="nm">{m.name}</span><span className="mk">{m.maker} · China</span></span>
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
          <div className="ps-split ps-split-code fl-inf-code">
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
            </div>
          </div>
          <SectionCta label="Get an API key" docs="/docs/inference" />
        </div>
      </section>

      {/* ── PERFORMANCE ───────────────────────────────────────────────── */}
      <section id="performance" className="fl-sec">
        <div className="fl-wrap">
          <Band name="Performance" meta="Measured on production · Oct 2026" />
          <h2 className="ps-h2">Every step, measured. <span className="dim">From a client, network included.</span></h2>
          <div className="fl-readouts">
            {READOUTS.map((r) => (
              <div key={r.k}>
                <div className="doto">{r.v}</div>
                <div className="k">{r.k}</div>
                <div className="s">{r.s}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── PRICING ───────────────────────────────────────────────────── */}
      <section id="pricing" className="fl-sec">
        <div className="fl-wrap">
          <Band name="Pricing" meta="Billed by the second" />
          <h2 className="ps-h2">Competitive pricing. <span className="dim">Cheaper than every cloud we compare.</span></h2>
          <p className="pt-lede">Pick a size and a fleet. Every provider at its published rates.</p>
          <FleetPricing />
          <div className="fl-sec-cta">
            <a href="/dashboard#signup" className="ps-btn ps-btn-md">Start building <span aria-hidden>›</span></a>
            <span className="fl-cta-note">Billed by the second.</span>
          </div>
        </div>
      </section>

      {/* ── LOG ───────────────────────────────────────────────────────── */}
      <section id="log" className="fl-sec">
        <div className="fl-wrap">
          <div className="pt-band"><span className="pt-label">Log</span><a href="/blog" className="pt-band-meta" style={{ color: 'var(--pt-400)' }}>All entries →</a></div>
          <h2 className="ps-h2">How Platinum works.</h2>
          <div className="fl-log">
            {LOG.map((p) => (
              <a key={p.slug} href={`/blog/${p.slug}`} className="fl-post">
                <span className="tag">{p.tag}</span>
                <span className="t">{p.title}</span>
                <span className="go">Read <span aria-hidden>→</span></span>
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* ── FAQ ───────────────────────────────────────────────────────── */}
      <section id="faq" className="fl-sec">
        <div className="fl-wrap">
          <Band name="FAQ" />
          <h2 className="ps-h2">Questions.</h2>
          <div className="fl-faq">
            {FAQ.map((f) => (
              <details key={f.q}>
                <summary>{f.q}<span aria-hidden>+</span></summary>
                <p>{f.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* ── CTA + FOOTER ──────────────────────────────────────────────── */}
      <section id="start" className="fl-sec fl-cta">
        <div className="fl-wrap">
          <h2 className="ps-h2 fl-cta-h">Give every agent a computer.</h2>
          <div className="fl-actions">
            <a href="/dashboard#signup" className="ps-btn ps-btn-lg">Start building <span aria-hidden>›</span></a>
            <ContactButton className="ps-btn ps-btn-q ps-btn-lg">Talk to us</ContactButton>
          </div>
          <p className="fl-cta-note">Billed by the second. Stop a sandbox and compute billing stops.</p>
        </div>
      </section>
      <SiteFooter base="" />
      </div>
      <RevealFooter base={false} />
      <MobileBar />
      <ContactDialog />
    </div>
  );
}
