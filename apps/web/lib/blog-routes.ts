// The blog's public paths, in one dependency-free module: next.config.ts imports the .md rewrite from here, and
// the pages, the feed, the sitemap and the llms files build their links from the same functions.

export const BLOG_PATH = '/blog';
export const BLOG_RSS_PATH = '/blog/rss.xml';

export const blogPostPath = (slug: string) => `${BLOG_PATH}/${slug}`;
/** A post's Markdown twin, like a guide's /docs/<path>.md: what answer engines and "copy for LLM" read. */
export const blogMarkdownPath = (slug: string) => `${BLOG_PATH}/${slug}.md`;
/** The generated Open Graph card (app/blog-og/[[...slug]]/route.tsx), the docs-og pattern. No slug: the index card. */
/** A post's generated cover (app/blog-cover/[slug]/[ground]/route.tsx), one per theme. */
export const blogCoverPath = (slug: string, ground: 'dark' | 'light') => `/blog-cover/${slug}/${ground}`;
export const blogOgPath = (slug?: string) => (slug ? `/blog-og/${slug}` : '/blog-og');

// /blog/<slug>.md is served by the /md route (app/md/[...slug]/route.ts), as a nested guide's .md is. Returned in
// next.config's rewrites array, so it runs after the filesystem and BEFORE dynamic routes: app/blog/[slug] never
// sees "<slug>.md" as a slug.
export const BLOG_MD_REWRITE = {
  source: '/blog/:slug([a-z0-9-]+)\\.md',
  destination: '/md/blog/:slug',
};
