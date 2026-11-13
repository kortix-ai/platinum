// platinum.dev/cm/<id> — the QR on a mailed card. A known id records the scan
// (cm-client.tsx: a Vercel Analytics event; lib/cm-scan.ts: a server-side Slack ping) and shows what the card offered, the self-serve path first and a
// reply link second; anything else is the site's 404. The page never opens the mail
// app on its own: the drafted email is an ordinary link, used only on a click.
//
// Built on the landing design system (.landing-root: square, hairlines), dark only. Desktop puts the card's own
// photo beside the column (owner: "like we had with image one").

import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { after } from 'next/server';
import Image from 'next/image';
import '../../_landing/landing.css';
import './cm.css';
import PtLogo from '@/components/pt-logo';
import InstallCode from '../../_landing/install-code';
import { highlight } from '../../_landing/highlight';
import { SNIPPETS, type Tab } from '../../_landing/snippets';
import { CM_EMAIL, cmBookingUrl, cmLink, cmMailto } from '@/lib/cm-links';
import { isRealOpen, scanMessage, sendScanPing } from '@/lib/cm-scan';
import CmClient from './cm-client';

// The page line's key facts in white, like the site's README ("They boot in 400 ms"): numbers, prices, times and
// the one-phrase claims the cards print.
const FACT = /(\d+(?:\.\d+)?%|\$\d[\d.]*|\d+(?:\.\d+)? s\b|no runtime cap|its own kernel|an EU region|memory_saved)/;
function facts(line: string) {
  return line.split(FACT).map((part, i) =>
    i % 2 ? <strong key={i} style={{ color: 'var(--pt-100)', fontWeight: 500 }}>{part}</strong> : part);
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!cmLink(id)) return { title: 'Page not found' };
  return { title: 'Platinum', robots: { index: false, follow: false } };
}

export default async function CmPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const link = cmLink(id);
  if (!link) notFound();
  const mailto = cmMailto(link);
  const booking = cmBookingUrl(id);

  // The scan ping (lib/cm-scan.ts): read the request now (headers() also keeps this page per-request, never
  // cached), send to Slack after the response so the reader never waits. A person only: no prefetch, no bot.
  const h = await headers();
  if (isRealOpen(h)) {
    const text = scanMessage(link.label, h.get('user-agent') || '', h.get('x-vercel-ip-city'), h.get('x-vercel-ip-country'));
    after(async () => {
      console.log(`[cm-scan] ${id} ${text}`);
      await sendScanPing(text);
    });
  }

  const lines = (link.headline ?? link.offer).split(/(?<=[.?!])\s+/);   // one sentence per line, as on the card
  const codeHtml = Object.fromEntries(
    await Promise.all((Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)])),
  ) as Record<Tab, string>;

  return (
    <div className="landing-root pt-cm">
      <header className="pt-cm-top">
        <a href="/" style={{ color: 'var(--pt-100)' }} aria-label="Platinum home">
          <PtLogo />
        </a>
      </header>
      <main className="pt-cm-col">
        <div className="pt-band">
          <span className="pt-label">For {link.label}</span>
        </div>
        <div className="pt-cm-grid">
          <div className="pt-cm-main">
            <h1 className={(link.headline ?? link.offer).length > 36 ? 'pt-hero-h1 pt-cm-h1 long' : 'pt-hero-h1 pt-cm-h1'}>
              {lines.map((l, i) => <span key={i} style={{ display: 'block', color: 'var(--pt-100)' }}>{l}</span>)}
            </h1>
            <p className="pt-cm-line text-[15px] leading-relaxed" style={{ color: 'var(--pt-300)', maxWidth: 660 }}>
              {facts(link.offer)}
            </p>
            {/* One choice among three (owner: "calendly or start your own or email"): book, email, or the
                quickstart right under the row. */}
            <div className="pt-cm-actions">
              {booking ? (
                <a data-cm-choice="book" className="pt-cm-act primary" href={booking}>
                  <span className="pt-cm-act-t">Book a 20-min call <span aria-hidden>→</span></span>
                  <span className="pt-cm-act-s">Google Meet · 20 min</span>
                </a>
              ) : null}
              <a data-cm-choice="email" className={booking ? 'pt-cm-act' : 'pt-cm-act primary'} href={mailto}>
                <span className="pt-cm-act-t">Email us <span aria-hidden>→</span></span>
                <span className="pt-cm-act-s">Already written · {CM_EMAIL}</span>
              </a>
              <a data-cm-choice="self" className="pt-cm-act" href="#start">
                <span className="pt-cm-act-t">Start on your own <span aria-hidden>↓</span></span>
                <span className="pt-cm-act-s">CLI · TypeScript · Python</span>
              </a>
            </div>
            <div id="start" className="pt-frame pt-cm-start">
              <InstallCode html={codeHtml} />
            </div>
            <a className="pt-cta-quiet pt-cm-dash" href={`/dashboard?ref=cm_${id}`}>Open the dashboard →</a>
          </div>
          {/* The card's own photo, in the card's portrait crop (desktop only). */}
          <figure className="pt-cm-photo" aria-hidden>
            <Image src="/cm/ibm704.webp" alt="" width={880} height={1053} sizes="(min-width: 1024px) 480px, 1px" priority={false} />
            <figcaption>IBM 704 · NACA Langley · 1957</figcaption>
          </figure>
        </div>
      </main>
      <footer className="pt-cm-foot">
        <a href="/privacy">Privacy</a>
        <span>by Kortix</span>
      </footer>
      <CmClient id={id} />
    </div>
  );
}
