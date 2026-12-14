// The blog collection (source.config.ts `blog`: apps/web/blog/<slug>.md) as published posts. Front matter only:
// a post's compiled body loads on its own page (entry.load()). Everything that names the blog (the pages, the
// feed, sitemap.ts, the llms files, the site navigation) reads `posts` / `hasPosts` from here.
import { blog } from '@/.source/server';
import { publishedPosts } from '@/lib/blog';

export const posts = publishedPosts(blog);
export type Post = (typeof posts)[number];

/** True once a non-draft post exists: the switch for every blog link on the site. */
export const hasPosts = posts.length > 0;

/** The posts /blog, the feed and the newer/older links show: unlisted ones keep their page and sitemap row only. */
export const listedPosts = posts.filter((p) => !p.unlisted);

export const getPost = (slug: string | undefined): Post | undefined => posts.find((p) => p.slug === slug);
