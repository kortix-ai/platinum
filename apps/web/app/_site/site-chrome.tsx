// The site's chrome: one header and one footer for every Site page except the landing ("/", which keeps its own
// tab bar and journey pane). Used by /blog, /blog/<slug>, /changelog, /contact, /design-system, /privacy, /terms,
// /subprocessors and the 404. Server components; the Products disclosure and the phone menu are the client islands in
// site-nav.tsx. Links come from lib/site-nav.ts; the Blog link appears only once a post is published.
//
//   ■ PLATINUM   Products ▾  Pricing  Docs  Blog  Changelog  Contact        Sign in  [Start building]
//
// The current section is marked with aria-current and a 2 px violet bar on the header's bottom edge (violet marks
// the selected item). Square, hairline frames, no shadow; both themes come from the --pt-* tokens.
import '../_landing/landing.css';
import '@/components/ui/ui.css';
import './site.css';
import '../_landing/grid.css';
import type { ReactNode } from 'react';
import BrandMenu from '@/components/brand-menu';
import GitHubStar from '@/components/github-star';
import { hasPosts } from '@/lib/blog-source';
import { PRODUCTS, SIGN_IN, START, STATUS_PATH, footerColumns, headerLinks, type SiteSection } from '@/lib/site-nav';
import { FooterStatus, ThemeSwitch } from './footer-bits';
import { MobileMenu, ProductsMenu } from './site-nav';
import { VOXELS } from '../design-system/voxels';
import Row from '../_landing/row';

/** Each product's voxel piece, drawn live (the --vox-* tones follow the theme), keyed by product id. */
const PRODUCT_ART = Object.fromEntries(PRODUCTS.map((p) => [p.id, VOXELS.find((v) => v.id === p.art)?.art ?? null]));

export function SiteHeader({ current = 'none' }: { current?: SiteSection }) {
  const links = headerLinks(hasPosts);
  return (
    <header className="pt-site-top">
      <div className="pt-site-bar">
        <BrandMenu style={{ color: 'var(--pt-100)' }} />
        <nav className="pt-site-nav" aria-label="Site">
          <ProductsMenu products={PRODUCTS} art={PRODUCT_ART} current={current === 'products'} />
          {links.map((l) => (
            <a key={l.id} href={l.href} className="pt-site-link" aria-current={current === l.id ? 'page' : undefined}>{l.label}</a>
          ))}
        </nav>
        <div className="pt-site-actions">
          <GitHubStar className="pt-site-signin pt-site-star hit-area-y-3 hit-area-x-2" />
          <a href={SIGN_IN.href} className="pt-site-signin hit-area-y-3 hit-area-x-2">{SIGN_IN.label}</a>
          <a href={START.href} className="pt-btn-primary pt-site-start">{START.label}</a>
          <MobileMenu products={PRODUCTS} art={PRODUCT_ART} links={links} current={current} signIn={SIGN_IN} start={START} />
        </div>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="pt-site-foot">
      <div className="pt-site-foot-in">
        <div className="pt-site-foot-brand">
          <BrandMenu style={{ color: 'var(--pt-100)' }} />
          <FooterStatus href={STATUS_PATH} />
        </div>
        {footerColumns(hasPosts).map((col) => (
          <nav key={col.id} className="pt-site-foot-col" aria-labelledby={`pt-foot-${col.id}`}>
            <p id={`pt-foot-${col.id}`} className="pt-site-foot-h">{col.label}</p>
            <ul>
              {col.links.map((l) => {
                const out = l.href.startsWith('https://');
                return (
                  <li key={l.id}>
                    <a href={l.href} {...(out ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>{l.label}</a>
                  </li>
                );
              })}
            </ul>
          </nav>
        ))}
      </div>
      <div className="pt-site-foot-row">
        <div className="pt-site-foot-base">
          <ThemeSwitch />
          <span className="pt-site-foot-legal">
            Platinum is built by{' '}
            <a href="https://kortix.com/?utm_source=platinum.dev&utm_medium=referral&utm_campaign=site_footer" target="_blank" rel="noopener">Kortix</a>
            {' · © 2026 Kortix AI Corp'}
          </span>
        </div>
      </div>
    </footer>
  );
}

/**
 * A Site page with the shared header and footer. `className` lands on the .landing-root (a page's own scope, e.g.
 * `pt-blog`); `main` styles the content column. `grid`: the page is laid out on the landing's cell grid
 * (app/_landing/grid.css), so `main` is the grid and the footer sits in its last row. Either way the footer is the landing's: in a cell on
 * the grid.
 */
export function SiteShell({ current, className, mainClassName, grid = false, children }: {
  current?: SiteSection;
  className?: string;
  mainClassName?: string;
  grid?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`landing-root pt-site${grid ? ' pl-root' : ''}${className ? ` ${className}` : ''}`}>
      <a href="#main" className="pt-site-skip">Skip to content</a>
      <SiteHeader current={current} />
      {grid ? (
        <main id="main" className={`pl-grid${mainClassName ? ` ${mainClassName}` : ''}`}>
          {children}
          <Row className="pl-row-foot"><SiteFooter /></Row>
        </main>
      ) : (
        <>
          <main id="main" className={mainClassName ?? 'pt-site-main'}>{children}</main>
          {/* the landing's footer, in its cell on the grid, on every page */}
          <div className="landing-root pl-root pl-foot-band">
            <div className="pl-grid"><Row className="pl-row-foot"><SiteFooter /></Row></div>
          </div>
        </>
      )}
    </div>
  );
}
