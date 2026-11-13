// platinum.dev/cm/<id> — the QR on a mailed card. A known id records the scan
// (cm-client.tsx: a Vercel Analytics event; lib/cm-scan.ts: a server-side Slack ping) and shows what the card offered, the self-serve path first and a
// reply link second; anything else is the site's 404. The page never opens the mail
// app on its own: the drafted email is an ordinary link, used only on a click.
//
// Built on the landing design system (.landing-root), dark only, like the claim page.

import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { after } from 'next/server';
import '../../_landing/landing.css';
import './cm.css';
import LandingAside from '../../_landing/landing-aside';
import RightPane from '../../_landing/right-pane';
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
    <div className="landing-root pt-cm" style={{ display: 'flex', height: '100vh', overflow: 'hidden' }}>
      <LandingAside />
      <RightPane
        tabs={[{ id: 'card', label: `For ${link.label}` }, { id: 'start', label: 'Start' }, { id: 'docs', label: 'Docs', href: '/docs' }]}
      >
        <section id="card" className="px-6 sm:px-10 lg:px-14 py-16" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band">
            <span className="pt-label">For {link.label}</span>
          </div>
          <h1 className={(link.headline ?? link.offer).length > 36 ? 'pt-hero-h1 pt-cm-h1 long' : 'pt-hero-h1 pt-cm-h1'}>
            {lines.map((l, i) => <span key={i} style={{ display: 'block', color: 'var(--pt-100)' }}>{l}</span>)}
          </h1>
          <p className="text-[15px] leading-relaxed mb-9" style={{ color: 'var(--pt-300)', maxWidth: 660, marginTop: -24 }}>
            {facts(link.offer)}
          </p>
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
          </div>
        </section>

        <section id="start" className="px-6 sm:px-10 lg:px-14 py-16 pt-frame-t" style={{ scrollMarginTop: 60 }}>
          <div className="pt-band">
            <span className="pt-label">Start on your own</span>
          </div>
          <div className="pt-frame" style={{ maxWidth: 760 }}>
            <InstallCode html={codeHtml} />
          </div>
          <a data-cm-choice="self" className="pt-cta-quiet pt-cm-dash" href={`/dashboard?ref=cm_${id}`}>Open the dashboard →</a>
        </section>

        <footer className="px-6 sm:px-10 lg:px-14 py-8 pt-frame-t pt-cm-foot">
          <a href="/privacy">Privacy</a>
          <span>by Kortix</span>
        </footer>
      </RightPane>
      <CmClient id={id} />
    </div>
  );
}
