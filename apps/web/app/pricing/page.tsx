// /pricing, Modal-style (owner request, 2026-12-14): the calculator on top (economics.tsx, every bar from that
// provider's published rates), then every Platinum price as tables (rates.tsx, from lib/pricing.ts, held to
// docs/billing.md by test/pricing-page.test.ts), then the call to action.

import '../_landing/landing.css';
import '../_landing/grid.css';
import '@/components/ui/ui.css';
import './pricing.css';
import type { Metadata } from 'next';
import { SiteShell } from '../_site/site-chrome';
import Row from '../_landing/row';
import CtaRow from '../_landing/cta-row';
import Economics from '../_landing/economics';
import Rates from './rates';

export const metadata: Metadata = {
  title: 'Pricing',
  description: 'Every Platinum price: sandboxes bill per second at $0.0324 per vCPU-hour and $0.0108 per GiB-hour of RAM, plus storage, network, CI runners, AI Gateway models and CAPTCHA solves. Compare the bill with other sandbox clouds.',
  alternates: { canonical: '/pricing' },
};

export default function PricingPage() {
  return (
    <SiteShell current="pricing" grid className="pr-page">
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

      <Row bare id="rates" className="pr-rates-row">
        <div className="pr-rates">
          <Rates />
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
