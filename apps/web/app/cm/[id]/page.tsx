// platinum.dev/cm/<id> — the QR on a mailed card. A known id records the scan
// (cm-client.tsx: a Vercel Analytics event; lib/cm-scan.ts: a server-side Slack ping) and shows what the card offered, the self-serve path first and a
// reply link second; anything else is the site's 404. The page never opens the mail
// app on its own: the drafted email is an ordinary link, used only on a click.
//
// Built on the landing design system (.landing-root), dark only, like the claim page.

import { headers } from 'next/headers';
import Image from 'next/image';
import { notFound } from 'next/navigation';
import { after } from 'next/server';
import '../../_landing/landing.css';
import './cm.css';
import PtLogo from '@/components/pt-logo';
import { CM_EMAIL, cmBookingUrl, cmLink, cmMailto } from '@/lib/cm-links';
import { isRealOpen, scanMessage, sendScanPing } from '@/lib/cm-scan';
import CmClient from './cm-client';
import CopyCommands from './copy-commands';

// The magnet's commands (the pop-out card on every CLI card).
const CLI = ['npm i -g @platinum-dev/cli', 'pt init', 'pt sandbox create'];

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

  return (
    <div className="landing-root pt-cm">
      <header className="pt-cm-top">
        <a href="/" className="pt-cm-home" aria-label="Platinum home">
          <PtLogo />
        </a>
        <span className="pt-cm-for">for {link.label}</span>
      </header>
      <div className="pt-cm-grid">
        <main className="pt-cm-main">
          <h1 className={(link.headline ?? link.offer).length > 36 ? 'pt-cm-h1 long' : 'pt-cm-h1'}>
            {lines.map((l, i) => <span key={i}>{l}</span>)}
          </h1>
          {link.headline ? <p className="pt-cm-lede">{link.offer}</p> : null}
          <div className="pt-cm-actions">
            {booking ? (
              <a data-cm-choice="book" className="pt-cm-btn primary" href={booking}>
                <span className="pt-cm-btn-t">Book a 20-min call</span>
                <span className="pt-cm-btn-s">Google Meet · pick a time</span>
                <span className="pt-cm-btn-a" aria-hidden>→</span>
              </a>
            ) : null}
            <a data-cm-choice="email" className={booking ? 'pt-cm-btn' : 'pt-cm-btn primary'} href={mailto}>
              <span className="pt-cm-btn-t">Email us</span>
              <span className="pt-cm-btn-s">Already written · {CM_EMAIL}</span>
              <span className="pt-cm-btn-a" aria-hidden>→</span>
            </a>
          </div>
          <section className="pt-cm-own" aria-label="Start on your own">
            <p className="pt-cm-own-h">Or start on your own</p>
            <div className="pt-cm-pop">
              <div className="pt-cm-pop-row">
                <PtLogo />
                <CopyCommands text={CLI.join('\n')} />
              </div>
              <pre className="pt-cm-pop-cli">{CLI.map((c) => `$ ${c}`).join('\n')}</pre>
              <p className="pt-cm-pop-url">platinum.dev/docs/quickstart</p>
            </div>
            <a data-cm-choice="self" className="pt-cm-dash" href={`/dashboard?ref=cm_${id}`}>Open the dashboard →</a>
          </section>
        </main>
        <figure className="pt-cm-photo" aria-hidden>
          <Image src="/cm/ibm704.webp" alt="" width={880} height={1053} sizes="(min-width: 1024px) 40vw, 1px" loading="lazy" />
          <figcaption>IBM 704 · NACA Langley · 1957</figcaption>
        </figure>
      </div>
      <footer className="pt-cm-foot">
        <a href="/privacy">Privacy</a>
        <span>by Kortix</span>
      </footer>
      <CmClient id={id} />
    </div>
  );
}
