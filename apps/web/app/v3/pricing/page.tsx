// /v3/pricing: every price Platinum charges, as a standalone page in the landing's style (no journey pane). The calculator is
// the landing's (economics.tsx); the lists, the models and the FAQ come from app/pricing/rates.ts, the same source as
// /pricing, pinned to docs/billing.md and the API's config by test/pricing-page.test.ts.

import type { Metadata } from 'next';
import Economics from '../../_landing_classic/economics';
import Faq from '../../_landing_classic/faq';
import CopyPrompt from '../../_landing_classic/copy-prompt';
import { V3Standalone } from '../shell';
import { H2_STYLE, SECTION, strong, Topic } from '../parts';
import { FAQ, GROUPS, m, MODELS, TOKEN_PRICES, type PriceRow } from '../../pricing/rates';

const DESCRIPTION =
  'Platinum pricing: sandboxes at $0.0324 per vCPU-hour and $0.0108 per GiB-hour of RAM, billed by the second from prepaid credits. Volumes $0.0599 per GiB-month. AI Gateway from $0.15 per 1M input tokens. Self-hosted, no per-sandbox fee.';

// A variant of /pricing until it replaces it: not indexed, canonical to /pricing.
export const metadata: Metadata = {
  title: 'Pricing',
  description: DESCRIPTION,
  alternates: { canonical: '/pricing' },
  robots: { index: false, follow: true },
  openGraph: { title: { absolute: 'Platinum pricing' }, description: DESCRIPTION, url: '/pricing' },
};

/** One product's prices: name and line on the left, the rows in one frame on the right. */
function Group({ title, line, rows }: { title: string; line: string; rows: PriceRow[] }) {
  return (
    <div className="v3-pgroup">
      <div className="v3-pgroup-h">
        <h3>{title}</h3>
        <p>{line}</p>
      </div>
      <div className="pt-frame">
        {rows.map((r) => (
          <div key={r.name} className="v3-prow">
            <span className="n">{r.name}{r.note && <span className="d">{r.note}</span>}</span>
            <span className="p tabular-nums">{r.price}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function Gateway() {
  return (
    <div className="v3-pgroup">
      <div className="v3-pgroup-h">
        <h3>AI Gateway</h3>
        <p>Per token, one fixed price per model at every hour. Reasoning tokens bill as output. Zero data retention.</p>
      </div>
      <div className="pt-frame v3-table" role="table" aria-label="AI Gateway models, $ per 1M tokens">
        <div className="v3-tr is-head" role="row">
          <span role="columnheader">Per 1M tokens</span>
          {TOKEN_PRICES.map(([, label]) => <span key={label} role="columnheader">{label}</span>)}
        </div>
        {MODELS.map((x) => (
          <div key={x.id} className="v3-tr" role="row">
            <span role="cell"><b>{x.name}</b><code>{x.id}</code></span>
            {TOKEN_PRICES.map(([k]) => <span key={k} role="cell" className="tabular-nums">{m(x[k])}</span>)}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function V3Pricing() {
  return (
    <V3Standalone current="pricing">
      <section id="readme" className="px-6 sm:px-10 lg:px-14 py-16" style={{ scrollMarginTop: 60 }}>
        <div className="pt-band"><span className="pt-label">Pricing</span></div>
        <h1 className="pt-hero-h1"><span style={{ color: 'var(--pt-100)' }}>Pay for what runs.</span></h1>
        <p className="text-[15px] leading-relaxed mb-9" style={{ color: 'var(--pt-300)', maxWidth: 660, marginTop: -24 }}>
          Prepaid credits, {strong('metered per second')}. No plans, no seat fees, no minimums. Sandboxes cost{' '}
          {strong('a third less')} than other sandbox clouds, and self-hosted there is {strong('no per-sandbox fee')}.
        </p>
        <div className="v3-pstats pt-frame">
          {[
            ['$0.0324', 'per vCPU-hour'],
            ['$0.0108', 'per GiB of RAM-hour'],
            ['$0.0599', 'per GiB-month of volume data'],
            ['$0.15', 'per 1M AI Gateway input tokens, from'],
          ].map(([v, k]) => (
            <div key={k} className="v3-stat">
              <div className="v pt-metal tabular-nums">{v}</div>
              <div className="k">{k}</div>
            </div>
          ))}
        </div>
        <div style={{ marginTop: 28 }}><CopyPrompt hotkey /></div>
      </section>

      <Topic id="compare" label="Compare" title={<>Same sandboxes. <span className="pt-metal">Lower bill.</span></>}>
        <Economics />
      </Topic>

      <Topic
        id="all"
        label="Every price"
        title={<>Everything we bill, <span className="pt-metal">in one list.</span></>}
        line="Grouped by product. A stopped sandbox bills only its disk; traffic between sandboxes and through preview URLs is free."
      >
        {GROUPS.map((g, i) => [i === 2 && <Gateway key="gw" />, <Group key={g.title} {...g} />])}
        <Group
          title="Self-hosted"
          line="The whole platform on hardware you own."
          rows={[
            { name: 'Per-sandbox fee', price: '$0', note: 'you pay for your own machines' },
            { name: 'Control plane', price: 'One command', note: 'then add Linux machines with KVM as capacity' },
          ]}
        />
        <a href="/docs/billing" className="v3-link">Limits by tier, spend limits and every meter: billing docs →</a>
      </Topic>

      <Topic id="faq" label="FAQ" title="Pricing questions.">
        <Faq items={FAQ} />
      </Topic>

      <section id="start" className={SECTION.replace('py-16', 'py-20')} style={{ scrollMarginTop: 60 }}>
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
    </V3Standalone>
  );
}
