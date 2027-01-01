// The site's navigation in one place: the header (app/_site/site-header.tsx), its phone menu and the footer
// (app/_site/site-footer.tsx) all read these lists, so a link is added or renamed once. Every page on the Site
// surface except the landing ("/", which keeps its own tab bar) wears that header and footer.
//
// The Blog link is gated on a published post (lib/blog-source.ts `hasPosts`): no published post, no blog link.
import { OG_PRODUCTS, type OgArt } from './og-copy';

export type NavLink = { id: string; label: string; href: string };
export type ProductLink = NavLink & { line: string; art: OgArt };

/**
 * The five products in brand order, with the one-liner and voxel piece their share card uses.
 * Each links to its docs page; Runners has none yet, so it opens the dashboard's Runners section.
 */
const PRODUCT_HREF: Record<(typeof OG_PRODUCTS)[number]['slug'], string> = {
  sandboxes: '/docs/sandboxes',
  volumes: '/docs/volumes',
  runners: '/dashboard#runners',
  inference: '/docs/inference',
  browsers: '/docs/browsers',
};
export const PRODUCTS: readonly ProductLink[] = OG_PRODUCTS.map((p) => ({
  id: p.slug, label: p.name, href: PRODUCT_HREF[p.slug], line: p.line, art: p.art,
}));

export const SIGN_IN: NavLink = { id: 'sign-in', label: 'Sign in', href: '/dashboard#login' };
export const START: NavLink = { id: 'start', label: 'Start building', href: '/dashboard#signup' };

export const CHANGELOG_PATH = '/changelog';

/** The Products panel's "Start here" column: where a new reader goes first. */
export const START_HERE: readonly (NavLink & { line: string })[] = [
  { id: 'quickstart', label: 'Quickstart', href: '/docs', line: 'Create your first sandbox' },
  { id: 'pricing', label: 'Pricing', href: '/pricing', line: 'Published rates, billed per second' },
  { id: 'changelog', label: 'Changelog', href: '/changelog', line: 'What shipped, week by week' },
];
/** The live status page, served by the API through the same-origin proxy (lib/api-proxy.ts `/status`). */
export const STATUS_PATH = '/status';

/**
 * The phone navigation switch (KRTX-5867), off by default. On: Star on GitHub shows at every width in the site header,
 * and below 1024 px "/" wears the site header's logo, star and Menu sheet instead of its section tabs. Set
 * NEXT_PUBLIC_SITE_PHONE_NAV=1 in the lane's Vercel environment; the web build reads it, so it takes the next build.
 */
export const phoneNav = () => process.env.NEXT_PUBLIC_SITE_PHONE_NAV === '1';

/** The header links after Products, in order. */
export function headerLinks(blog: boolean): NavLink[] {
  return [
    { id: 'pricing', label: 'Pricing', href: '/pricing' },
    { id: 'docs', label: 'Docs', href: '/docs' },
    ...(blog ? [{ id: 'blog', label: 'Blog', href: '/blog' }] : []),
    { id: 'changelog', label: 'Changelog', href: CHANGELOG_PATH },
    { id: 'contact', label: 'Contact', href: '/contact' },
  ];
}

export type FooterColumn = { id: string; label: string; links: NavLink[] };

export function footerColumns(blog: boolean): FooterColumn[] {
  return [
    { id: 'products', label: 'Products', links: PRODUCTS.map(({ id, label, href }) => ({ id, label, href })) },
    {
      id: 'resources',
      label: 'Resources',
      links: [
        { id: 'docs', label: 'Docs', href: '/docs' },
        ...(blog ? [{ id: 'blog', label: 'Blog', href: '/blog' }] : []),
        { id: 'changelog', label: 'Changelog', href: CHANGELOG_PATH },
        { id: 'design-system', label: 'Design system', href: '/design-system' },
      ],
    },
    {
      // The comparison pages and the rival-alternatives posts: linked from every site page (and the landing), so
      // search engines and AI crawlers reach them in one hop from anywhere on platinum.dev.
      id: 'compare',
      label: 'Compare',
      links: [
        { id: 'compare-all', label: 'Sandboxes compared', href: '/docs/compare/agent-sandboxes' },
        { id: 'compare-e2b', label: 'E2B alternative', href: '/docs/compare/e2b-alternative' },
        { id: 'compare-daytona', label: 'Daytona alternative', href: '/docs/compare/daytona-alternative' },
        { id: 'compare-modal', label: 'Modal alternative', href: '/docs/compare/modal-alternative' },
        ...(blog
          ? [
              { id: 'compare-cloudflare', label: 'Cloudflare Sandbox alternatives', href: '/blog/cloudflare-sandbox-alternatives' },
              { id: 'compare-runloop', label: 'Runloop alternatives', href: '/blog/runloop-alternatives' },
              { id: 'compare-fly', label: 'Fly Machines alternatives', href: '/blog/fly-machines-alternatives' },
              { id: 'compare-railway', label: 'Railway Sandbox alternatives', href: '/blog/railway-sandboxes-alternatives' },
            ]
          : []),
      ],
    },
    {
      id: 'company',
      label: 'Company',
      links: [
        { id: 'contact', label: 'Contact', href: '/contact' },
        { id: 'status', label: 'Status', href: STATUS_PATH },
        { id: 'kortix', label: 'Kortix', href: 'https://kortix.com/?utm_source=platinum.dev&utm_medium=referral&utm_campaign=site_footer' },
      ],
    },
    {
      id: 'legal',
      label: 'Legal',
      links: [
        { id: 'privacy', label: 'Privacy policy', href: '/privacy' },
        { id: 'terms', label: 'Terms of service', href: '/terms' },
        { id: 'subprocessors', label: 'Subprocessors', href: '/subprocessors' },
      ],
    },
  ];
}

/** Which header item a page marks as current: the first path segment, so /blog/<slug> marks Blog. */
export type SiteSection = 'blog' | 'changelog' | 'contact' | 'docs' | 'pricing' | 'products' | 'none';
