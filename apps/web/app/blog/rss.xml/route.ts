// /blog/rss.xml: RSS 2.0 for the published posts, newest first. 404 while no post is published.
// Every published post, listed or not: the feed is for readers' software, so it carries the whole blog.
import { posts } from '@/lib/blog-source';
import { blogRssResponse } from '@/lib/blog';
import { SITE_ORIGIN } from '@/lib/site';

export const revalidate = false;

export function GET() {
  return blogRssResponse(posts, SITE_ORIGIN);
}
