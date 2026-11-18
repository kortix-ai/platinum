import type { MetadataRoute } from 'next';
import { source } from '@/lib/source';
import { SITE_ORIGIN } from '@/lib/site';
import { posts } from '@/lib/blog-source';
import { blogSitemapEntries } from '@/lib/blog';

// Sitemap: landing + marketing pages at full weight, every docs page from the
// fumadocs source loader beneath. Docs URLs come from the same tree the
// sidebar renders, so a new doc is in the sitemap the moment it ships. The blog
// index and its posts follow, once a post is published (none until then).
export default function sitemap(): MetadataRoute.Sitemap {
  const base = SITE_ORIGIN;
  const marketing: MetadataRoute.Sitemap = [
    { url: `${base}/`, priority: 1, changeFrequency: 'weekly' },
    { url: `${base}/contact`, priority: 0.6, changeFrequency: 'monthly' },
    { url: `${base}/design-system`, priority: 0.4, changeFrequency: 'monthly' },
    { url: `${base}/docs`, priority: 0.9, changeFrequency: 'weekly' },
  ];
  const docs: MetadataRoute.Sitemap = source.getPages().map((page) => ({
    url: `${base}${page.url}`,
    priority: 0.7,
    changeFrequency: 'weekly' as const,
  }));
  return [...marketing, ...docs, ...blogSitemapEntries(posts, base)];
}
