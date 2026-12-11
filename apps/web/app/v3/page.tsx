// /v3 — the home page's split layout 1:1 (the WebGL journey, its scene lines and scale readout on the left, driven
// by the right pane's scroll), with the right pane: the three core products first, then everything else. Content and prices come
// from the same places as /v2: lib/roadmap.ts, app/v2/content.tsx, app/pricing/rates.ts and the docs.

import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import Faq, { FAQ_ITEMS } from '../_landing_classic/faq';
import Economics from '../_landing_classic/economics';
import CopyPrompt from '../_landing_classic/copy-prompt';
import V3Shell from './shell';
import { H2_STYLE, SECTION, strong, Topic } from './parts';
import Art from './art';
import { highlight, type SnippetLang } from '../_landing_classic/highlight';
import { MODELS } from '../v2/content';
import { ROADMAP_STAGES } from '@/lib/roadmap';
import { MATURITY } from '../v2/maturity';
import { BROWSER_HOUR } from '../pricing/rates';
import { formatStars, kortixStars } from '@/lib/github-stars';
import { SITE_ORIGIN } from '@/lib/site';

const DESCRIPTION =
  'Platinum is the AI agent cloud: sandboxes running in under a second, volumes that outlive them, and an AI Gateway for open and frontier models. One API, billed by the second, or self-hosted on machines you own.';

// A variant of the home page until it replaces it: not indexed, canonical to /.
export const metadata: Metadata = {
  title: 'The AI agent cloud',
  description: DESCRIPTION,
  alternates: { canonical: '/' },
  robots: { index: false, follow: true },
  openGraph: { title: { absolute: 'Platinum: the AI agent cloud' }, description: DESCRIPTION, url: '/' },
};


// The three core products, in the README's overview. Prices: apps/api/src/config.ts pricing.* and
// apps/api/src/inferenceModels.ts.
const CORE: { id: string; name: string; art: ReactNode; line: string; price: string }[] = [
  { id: 'compute', name: 'Sandboxes', art: <Art kind="sandboxes" />, line: 'A full computer per agent. Running in under a second, stopped and resumed at any time.', price: '$0.0324 / vCPU-hour' },
  { id: 'storage', name: 'Volumes', art: <Art kind="volumes" />, line: 'Files that outlive every sandbox. Mount one volume everywhere; every version is kept.', price: '$0.0599 / GiB-month' },
  { id: 'inference', name: 'AI Gateway', art: <Art kind="gateway" />, line: 'Open and frontier models behind one OpenAI-compatible endpoint, with zero data retention.', price: 'from $0.15 / 1M tokens' },
];

// What each core product does, four facts each, from docs/volumes.md and docs/inference.md.
const SANDBOX_CAPS: [string, string][] = [
  ['Isolate', 'Every sandbox is a micro-VM: its own kernel, disk and network.'],
  ['Pause', 'Stop mid-process and resume later, memory kept where it can be.'],
  ['Fork', 'Snapshot one state and fork it into identical copies.'],
  ['Scale', 'Thousands of concurrent sandboxes, placed where capacity is.'],
];
const VOLUME_CAPS: [string, string][] = [
  ['Outlive', 'Delete the sandbox, keep the work. The next sandbox mounts the files where the last one left them.'],
  ['Share', 'Mount one volume into many sandboxes at once, read-write or read-only.'],
  ['Version', 'Every volume keeps versions. Tag one, restore it, or fork a new volume from it.'],
  ['Reach', 'Read and write files from the API or any S3 client, with no sandbox running.'],
];
const GATEWAY_CAPS: [string, string][] = [
  ['Connect', 'Any OpenAI client works. Set the base URL and a Platinum key.'],
  ['Fail over', 'Where a model has more than one provider, a failing request moves to the next.'],
  ['Retain nothing', 'No prompt or output is stored or trained on.'],
  ['Bill once', 'Each response reports its cost, drawn from your sandbox credits.'],
];

