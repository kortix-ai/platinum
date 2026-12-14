// The blog's logic, free of the build: which posts are published, and everything the site says about them
// (page metadata, JSON-LD, the RSS feed, sitemap rows, llms.txt lines, the Markdown twin). The collection itself is
// read in lib/blog-source.ts; this file takes the posts as an argument so test/blog.test.ts can drive it.
//
// The rule that runs through all of it: no published post, no blog. /blog, the feed and the cards answer 404, and
// the sitemap, the llms files and the site navigation name nothing. A draft is never published.
import type { Metadata, MetadataRoute } from 'next';
import { notFound } from 'next/navigation';
import { BLOG_SLUG, type BlogFrontmatter } from './blog-schema';
import { BLOG_PATH, BLOG_RSS_PATH, blogMarkdownPath, blogOgPath, blogPostPath } from './blog-routes';

export const BLOG_TITLE = 'Platinum Blog';
export const BLOG_DESCRIPTION =
  'Engineering notes from the team that builds Platinum, the sandbox cloud for AI agents.';
const OG = { width: 1200, height: 630 } as const;

/** What a collection entry carries: its validated front matter and the file it came from. */
export type BlogEntryLike = BlogFrontmatter & { info: { path: string } };

export type BlogPost<E extends BlogEntryLike = BlogEntryLike> = BlogFrontmatter & {
  slug: string;
  /** Site path, /blog/<slug>. */
  url: string;
  entry: E;
};

/** The published posts, newest first: drafts left out, each slug taken from its file name. */
export function publishedPosts<E extends BlogEntryLike>(entries: readonly E[]): BlogPost<E>[] {
  const posts = entries.map((entry) => {
    const file = entry.info.path.replaceAll('\\', '/');
    const slug = file.replace(/\.md$/, '');
    if (!BLOG_SLUG.test(slug)) {
      throw new Error(`blog: "${file}" is not a post file name: use apps/web/blog/<slug>.md, slug = lowercase words joined by "-"`);
    }
    const meta: BlogFrontmatter = {
      title: entry.title, description: entry.description, date: entry.date, updated: entry.updated, author: entry.author, tags: entry.tags,
      image: entry.image, imageAlt: entry.imageAlt, cover: entry.cover, draft: entry.draft === true, unlisted: entry.unlisted === true,
    };
    return { ...meta, slug, url: blogPostPath(slug), entry };
  });
  return posts
    .filter((p) => !p.draft)
    .sort((a, b) => (a.date === b.date ? a.title.localeCompare(b.title) : a.date < b.date ? 1 : -1));
}

/** The index and the feed exist only while a post does: otherwise the 404 page. */
export function requirePosts<P>(posts: readonly P[]): readonly P[] {
  if (posts.length === 0) notFound();
  return posts;
}

/** The day the post last changed: its `updated` day, else its publication day. */
export const lastModified = (post: Pick<BlogFrontmatter, 'date' | 'updated'>) => post.updated ?? post.date;

/** The "Updated" day a post shows beside its date: only a refresh later than the publication day. */
export const shownUpdate = (post: Pick<BlogFrontmatter, 'date' | 'updated'>) =>
  post.updated && post.updated > post.date ? post.updated : undefined;

/** Static params for /blog/[slug] (with dynamicParams = false, no post = every slug is 404). */
export const blogParams = (posts: readonly BlogPost[]) => posts.map((p) => ({ slug: p.slug }));

/** Static params for the cards: the index card plus one per post, or none at all. */
export const blogOgParams = (posts: readonly BlogPost[]) =>
  posts.length === 0 ? [] : [{ slug: [] as string[] }, ...posts.map((p) => ({ slug: [p.slug] }))];

/** "Nov 18, 2026" for a YYYY-MM-DD day, read in UTC so no time zone moves it a day. */
export function formatDate(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** Minutes to read at 230 words a minute, front matter left out; at least 1. */
export function readingMinutes(markdown: string): number {
  const words = stripFrontmatter(markdown).split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
  return Math.max(1, Math.round(words / 230));
}

const stripFrontmatter = (raw: string) => raw.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n/, '');

const abs = (origin: string, path: string) => `${origin}${path}`;

export function blogIndexMetadata(origin: string): Metadata {
  const canonical = abs(origin, BLOG_PATH);
  const image = { url: blogOgPath(), ...OG, alt: BLOG_TITLE };
  return {
    title: 'Blog',   // layout.tsx template: "Blog — Platinum"
    description: BLOG_DESCRIPTION,
    alternates: { canonical, types: { 'application/rss+xml': [{ url: BLOG_RSS_PATH, title: BLOG_TITLE }] } },
    openGraph: { type: 'website', siteName: 'Platinum', title: BLOG_TITLE, description: BLOG_DESCRIPTION, url: canonical, images: [image] },
    twitter: { card: 'summary_large_image', title: BLOG_TITLE, description: BLOG_DESCRIPTION, images: [image.url] },
  };
}

export function blogPostMetadata(post: BlogPost, origin: string): Metadata {
  const canonical = abs(origin, post.url);
  const title = `${post.title} — ${BLOG_TITLE}`;
  const image = { url: blogOgPath(post.slug), ...OG, alt: post.title };
  return {
    title: { absolute: title },   // the layout template would add a second "— Platinum"
    description: post.description,
    authors: [{ name: post.author }],
    keywords: post.tags,
    alternates: {
      canonical,
      types: {
        'application/rss+xml': [{ url: BLOG_RSS_PATH, title: BLOG_TITLE }],
        'text/markdown': [{ url: blogMarkdownPath(post.slug), title: `${post.title} (Markdown)` }],
      },
    },
    openGraph: {
      type: 'article',
      siteName: 'Platinum',
      title,
      description: post.description,
      url: canonical,
      publishedTime: post.date,
      modifiedTime: lastModified(post),
      authors: [post.author],
      tags: post.tags,
      images: [image],
    },
    twitter: { card: 'summary_large_image', title, description: post.description, images: [image.url] },
  };
}

