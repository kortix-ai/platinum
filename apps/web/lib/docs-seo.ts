// What search engines read off a docs page, as pure functions: the <title>, the last-modified date (one date for
// the sitemap's <lastmod>, the TechArticle's dateModified and the visible "Last updated" line) and the JSON-LD.
// The dates come from content/lastmod.json, which scripts/sync-docs.mjs writes from git at build time
// (scripts/docs-lastmod.mjs). Tested in test/docs-seo.test.ts without a build.
//
// Google's guidance this follows:
//   sitemaps     https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap
//   article      https://developers.google.com/search/docs/appearance/structured-data/article
//   breadcrumbs  https://developers.google.com/search/docs/appearance/structured-data/breadcrumb
//   title links  https://developers.google.com/search/docs/appearance/title-link
//   dates        https://developers.google.com/search/docs/appearance/publication-dates

/** content/lastmod.json: "docs/<file>" and marketing URL -> UTC ISO date. A path git could not date is absent. */
export type LastmodManifest = {
  state: string;
  sources: Record<string, string>;
  routes: Record<string, string>;
};

/** A fumadocs page, as far as these functions need it. `type` is the loader source: 'docs' or 'openapi'. */
export type DocsPageRef = { type?: string; path: string };

// Google truncates a title link to the device width, about 580 px on desktop: some 60 characters.
// A docs page's own words always come first; the brand suffix shrinks, then goes, to make room for them.
export const TITLE_MAX = 60;
export const TITLE_SUFFIXES = [' — Platinum Docs', ' — Platinum'] as const;

/** The <title> of a docs page: its own title, then the longest brand suffix that keeps it within 60 characters. */
export function docsTitle(pageTitle: string): string {
  for (const suffix of TITLE_SUFFIXES) {
    if ([...pageTitle].length + [...suffix].length <= TITLE_MAX) return pageTitle + suffix;
  }
  return pageTitle;
}

/** The repo file a docs page renders: docs/<path> for a markdown guide; none for a generated API page. */
export function docsSourcePath(page: DocsPageRef): string | undefined {
  return page.type === 'docs' ? `docs/${page.path}` : undefined;
}

/** A docs page's last-modified date: its source file's last commit. API reference pages have no source file. */
export function pageLastModified(manifest: LastmodManifest, page: DocsPageRef): string | undefined {
  const file = docsSourcePath(page);
  return file ? manifest.sources[file] : undefined;
}

/** A marketing URL's last-modified date (scripts/docs-lastmod.mjs ROUTE_SOURCES). */
export function routeLastModified(manifest: LastmodManifest, route: string): string | undefined {
  return manifest.routes[route];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-11-18T04:20:33Z" -> "Nov 18, 2026", in UTC like the ISO value, so the visible day matches the markup. */
export function formatUpdated(iso: string): string {
  const d = new Date(iso);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

export const ORGANIZATION = {
  '@type': 'Organization',
  name: 'Platinum',
  url: 'https://www.platinum.dev',
} as const;

export type Crumb = { name: string; url: string };
/** A fumadocs breadcrumb item (fumadocs-core/breadcrumb): a folder name, with a URL when the folder has a page. */
export type FolderCrumb = { name?: unknown; url?: string };

/**
 * The page's trail: Docs, each folder above it that has a page of its own (fumadocs' visible breadcrumb names),
 * then the page under its title. A folder without a page has no URL to give, and Google wants one on every
 * crumb but the last, so it is left out.
 */
export function docsBreadcrumbs(folders: FolderCrumb[], page: { url: string; title: string }): Crumb[] {
  const trail: Crumb[] = [{ name: 'Docs', url: '/docs' }];
  for (const f of folders) {
    if (typeof f.name !== 'string' || !f.name || !f.url) continue;
    if (f.url === '/docs' || f.url === page.url) continue;
    trail.push({ name: f.name, url: f.url });
  }
  trail.push({ name: page.title, url: page.url });
  return trail;
}

/**
 * The page's JSON-LD: one BreadcrumbList and one TechArticle, both from values the page shows (the H1, the
 * description under it, the "Last updated" date, the breadcrumb). No date when git could not give one.
 */
export function docsJsonLd(args: {
  origin: string;
  url: string;
  title: string;
  description?: string;
  dateModified?: string;
  crumbs: Crumb[];
}) {
  const abs = (path: string) => new URL(path, args.origin).toString();
  const article: Record<string, unknown> = {
    '@type': 'TechArticle',
    headline: args.title,
    ...(args.description ? { description: args.description } : {}),
    ...(args.dateModified ? { dateModified: args.dateModified } : {}),
    author: ORGANIZATION,
    publisher: ORGANIZATION,
    mainEntityOfPage: { '@type': 'WebPage', '@id': abs(args.url) },
  };
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: args.crumbs.map((c, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          name: c.name,
          item: abs(c.url),
        })),
      },
      article,
    ],
  };
}

/** JSON for a <script type="application/ld+json">, with "<" escaped so page text cannot close the tag. */
export function jsonLdScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
