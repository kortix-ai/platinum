import type { MetadataRoute } from 'next';
import { LASTMOD } from '@/lib/lastmod';
import { pageLastModified, routeLastModified } from '@/lib/docs-seo';
import { source } from '@/lib/source';
import { SITE_ORIGIN } from '@/lib/site';
import { posts } from '@/lib/blog-source';
import { blogSitemapEntries } from '@/lib/blog';
import { changelogUpdated } from '@/lib/changelog';

// Sitemap: landing + marketing pages at full weight, every docs page from the
// fumadocs source loader beneath. Docs URLs come from the same tree the
// sidebar renders, so a new doc is in the sitemap the moment it ships. The blog
// index and its posts follow, dated by each post.
export default function sitemap(): MetadataRoute.Sitemap {
  const base = SITE_ORIGIN;
  // lastModified: the page's source file's last commit (content/lastmod.json, written from git at build by
  // scripts/docs-lastmod.mjs), the date the docs page shows and puts in its TechArticle. Google uses <lastmod> only
  // when it is verifiably accurate, so a URL with no source file to date (the API reference pages, generated from
  // the live OpenAPI spec) or a build without git history leaves it out instead of claiming "now".
  const marketing: MetadataRoute.Sitemap = [
    { url: `${base}/`, lastModified: routeLastModified(LASTMOD, '/'), priority: 1, changeFrequency: 'weekly' },
    { url: `${base}/pricing`, lastModified: routeLastModified(LASTMOD, '/pricing'), priority: 0.8, changeFrequency: 'monthly' },
    { url: `${base}/contact`, lastModified: routeLastModified(LASTMOD, '/contact'), priority: 0.6, changeFrequency: 'monthly' },
    // dated by its newest entry, which is what changes the page
    { url: `${base}/changelog`, lastModified: changelogUpdated(), priority: 0.5, changeFrequency: 'weekly' },
    { url: `${base}/roadmap`, lastModified: routeLastModified(LASTMOD, '/roadmap'), priority: 0.5, changeFrequency: 'monthly' },
    { url: `${base}/design-system`, lastModified: routeLastModified(LASTMOD, '/design-system'), priority: 0.4, changeFrequency: 'monthly' },
    { url: `${base}/docs`, lastModified: routeLastModified(LASTMOD, '/docs'), priority: 0.9, changeFrequency: 'weekly' },
  ];
  const docs: MetadataRoute.Sitemap = source.getPages().map((page) => ({
    url: `${base}${page.url}`,
    lastModified: pageLastModified(LASTMOD, page),
    priority: 0.7,
    changeFrequency: 'weekly' as const,
  }));
  return [...marketing, ...docs, ...blogSitemapEntries(posts, base)];
}