// What runs on Platinum: the home page's six cases (app/_landing_classic/use-cases.tsx), as text.
const USE_CASES: [string, string][] = [
  ['Coding agents', 'Build your agent cloud around any harness: Codex, Claude Code, OpenCode, Pi.'],
  ['Code interpreter', 'Run untrusted, AI-generated code. Stream the output. Delete the sandbox.'],
  ['AI evaluations', 'Fork one snapshot into hundreds of identical parallel runs.'],
  ['Data analysis', 'Point an agent at your data. Explore, compute and chart in isolation.'],
  ['Deep research', 'Long-running research over big inputs. Pause it, resume it, keep digging.'],
  ['Vibe coding', 'The runtime for AI-generated apps. Expose a port, share the URL.'],
];

// Everything else, straight from lib/roadmap.ts: the rest of what ships, then early access. Workers run on a second
// runtime (V8 isolates, docs/runtimes.md), so their row stands apart.
const SHIPPED = ROADMAP_STAGES.filter((st) => st.stage !== 'Planned').flatMap((st) => st.items.map((i) => ({ ...i, stage: st.stage })));
const OTHERS = SHIPPED.filter((i) => !['Sandboxes', 'Volumes', 'AI Gateway'].includes(i.title)).map((i) => ({
  title: i.title,
  body: i.body.replace(/`/g, ''),
  tag: (MATURITY[i.title] ?? (i.stage === 'Available' ? 'Available' : 'Early access')) as string,
  link: i.link ?? (i.title === 'Self-hosting and regions' ? { href: '/docs/self-hosting', label: 'Guide' } : undefined),
})).sort((a, b) => Number(a.title === 'Workers') - Number(b.title === 'Workers'));

// Code shown per topic, from the docs: docs/snapshots.md, the docs/volumes.md quickstart, docs/inference.md and
// docs/self-hosting/installation.md.
const CODE: Record<string, { lang: SnippetLang; code: string }> = {
  compute: {
    lang: 'typescript',
    code: `const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });
await sbx.exec("uname -a");

const snap = await sbx.snapshot();  // freeze this state
const f = await sbx.fork();         // an identical copy`,
  },
  storage: {
    lang: 'typescript',
    code: `const vol = await client.volumes.create("data");

const sbx = await client.sandboxes.create({ volumes: { "/data": vol } }, { waitForRunning: true });
await sbx.exec("echo hello > /data/hello.txt");
await sbx.delete();

console.log(await vol.files.readText("/hello.txt")); // hello`,
  },
  inference: {
    lang: 'python',
    code: `client = OpenAI(
    base_url=f"{os.environ['PT_API_URL']}/v1/inference",
    api_key=os.environ["PT_TOKEN"],
)
completion = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{"role": "user", "content": "What is 2 + 2?"}],
)
print(completion.usage)  # includes \`cost\` in USD`,
  },
  selfhost: {
    lang: 'bash',
    code: `# the control plane, on one server
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \\
  | bash -s -- --domain api.example.com --email you@example.com

# then each sandbox host runs the install command the control plane prints`,
  },
};

// The home page's FAQ, with the self-hosting answer this page's content makes true.
const FAQ = FAQ_ITEMS.map((f) =>
  f.q === 'Can I run Platinum on-prem?'
    ? {
        q: 'Can I run Platinum on my own machines?',
        a: 'Yes. Start the control plane on one server with one command, then add any Linux machine with KVM as capacity, in one region or many. There is no per-sandbox fee: you pay for your hardware. We also set it up and support it for teams that want help.',
        links: [{ href: '/docs/self-hosting', label: 'Self-hosting guide →' }, { href: '/contact', label: 'Talk to us →' }],
      }
    : f,
);

function Stats({ items }: { items: [string, string][] }) {
  return (
    <div className="v3-stats pt-frame-b">
      {items.map(([v, k]) => (
        <div key={k} className="v3-stat">
          <div className="v pt-metal tabular-nums">{v}</div>
          <div className="k">{k}</div>
        </div>
      ))}
    </div>
  );
}

/** One framed artifact: optional numbers on top, code under them, and the price with the docs link at the foot. */
function Card({ stats, html, children, price, docs }: { stats?: [string, string][]; html?: string; children?: ReactNode; price?: ReactNode; docs?: string }) {
  return (
    <div className="pt-frame v3-card">
      {stats && <Stats items={stats} />}
      {children}
      {html && <pre className="pt-code"><code dangerouslySetInnerHTML={{ __html: html }} /></pre>}
      {(price || docs) && (
        <div className="v3-foot pt-frame-t">
          <span>{price}</span>
          {docs && <a href={docs}>Docs →</a>}
        </div>
      )}
    </div>
  );
}

