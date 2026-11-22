// /contact: talk to us, in the landing's own language (README band, h1, square cells, hairlines) with the action
// cells of the /cm card page (owner, 2026-11-13: "better contact page … our style … add cal link"; the owner signed
// off on that look for /cm). Two direct choices first: book a 20-minute call (the owner's Cal.com page, tagged
// utm_source=site) or email hello@platinum.dev. The inquiry form (POST /v1/contact) sits beside them for anyone who
// would rather write. The page is static: the booking link is built on the server at build time (CM_BOOKING_URL, else
// the owner's page from cm-links.ts).

import '../_landing/landing.css';
import '../cm/[id]/cm.css';
import './contact.css';
import BrandMenu from '@/components/brand-menu';
import InstallCode from '../_landing/install-code';
import { highlight } from '../_landing/highlight';
import { SNIPPETS, type Tab } from '../_landing/snippets';
import { CM_EMAIL, bookingUrl } from '@/lib/cm-links';
import ContactForm from './contact-form';
import { hasPosts } from '@/lib/blog-source';

export const metadata = {
  title: 'Contact',   // layout.tsx template: "Contact — Platinum"
  description: 'Book a 20-minute call with the Platinum team, email us, or send a note.',
  alternates: { canonical: '/contact' },
};

export default async function ContactPage() {
  const booking = bookingUrl({ utm_source: 'site', utm_content: 'contact' });
  const mailto = `mailto:${CM_EMAIL}?subject=${encodeURIComponent('Platinum')}`;
  const codeHtml = Object.fromEntries(
    await Promise.all((Object.keys(SNIPPETS) as Tab[]).map(async (t) => [t, await highlight(SNIPPETS[t].code, SNIPPETS[t].lang)])),
  ) as Record<Tab, string>;
  return (
    <div className="landing-root pt-cm pt-ct">
      <header className="pt-cm-top pt-ct-top">
        <BrandMenu style={{ color: 'var(--pt-100)' }} />
        <nav className="pt-ct-navs" aria-label="Site">
          <a href="/docs" className="pt-ct-nav hit-area-y-3 hit-area-x-2">Docs</a>
          {hasPosts ? <a href="/blog" className="pt-ct-nav hit-area-y-3 hit-area-x-2">Blog</a> : null}
        </nav>
      </header>
      <main className="pt-cm-col">
        <div className="pt-band">
          <span className="pt-label">Contact</span>
        </div>
        <div className="pt-ct-grid">
          <div className="pt-ct-main">
            <h1 className="pt-hero-h1 pt-cm-h1">Talk to us.</h1>
            <p className="pt-cm-line text-[15px] leading-relaxed" style={{ color: 'var(--pt-300)', maxWidth: 560 }}>
              Already on another sandbox provider?{' '}
              <strong style={{ color: 'var(--pt-100)', fontWeight: 500 }}>
                We subsidize all migration costs and take over your existing contract
              </strong>{' '}
              when you move to Platinum.
            </p>
            <div className="pt-cm-actions">
              {booking ? (
                <a data-ct-choice="book" className="pt-cm-act primary" href={booking}>
                  <span className="pt-cm-act-t">Book a 20-min call <span aria-hidden>→</span></span>
                  <span className="pt-cm-act-s">Google Meet · 20 min</span>
                </a>
              ) : null}
              <a data-ct-choice="email" className={booking ? 'pt-cm-act' : 'pt-cm-act primary'} href={mailto}>
                <span className="pt-cm-act-t">Email us <span aria-hidden>→</span></span>
                <span className="pt-cm-act-s">{CM_EMAIL}</span>
              </a>
            </div>
          </div>
          <section className="pt-ct-write" aria-labelledby="pt-ct-write">
            <p id="pt-ct-write" className="pt-label pt-ct-or">Or send a note</p>
            <ContactForm />
          </section>
          {/* Self-serve, as on /cm: under the choices on desktop, after the form on phones. */}
          <section className="pt-ct-self" aria-labelledby="pt-ct-self">
            <p id="pt-ct-self" className="pt-label pt-cm-or">Or start on your own</p>
            <div className="pt-frame">
              <InstallCode html={codeHtml} />
            </div>
            <a data-ct-choice="self" className="pt-cta-quiet pt-cm-dash" href="/dashboard?ref=contact">Open the dashboard →</a>
          </section>
        </div>
      </main>
      <footer className="pt-cm-foot">
        <a href="/privacy" className="hit-area-y-3 hit-area-x-2">Privacy</a>
        <span>by <a href="https://kortix.com" target="_blank" rel="noopener noreferrer" className="hit-area-y-3 hit-area-x-2">Kortix</a></span>
      </footer>
    </div>
  );
}
