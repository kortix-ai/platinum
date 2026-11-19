// platinum.dev/<code> — the claim page of a PRINTED promo code (the QR on a
// banner or a flyer). Only a code the API marks public answers
// (GET /v1/auth/promotions/:code/preview); anything else is the site's 404, so
// this dynamic segment never shadows a real page (static routes and the
// next.config.ts rewrites both match first) and never reveals a private code.
//
// Server shell + one client island (claim-client.tsx) for the account →
// verify → claim steps. Built on the landing design system (.landing-root):
// platinum tokens and the mono/Inter split; dark only, like the sign-in screen.

import { notFound } from 'next/navigation';
import '../_landing/landing.css';
import './claim.css';
import PtLogo from '@/components/pt-logo';
import ClaimClient, { type PromoPreview } from './claim-client';

const API_ORIGIN = process.env.NEXT_PUBLIC_API_ORIGIN ?? 'https://api.platinum.dev';
// Same charset and floor as a public code (promotions.ts PUBLIC_CODE_RE). A URL
// that cannot be a code 404s here without asking the API.
const CODE_RE = /^[A-Za-z0-9_-]{4,48}$/;

async function preview(code: string): Promise<PromoPreview | null> {
  if (!CODE_RE.test(code)) return null;
  try {
    const r = await fetch(`${API_ORIGIN}/v1/auth/promotions/${encodeURIComponent(code)}/preview`, {
      next: { revalidate: 30 },
    });
    if (!r.ok) return null;
    return (await r.json()) as PromoPreview;
  } catch {
    return null;
  }
}

export async function generateMetadata({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const p = await preview(code);
  if (!p) return { title: 'Page not found' };
  return {
    title: `Claim $${p.credit_usd} of compute`,
    description: 'Small, powerful computers for AI agents. Claim your Platinum credit.',
    robots: { index: false, follow: false },
  };
}

export default async function ClaimPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const p = await preview(code);
  if (!p) notFound();

  return (
    <div className="landing-root pt-claim">
      <header className="pt-claim-top">
        <a href="/" style={{ color: '#f4f4f7' }} aria-label="Platinum home">
          <PtLogo />
        </a>
      </header>
      <main className="pt-claim-main">
        <ClaimClient promo={p} />
      </main>
    </div>
  );
}
