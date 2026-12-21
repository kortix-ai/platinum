// The right side of the site header: Star on GitHub, Sign in, Start building and, below 1024 px, the Menu button
// and its sheet. One component for the site header (site-chrome.tsx) and the home page's phone bar (app/page.tsx),
// so a phone gets the same menu on every page. It loads only site.css: the home page keeps its own landing.css.
import './site.css';
import GitHubStar from '@/components/github-star';
import { PRODUCTS, SIGN_IN, START, phoneNav, type NavLink, type SiteSection } from '@/lib/site-nav';
import { MobileMenu } from './site-nav';
import { VOXELS } from '../design-system/voxels';

/** Each product's voxel piece, drawn live (the --vox-* tones follow the theme), keyed by product id. */
export const PRODUCT_ART = Object.fromEntries(PRODUCTS.map((p) => [p.id, VOXELS.find((v) => v.id === p.art)?.art ?? null]));

export function SiteActions({ links, current = 'none' }: { links: readonly NavLink[]; current?: SiteSection }) {
  return (
    <div className="pt-site-actions">
      <GitHubStar className={`pt-site-signin pt-site-star${phoneNav() ? ' pt-site-star-phone' : ''} hit-area-y-3 hit-area-x-2`} />
      <a href={SIGN_IN.href} className="pt-site-signin hit-area-y-3 hit-area-x-2">{SIGN_IN.label}</a>
      <a href={START.href} className="pt-btn-primary pt-site-start">{START.label}</a>
      <MobileMenu products={PRODUCTS} art={PRODUCT_ART} links={links} current={current} signIn={SIGN_IN} start={START} />
    </div>
  );
}
