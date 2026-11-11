// platinum.dev/cm/<id> — the QR on a mailed card. A known id records the scan and
// opens a drafted email (cm-client.tsx); anything else is the site's 404. The page
// stays as the fallback: the same mailto as a button, the self-serve path, and the
// one-line notice that this link is unique to the card.
//
// Built on the landing design system (.landing-root), dark only, like the claim page.

import { notFound } from 'next/navigation';
import '../../_landing/landing.css';
import './cm.css';
import PtLogo from '@/components/pt-logo';
import { cmLink, cmMailto } from '@/lib/cm-links';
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

  return (
    <div className="landing-root pt-cm">
      <header className="pt-cm-top">
        <a href="/" style={{ color: '#f4f4f7' }} aria-label="Platinum home">
          <PtLogo />
        </a>
      </header>
      <main className="pt-cm-main">
        <p className="pt-cm-lede">Your reply to Platinum is drafted.</p>
        <div className="pt-cm-row">
          <a className="pt-btn-primary" href={mailto}>Open the email</a>
          <a className="pt-cm-alt" href="/dashboard">Or start on your own: platinum.dev/dashboard</a>
        </div>
        <p className="pt-cm-fine">
          This link is unique to your card: we record that it was opened, nothing else.{' '}
          Privacy: <a href="/privacy">platinum.dev/privacy</a>.
        </p>
        <CmClient id={id} mailto={mailto} />
      </main>
    </div>
  );
}
