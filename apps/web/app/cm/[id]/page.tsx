// platinum.dev/cm/<id> — the QR on a mailed card. The card comes from the API (cards an admin made in
// /_admin → card links) or, when the API has none or cannot answer, the printed table (lib/cm-api.ts), so a
// printed card never 404s. A known id records the scan (cm-client.tsx: a Vercel Analytics event; lib/cm-scan.ts:
// a server-side Slack ping and, for a card the API knows, a scan record) and shows what the card offered; anything
// else is the site's 404. "Book a call" (with a booking page), "Email us" and "Open the dashboard" are recorded
// when clicked (cm-client.tsx → /cm/<id>/choice; the privacy page says so).
// The page never opens the mail app on its own: the drafted email is an ordinary link, used only on a click.
//
// Built on the landing design system (.landing-root: square, hairlines), dark only. Desktop puts the card's own
// photo beside the column (owner: "like we had with image one").

import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { after } from 'next/server';
import { cache } from 'react';
import Image from 'next/image';
import '../../_landing/landing.css';
import '../../_landing/grid.css';
import './cm.css';
import BrandMenu from '@/components/brand-menu';
import InstallCode from '../../_landing/install-code';
import { highlight } from '../../_landing/highlight';
import { SNIPPETS, type Tab } from '../../_landing/snippets';
import { CM_EMAIL, cmBookingUrl, cmMailto } from '@/lib/cm-links';
import { API_ORIGIN, resolveCmLink } from '@/lib/cm-api';
import { isRealOpen, recordAndPing, scanMessage, scanRecord } from '@/lib/cm-scan';
import CmClient from './cm-client';

// The page line's key facts in white, like the site's README ("They're running in under a second"): numbers, prices, times and
// the one-phrase claims the cards print.
const FACT = /(\d+(?:\.\d+)?%|\$\d[\d.]*|\d+(?:\.\d+)? s\b|no runtime cap|its own kernel|an EU region|memory_saved)/;
function facts(line: string) {
  return line.split(FACT).map((part, i) =>
    i % 2 ? <strong key={i} style={{ color: 'var(--pt-100)', fontWeight: 500 }}>{part}</strong> : part);
}

// One API read per request, shared by generateMetadata and the page.
const card = cache((id: string) => resolveCmLink(id));

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await card(id))) return { title: 'Page not found' };
  return { title: { absolute: 'Platinum' }, robots: { index: false, follow: false } };   // not "Platinum — Platinum"
}

export default async function CmPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const found = await card(id);
  const link = found?.link;
  if (!link) notFound();
  const recorded = found?.source === 'api';   // only a card the API knows has scan records
  const mailto = cmMailto(link);
  const booking = cmBookingUrl(id);

  // The scan ping (lib/cm-scan.ts): read the request now (headers() also keeps this page per-request, never
  // cached), send to Slack and record the scan after the response so the reader never waits. A person only:
  // no prefetch, no bot.
  const h = await headers();
  if (isRealOpen(h)) {
    const ua = h.get('user-agent') || '';
    const city = h.get('x-vercel-ip-city');
    const country = h.get('x-vercel-ip-country');
    const text = scanMessage(link.label, ua, city, country);
    after(async () => {
      console.log(`[cm-scan] ${id} ${text}`);
      await recordAndPing(id, scanRecord(ua, city, country), text, recorded ? 'api' : 'printed', API_ORIGIN);
    });
  }

  const lines = (link.headline ?? link.offer).split(/(?<=[.?!])\s+/);   // one sentence per line, as on the card
  const codeHtml = Object.fromEntries(
    await Promise.all((Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)])),
  ) as Record<Tab, string>;

  return (
    <div className="landing-root pl-root pt-cm">
      <header className="pt-cm-top">
        <BrandMenu style={{ color: 'var(--pt-100)' }} />
      </header>
      <main className="pt-cm-col">
        <div className="pt-cm-grid">
          <div className="pt-cm-main">
            <div className="pt-band">
              <span className="pt-label">For {link.label}</span>
            </div>
            <h1 className={(link.headline ?? link.offer).length > 36 ? 'pt-hero-h1 pt-cm-h1 long' : 'pt-hero-h1 pt-cm-h1'}>
              {lines.map((l, i) => <span key={i} style={{ display: 'block', color: 'var(--pt-100)' }}>{l}</span>)}
            </h1>
            {/* A card with no headline (made in the admin panel) shows its offer as the h1, once. */}
            {link.headline ? (
              <p className="pt-cm-line text-[15px] leading-relaxed" style={{ color: 'var(--pt-300)', maxWidth: 660 }}>
                {facts(link.offer)}
              </p>
            ) : null}
            {/* Two choices, then the quickstart always open under them (owner: no separate button for it). */}
            <div className="pt-cm-actions">
              {booking ? (
                <a data-cm-choice="book" className="pt-cm-act primary" href={booking}>
                  <span className="pt-cm-act-t">Book a 20-min call <span aria-hidden>→</span></span>
                  <span className="pt-cm-act-s">Google Meet · 20 min</span>
                </a>
              ) : null}
              <a data-cm-choice="email" className={booking ? 'pt-cm-act' : 'pt-cm-act primary'} href={mailto}>
                <span className="pt-cm-act-t">Email us <span aria-hidden>→</span></span>
                <span className="pt-cm-act-s">Already written<span className="pt-cm-addr"> · {CM_EMAIL}</span></span>
              </a>
            </div>
            <p className="pt-label pt-cm-or">Or start on your own</p>
            <div className="pt-frame">
              <InstallCode html={codeHtml} />
            </div>
            <a data-cm-choice="self" className="pt-cta-quiet pt-cm-dash" href={`/dashboard?ref=cm_${id}`}>Open the dashboard →</a>
          </div>
          {/* The card's own photo, in the card's portrait crop (desktop only). */}
          <figure className="pt-cm-photo" aria-hidden>
            <Image src="/cm/ibm704.webp" alt="" width={880} height={1053} sizes="(min-width: 1024px) 480px, 1px" priority={false} />
            <figcaption>IBM 704 · NACA Langley · 1957</figcaption>
          </figure>
        </div>
      </main>
      <footer className="pt-cm-foot">
        <a href="/privacy" className="hit-area-y-3 hit-area-x-2">Privacy</a>
        <span>by <a href="https://kortix.com" target="_blank" rel="noopener noreferrer" className="hit-area-y-3 hit-area-x-2">Kortix</a></span>
      </footer>
      <CmClient id={id} />
    </div>
  );
}
