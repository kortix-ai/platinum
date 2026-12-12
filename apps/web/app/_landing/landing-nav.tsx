// The landing's top bar: the same navigation as every other Site page (app/_site/site-chrome.tsx SiteHeader,
// links from lib/site-nav.ts), set on top of the right pane. The lockup shows only below 1280 px: there the journey
// pane sits at the end of the page, so the bar must carry the logo; side by side, the journey pane has the one logo.
// "Pricing" is an in-page link (/#pricing); right-pane.tsx turns /#… clicks into a smooth jump in the pane.
// #nav-cta lets cta-probe.tsx swap "Sign in" for "Dashboard" on a live session.
import '@/components/ui/ui.css';
import '../_site/site.css';
import BrandMenu from '@/components/brand-menu';
import { PRODUCTS, SIGN_IN, START, headerLinks } from '@/lib/site-nav';
import { MobileMenu, ProductsMenu } from '../_site/site-nav';
import { VOXELS } from '../design-system/voxels';

const PRODUCT_ART = Object.fromEntries(PRODUCTS.map((p) => [p.id, VOXELS.find((v) => v.id === p.art)?.art ?? null]));

export default function LandingNav({ blog }: { blog: boolean }) {
  const links = headerLinks(blog);
  return (
    <header className="pt-site-top pt-landing-top">
      <div className="pt-site-bar pt-landing-bar">
        <span className="pt-landing-brand"><BrandMenu style={{ color: 'var(--pt-100)' }} /></span>
        <nav className="pt-site-nav" aria-label="Site">
          <ProductsMenu products={PRODUCTS} art={PRODUCT_ART} current={false} />
          {links.map((l) => (
            <a key={l.id} href={l.href} className="pt-site-link">{l.label}</a>
          ))}
        </nav>
        <div className="pt-site-actions">
          <a id="nav-cta" href={SIGN_IN.href} className="pt-site-signin hit-area-y-3 hit-area-x-2">{SIGN_IN.label}</a>
          <a href={START.href} className="pt-btn-primary pt-site-start">{START.label}</a>
          <MobileMenu products={PRODUCTS} art={PRODUCT_ART} links={links} current="none" signIn={SIGN_IN} start={START} />
        </div>
      </div>
    </header>
  );
}
