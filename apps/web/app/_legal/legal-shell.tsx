// Shared chrome for the public legal pages (/terms, /privacy, /subprocessors). Server component.
// The site's header and footer around the legal text, on the landing's cell grid (2026-11-30): the head (title,
// effective date, contact, intro, a switch to the other legal page) in one cell, the text in the next, centred.
// Styles: legal.css, scoped under .pt-legal so nothing leaks into the dashboard/admin CSS.
import '../_landing/landing.css';
import './legal.css';
import { SiteShell } from '../_site/site-chrome';
import Row from '../_landing/row';

const PAGES = [
  { href: '/privacy', label: 'Privacy policy' },
  { href: '/terms', label: 'Terms of service' },
  { href: '/subprocessors', label: 'Subprocessors' },
] as const;

export function LegalShell({
  path,
  title,
  effective,
  intro,
  children,
}: {
  path: (typeof PAGES)[number]['href'];
  title: string;
  effective: string;
  intro: string;
  children: React.ReactNode;
}) {
  const here = path;
  return (
    <SiteShell grid className="pt-legal">
      <Row>
        <div className="lg-head">
          <div className="lg-head-in">
            <span className="pt-eyebrow">Legal</span>
            <h1 className="pt-section-h lg-h1"><strong>{title}</strong></h1>
            <p className="lg-meta">
              <span>{path === '/subprocessors' ? 'Updated' : 'Effective'} {effective}</span>
              <span>Operated by Kortix AI Corp.</span>
              <span>Questions: <a href="mailto:legal@kortix.com">legal@kortix.com</a></span>
            </p>
            <p className="lg-intro">{intro}</p>
            <nav className="lg-switch" aria-label="Legal pages">
              {PAGES.map((p) => (
                <a key={p.href} href={p.href} aria-current={p.href === here ? 'page' : undefined}>{p.label}</a>
              ))}
            </nav>
          </div>
        </div>
      </Row>
      <Row>
        <div className="lg-body">
          <div className="legal-prose">{children}</div>
        </div>
      </Row>
    </SiteShell>
  );
}
