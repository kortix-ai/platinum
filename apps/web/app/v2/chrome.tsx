// The /v2 chrome, shared by /v2, /v2-og-scroller and /pricing: the header (Products mega menu, Pricing, Docs, the
// Kortix repo's GitHub stars (Platinum's own repo is private), theme, Login, and Copy prompt with C as its shortcut, as
// on loopmaxxing.sh) and the footer (two big CTAs, numbered link columns, the full-width Platinum wordmark on the violet grain).
// Roadmap and Changelog live in the footer, not the header.

import { ArrowRight, GithubLogo } from '@phosphor-icons/react/dist/ssr';
import { formatStars, KORTIX_REPO, kortixStars } from '@/lib/github-stars';
import PtLogo from '@/components/pt-logo';
import { BRAND_SVG } from '@/lib/brand-files.generated';
import { SIGN_IN } from '@/lib/site-nav';
import MegaMenu from './mega-menu';
import { CopyKey, CopyPromptBig, CopyPromptButton, ThemeButton } from './parts';

// The real wordmark (mark + PLATINUM, public/brand), recoloured to currentColor and left to scale with its box.
const WORDMARK = BRAND_SVG['/brand/platinum-wordmark-white.svg']
  .replace(/ width="\d+" height="\d+"/, ' width="100%" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Platinum"')
  .replace(/fill="#fafafb"/g, 'fill="currentColor"');

const FOOT_COLS: { label: string; links: { label: string; href: string; tag?: 'Beta' | 'Alpha' }[] }[] = [
  {
    label: 'Products',
    links: [
      { label: 'Sandboxes', href: '/docs/sandboxes' },
      { label: 'Volumes', href: '/docs/volumes' },
      { label: 'AI Gateway', href: '/docs/inference' },
      { label: 'Pricing', href: '/pricing' },
      { label: 'Self-hosting', href: '/docs/self-hosting' },
    ],
  },
  {
    label: 'Early access',
    links: [
      { label: 'CI/CD Runners', href: '/dashboard#signup', tag: 'Beta' },
      { label: 'Browsers', href: '/docs/browsers', tag: 'Beta' },
      { label: 'Apps', href: '/dashboard#signup', tag: 'Alpha' },
      { label: 'Workers', href: '/dashboard#signup', tag: 'Alpha' },
    ],
  },
  {
    label: 'Developers',
    links: [
      { label: 'Docs', href: '/docs' },
      { label: 'API reference', href: '/docs/api' },
      { label: 'CLI', href: '/docs/cli' },
      { label: 'Roadmap', href: '/roadmap' },
      { label: 'Changelog', href: '/changelog' },
    ],
  },
  {
    label: 'Company',
    links: [
      { label: 'Contact', href: '/contact' },
      { label: 'Design system', href: '/design-system' },
      { label: 'Kortix', href: 'https://kortix.com/?utm_source=platinum.dev&utm_medium=referral&utm_campaign=site_footer' },
      { label: 'Privacy', href: '/privacy' },
      { label: 'Terms', href: '/terms' },
    ],
  },
];

export async function V2Header() {
  const stars = await kortixStars();
  return (
    <header className="v2-nav">
      <div className="v2-wrap v2-nav-row">
        <a href="/" className="v2-logo" aria-label="Platinum home"><PtLogo /></a>
        <MegaMenu />
        <a href="/pricing" className="v2-chip v2-hide-md">Pricing <ArrowRight size={12} /></a>
        <div className="v2-nav-spacer" />
        <a href="/docs" className="v2-nav-link v2-hide-sm">Docs</a>
        <a href={`https://github.com/${KORTIX_REPO}`} target="_blank" rel="noopener noreferrer" className="v2-nav-link v2-nav-gh v2-hide-sm" aria-label={`Kortix on GitHub, ${formatStars(stars)} stars`}>
          <GithubLogo size={16} weight="fill" /> {formatStars(stars)}
        </a>
        <ThemeButton />
        <a href={SIGN_IN.href} className="v2-btn is-grey is-sm v2-hide-sm">Login</a>
        <CopyPromptButton className="is-sm" />
        <CopyKey />
      </div>
    </header>
  );
}

export function V2Footer() {
  return (
    <footer className="v2-foot">
      <div className="v2-wrap">
        <div className="v2-foot-ctas">
          <CopyPromptBig />
          <a href="/dashboard#signup" className="v2-foot-cta">
            <span className="k">Sign up</span>
            <span className="t">Get started <span className="arr" aria-hidden>→</span></span>
          </a>
        </div>
        <div className="v2-foot-cols">
          <div className="v2-foot-brand">
            <PtLogo />
            <p>Self-hostable infrastructure for AI agents. Sandboxes, volumes and an AI Gateway on one platform.</p>
            <a href="/status" className="v2-foot-status"><i className="dot" />All systems status</a>
          </div>
          {FOOT_COLS.map((col) => (
            <nav key={col.label} className="v2-foot-col" aria-label={col.label}>
              <h4>{col.label}</h4>
              <ul>
                {col.links.map((l) => (
                  <li key={l.label}>
                    <a href={l.href} {...(l.href.startsWith('https://') ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>{l.label}</a>
                    {l.tag && <span className={`v2-foot-tag${l.tag === 'Alpha' ? ' is-alpha' : ''}`}>{l.tag}</span>}
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
        <div className="v2-foot-base">
          <span>© 2026 Kortix AI Corp</span>
          <span className="v2-foot-base-r">
            <span>Built by the Kortix team</span>
            <ThemeButton />
          </span>
        </div>
      </div>
      <a href="/" className="v2-foot-mark" aria-label="Platinum home">
        <span className="v2-foot-logo" dangerouslySetInnerHTML={{ __html: WORDMARK }} />
      </a>
    </footer>
  );
}