/** Four capabilities in a hairline row, in the feature grid's type. */
function Caps({ items, cols = 4 }: { items: [string, string][]; cols?: 3 | 4 }) {
  return (
    <div className={`v3-caps is-${cols}`}>
      {items.map(([w, d]) => (
        <div key={w} className="v3-cap">
          <div className="pt-fcard-word">{w}</div>
          <div className="d">{d}</div>
        </div>
      ))}
    </div>
  );
}

/** The section label for a core product: its number and a "Core" mark. */
const coreLabel = (n: number, name: string) => `0${n} · ${name} · Core product`;

export default async function V3() {
  const stars = await kortixStars();
  const code = Object.fromEntries(
    await Promise.all(Object.entries(CODE).map(async ([k, c]) => [k, await highlight(c.code, c.lang)])),
  ) as Record<string, string>;

  return (
    <V3Shell current="readme">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify({
            '@context': 'https://schema.org',
            '@graph': [
              {
                '@type': 'Organization', '@id': `${SITE_ORIGIN}/#org`, name: 'Platinum', alternateName: 'platinum.dev', url: SITE_ORIGIN,
                description: DESCRIPTION,
                parentOrganization: { '@type': 'Organization', name: 'Kortix', url: 'https://kortix.com' },
                sameAs: ['https://x.com/platinumdotdev', 'https://pypi.org/project/platinum-sdk/', 'https://www.npmjs.com/package/@platinum-dev/sdk'],
              },
              {
                '@type': 'SoftwareApplication', '@id': `${SITE_ORIGIN}/#app`, name: 'Platinum', url: SITE_ORIGIN,
                applicationCategory: 'DeveloperApplication', operatingSystem: 'Cloud', description: DESCRIPTION,
                offers: { '@type': 'Offer', price: '0.0324', priceCurrency: 'USD', description: '$0.0324 per vCPU-hour + $0.0108 per GiB RAM-hour, billed per second.' },
                provider: { '@id': `${SITE_ORIGIN}/#org` },
              },
              {
                '@type': 'FAQPage', '@id': `${SITE_ORIGIN}/#faq`,
                mainEntity: FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
              },
            ],
          }),
        }}
      />
        {/* ── README: what Platinum is, and its three core products ── */}
        <section id="readme" className="px-6 sm:px-10 lg:px-14 py-16" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">README</span></div>
          <h1 className="pt-hero-h1"><span style={{ color: 'var(--pt-100)' }}>The AI agent cloud.</span></h1>
          <p className="text-[15px] leading-relaxed mb-9" style={{ color: 'var(--pt-300)', maxWidth: 660, marginTop: -24 }}>
            Three products every agent needs: a {strong('computer')} to run in, {strong('files')} that outlive it, and{' '}
            {strong('models')} to think with. One API, one bill, billed by the second.
          </p>
          <CopyPrompt hotkey />

          <div className="v3-core">
            {CORE.map((c, i) => (
              <a key={c.id} href={`#${c.id}`} className="pt-fcard v3-core-cell">
                <div className="pt-fcard-idx">0{i + 1} · Core</div>
                <div className="pt-fcard-art v3-core-art">{c.art}</div>
                <div className="pt-fcard-word">{c.name}</div>
                <div className="v3-core-line">{c.line}</div>
                <div className="v3-core-price tabular-nums">{c.price}</div>
              </a>
            ))}
          </div>
          <a href="#platform" className="v3-also">
            <span className="pt-label">Also</span>
            <span>{OTHERS.map((o) => o.title).join(' · ')}</span>
            <span aria-hidden>→</span>
          </a>
        </section>

        {/* ── 01 SANDBOXES ── */}
        <Topic
          id="compute"
          label={coreLabel(1, 'Sandboxes')}
          title={<>A full computer <span className="pt-metal">per agent.</span></>}
          line="Every sandbox is a micro-VM with its own kernel, disk and network. Start it from any Docker image, stop it and resume mid-task, snapshot one state and fork it as often as you need."
        >
          <Caps items={SANDBOX_CAPS} />
          <div style={{ marginTop: 28 }}>
            <Card
              stats={[['< 1 s', 'create call to running code'], ['$0', 'compute while stopped'], ['Any', 'Docker image as the disk']]}
              html={code.compute}
              price={<>{strong('$0.0324')} / vCPU-hour · {strong('$0.0108')} / GiB RAM-hour · per second</>}
              docs="/docs/sandboxes"
            />
          </div>
        </Topic>

        {/* ── 02 VOLUMES ── */}
        <Topic
          id="storage"
          label={coreLabel(2, 'Volumes')}
          title={<>Files that <span className="pt-metal">outlive every sandbox.</span></>}
          line="A volume is a filesystem that belongs to no sandbox. Mount it into one or many, delete them all, and the files are still there for the next."
        >
          <Caps items={VOLUME_CAPS} />
          <div style={{ marginTop: 28 }}>
            <Card
              stats={[['64', 'mounts per sandbox'], ['S3', 'every volume is also a bucket'], ['0', 'sandboxes needed to read it']]}
              html={code.storage}
              price={<>{strong('$0.0599')} / GiB-month of compressed unique data</>}
              docs="/docs/volumes"
            />
          </div>
        </Topic>

        {/* ── 03 AI GATEWAY ── */}
        <Topic
          id="inference"
          label={coreLabel(3, 'AI Gateway')}
          title={<>Every model, <span className="pt-metal">one endpoint.</span></>}
          line="Your agents call open and frontier models through one OpenAI-compatible API, next to their sandboxes, on the same key and the same credits."
        >
          <Caps items={GATEWAY_CAPS} />
          <div style={{ marginTop: 28 }}>
            <Card html={code.inference} price="$ per 1M tokens · 1M context · function calling on every model" docs="/docs/inference">
              <div className="v3-table pt-frame-b" role="table" aria-label="AI Gateway models, $ per 1M tokens">
                <div className="v3-tr is-head" role="row">
                  <span role="columnheader">Model</span>
                  <span role="columnheader">Input</span>
                  <span role="columnheader">Cached</span>
                  <span role="columnheader">Output</span>
                </div>
                {MODELS.map((m) => (
                  <div key={m.id} className="v3-tr" role="row">
                    <span role="cell"><b>{m.name}</b><code>{m.id}</code></span>
                    <span role="cell" className="tabular-nums">${m.input}</span>
                    <span role="cell" className="tabular-nums">${m.cached}</span>
                    <span role="cell" className="tabular-nums">${m.output}</span>
                  </div>
                ))}
              </div>
            </Card>
          </div>
        </Topic>

        {/* ── PLATFORM: everything else ── */}
        <Topic
          id="platform"
          label="Platform"
          title={<>Everything else, <span className="pt-metal">on the same primitive.</span></>}
          line="In the age of AI, infrastructure keeps being reinvented. We build each new piece on the same sandbox, so it gets the same isolation, speed and price. More are coming."
        >
          <div className="pt-frame v3-card">
            {OTHERS.map((o) => (
              <div key={o.title} className={`v3-row${o.title === 'Workers' ? ' is-alt' : ''}`}>
                <span className="t">
                  {o.title}
                  {o.title === 'Workers' && <span className="pt-label" style={{ display: 'block', marginTop: 6 }}>A second runtime</span>}
                </span>
                <span className="d">{o.body}</span>
                <span className="r">
                  <span className={`pt-label v3-tag${o.tag === 'Available' ? ' is-live' : ''}`}>{o.tag}</span>
                  {o.link && <a href={o.link.href}>{o.link.label.replace(/ docs$/, '')} →</a>}
                </span>
              </div>
            ))}
          </div>
        </Topic>

        {/* ── USE CASES ── */}
        <Topic id="usecases" label="Use cases" title="What runs on Platinum.">
          <Caps cols={3} items={USE_CASES} />
        </Topic>

        {/* ── PRICING ── */}
        <Topic id="pricing" label="Pricing" title={<>Same sandboxes. <span className="pt-metal">Lower bill.</span></>}>
          <Economics />
          <div className="v3-more">
            <span>Volumes <b className="tabular-nums">$0.0599</b> / GiB-month</span>
            <span>AI Gateway from <b className="tabular-nums">$0.15</b> / 1M input tokens</span>
            <span>Browsers <b className="tabular-nums">${BROWSER_HOUR.toFixed(4)}</b> / hour</span>
            <a href="/v3/pricing">Every price →</a>
          </div>
        </Topic>

        {/* ── SELF-HOST ── */}
        <Topic
          id="selfhost"
          label="Self-host"
          title={<>Your machines. <span className="pt-metal">Your cloud.</span></>}
          line="Run the whole platform on hardware you own. Start the control plane with one command, then add Linux machines with KVM as capacity."
        >
          <Card stats={[['1', 'command for the control plane'], ['~51', '2 vCPU sandboxes per 256 GB host'], ['$0', 'per-sandbox fee']]} html={code.selfhost} price="No per-sandbox fee: you pay for your hardware" docs="/docs/self-hosting" />
        </Topic>

        {/* ── FAQ ── */}
        <Topic id="faq" label="FAQ" title="Common questions.">
          <Faq items={FAQ} />
        </Topic>

        {/* ── ABOUT ── */}
        <section id="about" className={SECTION} style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">About</span></div>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/team.webp" width={1600} height={900} loading="lazy" decoding="async" alt="The Kortix team" className="v3-team" />
          <div className="mt-10">
            <h2 className="text-[26px] sm:text-[32px] leading-[1.1] mb-5" style={H2_STYLE}>Built by the Kortix team.</h2>
            <p className="text-[15px] leading-relaxed" style={{ color: 'var(--pt-300)', maxWidth: 560 }}>
              <a href="https://kortix.com" target="_blank" rel="noopener noreferrer" className="v3-inline">Kortix</a> is the open-source
              Company OS, with {strong(`${formatStars(stars)} stars`)} on GitHub. Its agents ran {strong('3+ million sandboxes')} on
              other clouds, so we built our own. Platinum {strong('runs Kortix in production today')}.
            </p>
            <div className="mt-7 flex flex-wrap gap-2">
              <a href="https://kortix.com" target="_blank" rel="noopener noreferrer" className="px-3.5 py-2 text-[12px]" style={{ border: '1px solid var(--pt-800)', color: 'var(--pt-200)' }}>kortix.com</a>
              <a href="https://github.com/kortix-ai/suna" target="_blank" rel="noopener noreferrer" className="px-3.5 py-2 text-[12px]" style={{ border: '1px solid var(--pt-800)', color: 'var(--pt-200)' }}>
                Kortix on GitHub · {formatStars(stars)} stars
              </a>
            </div>
          </div>
        </section>

        {/* ── GET STARTED ── */}
        <section id="start" className="px-6 sm:px-10 lg:px-14 py-20 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band"><span className="pt-label">Get started</span></div>
          <h2 className="text-[26px] sm:text-[33px] leading-[1.08] mb-10" style={H2_STYLE}>Start building.</h2>
          <div className="grid sm:grid-cols-3" style={{ borderTop: '1px solid var(--pt-800)', borderLeft: '1px solid var(--pt-800)' }}>
            {[
              { k: 'Cloud', t: 'Open the dashboard', href: '/dashboard#signup', cta: 'Get started' },
              { k: 'Self-host', t: 'Run it on your machines', href: '/docs/self-hosting', cta: 'Self-hosting guide' },
              { k: 'Enterprise', t: 'Talk to us', href: '/contact', cta: 'Get in touch' },
            ].map((c) => (
              <a key={c.k} href={c.href} className="group block p-6 pt-frame-r pt-frame-b" style={{ background: 'var(--pt-950)' }}>
                <div className="pt-label mb-4" style={{ fontSize: 9.5 }}>{c.k}</div>
                <div className="text-[15px] mb-6" style={{ color: 'var(--pt-100)' }}>{c.t}</div>
                <div className="text-[12px] flex items-center gap-1.5" style={{ color: 'var(--pt-300)' }}>{c.cta}<span aria-hidden>→</span></div>
              </a>
            ))}
          </div>
        </section>
    </V3Shell>
  );
}
