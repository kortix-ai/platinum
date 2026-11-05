// platinum.dev/<code> — the claim page of a PRINTED promo code (the QR on a
// banner or a flyer). Only a code the API marks public answers
// (GET /v1/auth/promotions/:code/preview); anything else is the site's 404, so
// this dynamic segment never shadows a real page (static routes and the
// next.config.ts rewrites both match first) and never reveals a private code.
//
// Server shell + one client island (claim-client.tsx) for the account →
// verify → claim steps. Built on the landing design system (.landing-root),
// like not-found.tsx: platinum tokens, mono/Inter split, both themes.

import { notFound } from 'next/navigation';
import '../_landing/landing.css';
import { HallmarkArt } from '../_landing/feature-art';
import ThemeToggle from '../_landing/theme-toggle';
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
    <div className="landing-root" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      <header
        className="pt-frame-b"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 60, padding: '0 28px', flexShrink: 0 }}
      >
        <a href="/" style={{ color: 'var(--pt-100)' }} aria-label="Platinum home">
          <PtLogo />
        </a>
        <ThemeToggle />
      </header>

      <main
        style={{
          flex: '1 0 auto',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          textAlign: 'center',
          padding: '40px 24px 72px',
        }}
      >
        {/* the Pt hallmark stamped on an ingot — rides the 404 hero's bright resting tones */}
        <div className="pt-nf-art" style={{ width: '100%', maxWidth: 280 }} aria-hidden="true">
          <HallmarkArt />
        </div>
        <ClaimClient promo={p} />
      </main>
    </div>
  );
}
