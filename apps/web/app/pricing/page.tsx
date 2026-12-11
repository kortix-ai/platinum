// /pricing: the landing's pricing section (heading and calculator, economics.tsx) on the site's cell grid, then every
// price Platinum charges, grouped by product. Rates come from ./rates.ts (pinned to docs/billing.md,
// apps/api/src/inferenceModels.ts and apps/api/src/runners/labels.ts by test/pricing-page.test.ts). The FAQ is mirrored
// into FAQPage JSON-LD and the meters into an Offer catalogue, so search and answer engines read the numbers a visitor
// does.

import '../_landing/landing.css';
import '../_landing/grid.css';
import '@/components/ui/ui.css';
import './pricing.css';
import type { Metadata } from 'next';
import { SITE_ORIGIN } from '@/lib/site';
import { SiteShell } from '../_site/site-chrome';
import Row from '../_landing/row';
import CtaRow from '../_landing/cta-row';
import Economics from '../_landing/economics';
import { FAQ, GROUPS, m, MODELS, TOKEN_PRICES } from './rates';

const DESCRIPTION =
  'Platinum pricing: sandboxes at $0.0324 per vCPU-hour and $0.0108 per GiB-hour of RAM, billed by the second from prepaid credits. Volumes $0.0599 per GiB-month. AI Gateway from $0.15 per 1M input tokens. Egress $0.04 per GiB. Self-hosted, no per-sandbox fee.';

export const metadata: Metadata = {
  title: 'Pricing',
  description: DESCRIPTION,
  alternates: { canonical: '/pricing' },
  openGraph: { title: { absolute: 'Platinum pricing' }, description: DESCRIPTION, url: '/pricing' },
};

/** AI Gateway models: every token price per model, per 1M tokens. */
function Gateway() {
  return (
    <section className="pr-group" aria-labelledby="pr-gateway">
      <div className="pr-group-h">
        <h3 id="pr-gateway">AI Gateway</h3>
        <p>Per token, one fixed price per model at every hour. Reasoning tokens bill as output. Zero data retention.</p>
      </div>
      <table className="pr-models">
        <thead>
          <tr><th>Per 1M tokens</th>{TOKEN_PRICES.map(([, label]) => <th key={label}>{label}</th>)}<th>Context</th></tr>
        </thead>
        <tbody>
          {MODELS.map((x) => (
            <tr key={x.id}>
              <th scope="row">{x.name}<span>{x.id}</span></th>
              {TOKEN_PRICES.map(([k]) => <td key={k}>{m(x[k])}</td>)}
              <td>{x.context}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** One product's prices: its name and line on the left, the rows on the right. */
function Group({ id, title, line, children }: { id: string; title: string; line: string; children: React.ReactNode }) {
  return (
    <section className="pr-group" aria-labelledby={`pr-${id}`}>
      <div className="pr-group-h">
        <h3 id={`pr-${id}`}>{title}</h3>
        <p>{line}</p>
      </div>
      {children}
    </section>
  );
}

const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export default function PricingPage() {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebPage', '@id': `${SITE_ORIGIN}/pricing#page`, url: `${SITE_ORIGIN}/pricing`, name: 'Platinum pricing', description: DESCRIPTION },
      {
        '@type': 'Product',
        '@id': `${SITE_ORIGIN}/pricing#platinum`,
        name: 'Platinum',
        description: 'The AI agent cloud: sandboxes, volumes and an AI Gateway.',
        brand: { '@type': 'Brand', name: 'Platinum' },
        offers: GROUPS.flatMap((g) => g.rows.filter((r) => /^\$[0-9.]+ \//.test(r.price)).map((r) => {
          const price = r.price.match(/^\$([0-9.]+)/)![1];
          return {
            '@type': 'Offer', name: `${g.title}: ${r.name}`, priceCurrency: 'USD', price,
            priceSpecification: { '@type': 'UnitPriceSpecification', price, priceCurrency: 'USD', unitText: r.price.replace(/^\$[0-9.]+ \/ /, '') },
          };
        })).concat(MODELS.flatMap((x) => TOKEN_PRICES.map(([k, label]) => ({
          '@type': 'Offer', name: `AI Gateway: ${x.name}, ${label.toLowerCase()}`, priceCurrency: 'USD', price: String(x[k]),
          priceSpecification: { '@type': 'UnitPriceSpecification', price: String(x[k]), priceCurrency: 'USD', unitText: '1M tokens' },
        })))),
      },
      { '@type': 'FAQPage', '@id': `${SITE_ORIGIN}/pricing#faq`, mainEntity: FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })) },
    ],
  };

  return (
    <SiteShell current="pricing" grid className="pr-page">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <Row bare id="pricing">
        <div className="pl-cell">
          <div className="pl-head pr-head">
            <div>
              <span className="pt-eyebrow">Pricing</span>
              <h1 className="pt-section-h">Same sandboxes. <strong>Lower bill.</strong></h1>
            </div>
            <p className="pl-lead">Pick a size and a workload. Every bar uses that provider&apos;s published rates.</p>
          </div>
        </div>
        <Economics />
      </Row>

      <Row id="all-prices">
        <div className="pl-head pr-list-head">
          <div>
            <span className="pt-eyebrow">Every price</span>
            <h2 className="pt-section-h">Pay for what runs. <strong>Nothing else.</strong></h2>
          </div>
          <p className="pl-lead">Prepaid credits, metered per second. No plans, no seat fees, no minimums. Self-hosted, there is no per-sandbox fee.</p>
        </div>
        <div className="pr-list">
          {GROUPS.map((g, i) => [
            i === 2 && <Gateway key="gw" />,
            <Group key={g.title} id={slug(g.title)} title={g.title} line={g.line}>
              <div className="pr-rows">
                {g.rows.map((r) => (
                  <div key={r.name} className="pr-row">
                    <span className="n">{r.name}</span>
                    <span className="p">{r.price}</span>
                    {r.note && <span className="d">{r.note}</span>}
                  </div>
                ))}
              </div>
            </Group>,
          ])}
          <Group id="self-hosted" title="Self-hosted" line="The whole platform on hardware you own.">
            <div className="pr-rows">
              <div className="pr-row"><span className="n">Per-sandbox fee</span><span className="p">$0</span><span className="d">you pay for your own machines</span></div>
              <div className="pr-row"><span className="n">Guide</span><span className="p"><a href="/docs/self-hosting">Self-hosting docs →</a></span><span className="d">one command for the control plane</span></div>
            </div>
          </Group>
        </div>
      </Row>

      <Row id="pricing-faq">
        <div className="pr-faq">
          <span className="pt-eyebrow">Questions</span>
          {FAQ.map((f) => (
            <details key={f.q}>
              <summary>{f.q}</summary>
              <p>{f.a}</p>
            </details>
          ))}
          <p className="pr-more">Every meter, limits by tier and spend limits: <a href="/docs/billing">billing docs</a>.</p>
        </div>
      </Row>

      <CtaRow
        eyebrow="Get started"
        title={<>Create your <strong>first sandbox.</strong></>}
        lead="Sign up, add credits, and pay only for the seconds it runs."
        primary={{ label: 'Start building', href: '/dashboard#signup' }}
        secondary={{ label: 'Read the billing docs', href: '/docs/billing' }}
      />
    </SiteShell>
  );
}
