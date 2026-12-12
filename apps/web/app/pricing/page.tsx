// /pricing: the landing's pricing section on a page of its own, and nothing more (the owner's call, 2026-11-30):
// the heading, the calculator (economics.tsx, every bar from that provider's published rates), and the call to
// action. The rates themselves live in economics.tsx and docs/billing.md.

import '../_landing/landing.css';
import '../_landing/grid.css';
import '@/components/ui/ui.css';
import './pricing.css';
import type { Metadata } from 'next';
import { SiteShell } from '../_site/site-chrome';
import Row from '../_landing/row';
import CtaRow from '../_landing/cta-row';
import Economics from '../_landing/economics';

export const metadata: Metadata = {
  title: 'Pricing',
  description: 'Platinum sandboxes bill per second: $0.0324 per vCPU-hour, $0.0108 per GiB-hour of RAM, $0.0526 per GB-month of disk. Compare the bill with other sandbox clouds.',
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
