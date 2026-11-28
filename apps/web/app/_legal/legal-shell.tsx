// Shared chrome for the public legal pages (/terms, /privacy). Server component.
// The site's header and footer (app/_site/site-chrome.tsx) around the legal text,
// on the landing design system (.landing-root: --pt-* tokens, sharp corners, both
// themes), so the legal pages read as part of the product. Prose styles are inlined + scoped under
// .landing-root .legal-prose so nothing leaks into the dashboard/admin CSS.
import '../_landing/landing.css';
import { SiteShell } from '../_site/site-chrome';

const PROSE_CSS = `
.landing-root .legal-prose h2 { color: var(--pt-100); font-size: 15px; letter-spacing: .02em; margin: 36px 0 12px; }
.landing-root .legal-prose h2:first-child { margin-top: 0; }
.landing-root .legal-prose h3 { color: var(--pt-200); font-size: 13px; margin: 22px 0 8px; }
.landing-root .legal-prose p, .landing-root .legal-prose li { color: var(--pt-400); font-size: 13.5px; line-height: 1.72; }
.landing-root .legal-prose p { margin: 0 0 13px; }
.landing-root .legal-prose ul { margin: 0 0 15px; padding-left: 18px; list-style: square; }
.landing-root .legal-prose li { margin-bottom: 7px; }
.landing-root .legal-prose li::marker { color: var(--pt-700); }
.landing-root .legal-prose strong { color: var(--pt-100); font-weight: 500; }
.landing-root .legal-prose a { color: var(--pt-300); text-decoration: underline; text-underline-offset: 2px; }
`;

export function LegalShell({
  title,
  effective,
  intro,
  children,
}: {
  title: string;
  effective: string;
  intro: string;
  children: React.ReactNode;
}) {
  return (
    <SiteShell>
      <style dangerouslySetInnerHTML={{ __html: PROSE_CSS }} />
      <div style={{ maxWidth: 780, width: '100%', margin: '0 auto', padding: '54px 24px 90px' }}>
        <h1 className="pt-metal" style={{ fontSize: 33, lineHeight: 1.12, margin: '0 0 12px' }}>{title}</h1>
        <p style={{ color: 'var(--pt-500)', fontSize: 12, margin: '0 0 34px', letterSpacing: '0.03em' }}>
          Effective {effective} · Platinum is operated by Kortix AI Corp. · Questions:{' '}
          <a href="mailto:legal@kortix.com" style={{ color: 'var(--pt-300)' }}>legal@kortix.com</a>
        </p>
        <p style={{ color: 'var(--pt-400)', fontSize: 14, lineHeight: 1.7, margin: '0 0 8px', maxWidth: 700 }}>{intro}</p>
        <div className="legal-prose" style={{ marginTop: 26, maxWidth: 720 }}>{children}</div>
      </div>
    </SiteShell>
  );
}
