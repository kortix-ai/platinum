import type { MetadataRoute } from 'next';
import { source } from '@/lib/source';
import { SITE_ORIGIN } from '@/lib/site';
import { ARTICLES } from './(site)/blog/articles';

// Sitemap: landing + marketing pages at full weight, every docs page from the
// fumadocs source loader beneath. Docs URLs come from the same tree the
// sidebar renders, so a new doc is in the sitemap the moment it ships.
export default function sitemap(): MetadataRoute.Sitemap {
  const base = SITE_ORIGIN;
  const marketing: MetadataRoute.Sitemap = [
    { url: `${base}/`, priority: 1, changeFrequency: 'weekly' },
    { url: `${base}/blog`, priority: 0.8, changeFrequency: 'weekly' },
    ...ARTICLES.map((a) => ({ url: `${base}/blog/${a.slug}`, priority: 0.6, changeFrequency: 'monthly' as const })),
    { url: `${base}/contact`, priority: 0.6, changeFrequency: 'monthly' },
    { url: `${base}/brand`, priority: 0.4, changeFrequency: 'yearly' },
    { url: `${base}/docs`, priority: 0.9, changeFrequency: 'weekly' },
  ];
  const docs: MetadataRoute.Sitemap = source.getPages().map((page) => ({
    url: `${base}${page.url}`,
    priority: 0.7,
    changeFrequency: 'weekly' as const,
  }));
  return [...marketing, ...docs];
}
