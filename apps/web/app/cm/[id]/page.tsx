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
import PtLogo from '@/components/pt-logo';
import { cmBookingUrl, cmLink, cmMailto } from '@/lib/cm-links';
import { isRealOpen, scanMessage, sendScanPing } from '@/lib/cm-scan';
import CmClient from './cm-client';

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

  return (
    <div className="landing-root pt-cm">
      <header className="pt-cm-top">
        <a href="/" style={{ color: '#f4f4f7' }} aria-label="Platinum home">
          <PtLogo />
        </a>
      </header>
      <main className="pt-cm-main">
        <p className="pt-cm-for">{link.label} × Platinum</p>
        <h1 className="pt-cm-h1">{link.headline ?? link.offer}</h1>
        {link.headline ? <p className="pt-cm-lede">{link.offer}</p> : null}
        <div className={booking ? 'pt-cm-choices two' : 'pt-cm-choices'}>
          {booking ? (
            <a className="pt-cm-choice" href={booking}>
              <b>Book a 20-min call</b>
              <span>Pick a time with our engineers.</span>
            </a>
          ) : null}
          <a className="pt-cm-choice" href={mailto}>
            <b>Email us</b>
            <span>Your email is already written. Just press send.</span>
          </a>
        </div>
        <div className="pt-cm-self">
          <a className="pt-cm-own" href={`/dashboard?ref=cm_${id}`}>Or start on your own →</a>
          <pre className="pt-cm-cli">{'$ npm i -g @platinum-dev/cli\n$ pt init\n$ pt sandbox create'}</pre>
        </div>
        <p className="pt-cm-fine">
          This link is unique to your card: we record that it was opened, nothing else.{' '}
          Privacy: <a href="/privacy">platinum.dev/privacy</a>.
        </p>
        <CmClient id={id} />
      </main>
    </div>
  );
}