const ORG = (origin: string) => ({
  '@type': 'Organization',
  '@id': `${origin}/#org`,
  name: 'Platinum',
  url: origin,
  logo: { '@type': 'ImageObject', url: `${origin}/brand/platinum-app-icon-dark-512.png`, width: 512, height: 512 },
});

/** schema.org BlogPosting for one post: what search engines and answer engines read as the article's facts. */
export function blogPostJsonLd(post: BlogPost, origin: string) {
  const url = abs(origin, post.url);
  return {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    '@id': `${url}#article`,
    headline: post.title,
    description: post.description,
    datePublished: post.date,
    dateModified: lastModified(post),
    author: { '@type': 'Person', name: post.author },
    publisher: ORG(origin),
    mainEntityOfPage: { '@type': 'WebPage', '@id': url },
    url,
    image: abs(origin, post.image ?? blogOgPath(post.slug)),
    keywords: post.tags.join(', '),
    inLanguage: 'en',
    isPartOf: { '@type': 'Blog', '@id': `${abs(origin, BLOG_PATH)}#blog`, name: BLOG_TITLE },
  };
}

/** schema.org Blog for the index, listing every post. */
export function blogIndexJsonLd(posts: readonly BlogPost[], origin: string) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Blog',
    '@id': `${abs(origin, BLOG_PATH)}#blog`,
    name: BLOG_TITLE,
    description: BLOG_DESCRIPTION,
    url: abs(origin, BLOG_PATH),
    publisher: ORG(origin),
    blogPost: posts.map((p) => ({
      '@type': 'BlogPosting',
      headline: p.title,
      url: abs(origin, p.url),
      datePublished: p.date,
      author: { '@type': 'Person', name: p.author },
    })),
  };
}

/** JSON for a <script type="application/ld+json">, with "<" escaped so no string can close the tag. */
export const jsonLdScript = (data: unknown) => JSON.stringify(data).replace(/</g, '\\u003c');

/** Sitemap rows: the index and every post, or nothing. */
export function blogSitemapEntries(posts: readonly BlogPost[], origin: string): MetadataRoute.Sitemap {
  if (posts.length === 0) return [];
  return [
    { url: abs(origin, BLOG_PATH), lastModified: posts.map(lastModified).sort().at(-1), priority: 0.6, changeFrequency: 'weekly' },
    ...posts.map((p) => ({ url: abs(origin, p.url), lastModified: lastModified(p), priority: 0.6, changeFrequency: 'monthly' as const })),
  ];
}

/** The llms.txt section: a "## Blog" heading and one line per post, or nothing. */
export function blogLlmsLines(posts: readonly BlogPost[], origin: string): string[] {
  if (posts.length === 0) return [];
  return ['', '## Blog', '', ...posts.map((p) => `- [${p.title}](${abs(origin, p.url)}) — ${p.date}: ${p.description}`)];
}

/** A post as Markdown: the docs' /md header (title, description, URL), its byline, then the file without front matter. */
export function blogPostMarkdown(post: BlogPost, raw: string): string {
  const tags = post.tags.length ? ` · ${post.tags.join(', ')}` : '';
  const body = stripFrontmatter(raw).trimStart();
  const updated = shownUpdate(post) ? `, updated ${post.updated}` : '';
  return `# ${post.title}\n${post.description}\nURL: ${post.url}\nPublished ${post.date}${updated} by ${post.author}${tags}\n\n${body}`;
}

const xml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const rfc822 = (day: string) => new Date(`${day}T00:00:00Z`).toUTCString();

/** The RSS 2.0 feed. lastBuildDate is the newest post's day, so the feed changes only when a post does. */
export function blogRss(posts: readonly BlogPost[], origin: string): string {
  const items = posts.map((p) => {
    const url = abs(origin, p.url);
    return [
      '    <item>',
      `      <title>${xml(p.title)}</title>`,
      `      <link>${xml(url)}</link>`,
      `      <guid isPermaLink="true">${xml(url)}</guid>`,
      `      <pubDate>${rfc822(p.date)}</pubDate>`,
      `      <dc:creator>${xml(p.author)}</dc:creator>`,
      ...p.tags.map((t) => `      <category>${xml(t)}</category>`),
      `      <description>${xml(p.description)}</description>`,
      '    </item>',
    ].join('\n');
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '  <channel>',
    `    <title>${BLOG_TITLE}</title>`,
    `    <link>${abs(origin, BLOG_PATH)}</link>`,
    `    <description>${xml(BLOG_DESCRIPTION)}</description>`,
    '    <language>en</language>',
    ...(posts.length ? [`    <lastBuildDate>${rfc822(posts[0].date)}</lastBuildDate>`] : []),
    `    <atom:link href="${abs(origin, BLOG_RSS_PATH)}" rel="self" type="application/rss+xml"/>`,
    ...items,
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
}

/** GET /blog/rss.xml: the feed, or 404 while no post is published. */
export function blogRssResponse(posts: readonly BlogPost[], origin: string): Response {
  if (posts.length === 0) return new Response('Not found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  return new Response(blogRss(posts, origin), { headers: { 'content-type': 'application/rss+xml; charset=utf-8' } });
}
