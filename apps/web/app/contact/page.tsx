// /contact: talk to us, inside the site's shared header and footer (app/_site/site-chrome.tsx). Two direct choices
// first, as on the /cm card page the owner signed off on: book a 20-minute call (the owner's Cal.com page, tagged
// utm_source=site) or email hello@platinum.dev. The inquiry form (POST /v1/contact) sits beside them in one frame for
// anyone who would rather write, built from the components/ui fields. Self-serve setup follows. The page is static:
// the booking link is built on the server at build time (CM_BOOKING_URL, else the owner's page from cm-links.ts).

import '../_landing/landing.css';
import '@/components/ui/ui.css';
import '../cm/[id]/cm.css';
import './contact.css';
import { SiteShell } from '../_site/site-chrome';
import InstallCode from '../_landing/install-code';
import { highlight } from '../_landing/highlight';
import { SNIPPETS, type Tab } from '../_landing/snippets';
import { CM_EMAIL, bookingUrl } from '@/lib/cm-links';
import ContactForm from './contact-form';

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
    <SiteShell current="contact" className="pt-ct">
      <div className="pt-site-wrap">
        <div className="pt-ct-grid">
          <div className="pt-ct-main">
            <h1 className="pt-hero-h1 pt-ct-h1">Talk to us.</h1>
            <p className="pt-ct-lead">
              Already on another sandbox provider?{' '}
              <strong>We subsidize all migration costs and take over your existing contract</strong>{' '}
              when you move to Platinum.
            </p>
            <div className="pt-cm-actions">
              {booking ? (
                <a data-ct-choice="book" className="pt-cm-act primary" href={booking}>
                  <span className="pt-cm-act-t">Book a 20-min call</span><span className="pt-ct-act-arrow" aria-hidden>→</span>
                  <span className="pt-cm-act-s">Google Meet · 20 min</span>
                </a>
              ) : null}
              <a data-ct-choice="email" className={booking ? 'pt-cm-act' : 'pt-cm-act primary'} href={mailto}>
                <span className="pt-cm-act-t">Email us</span><span className="pt-ct-act-arrow" aria-hidden>→</span>
                <span className="pt-cm-act-s">{CM_EMAIL}</span>
              </a>
            </div>
          </div>
          <section className="pt-ct-write" aria-labelledby="pt-ct-write">
            <h2 id="pt-ct-write" className="pt-ct-h2">Send a note</h2>
            <p className="pt-ct-help">We reply within a day, from {CM_EMAIL}.</p>
            <ContactForm />
          </section>
          {/* Self-serve: under the choices on desktop, after the form on phones. */}
          <section className="pt-ct-self" aria-labelledby="pt-ct-self">
            <p id="pt-ct-self" className="pt-label pt-ct-or">Or start on your own</p>
            <div className="pt-frame">
              <InstallCode html={codeHtml} />
            </div>
            <a data-ct-choice="self" className="pt-cta-quiet pt-cm-dash hit-area-y-3" href="/dashboard?ref=contact">Open the dashboard →</a>
          </section>
        </div>
      </div>
    </SiteShell>
  );
}
