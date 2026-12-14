// /blog/rss.xml: RSS 2.0 for the published posts, newest first. 404 while no post is published.
import { listedPosts as posts } from '@/lib/blog-source';
import { blogRssResponse } from '@/lib/blog';
import { SITE_ORIGIN } from '@/lib/site';

export const revalidate = false;

export function GET() {
  return blogRssResponse(posts, SITE_ORIGIN);
}
