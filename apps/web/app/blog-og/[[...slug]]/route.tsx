import { getPost, posts } from '@/lib/blog-source';
import { BLOG_TITLE, blogOgParams, formatDate } from '@/lib/blog';
import { clampText, ogImage } from '@/lib/og-card';
import { notFound } from 'next/navigation';

// Open Graph card (1200x630) for the blog, drawn by the site's one share layout (lib/og-card.tsx): /blog-og is the
// index card, /blog-og/<slug> one post's (its title, description, date and author). Written at build for every
// published post; anything else, and everything while no post is published, is a 404.

export const runtime = 'nodejs';
export const dynamicParams = false;

export async function GET(_req: Request, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug = [] } = await params;
  if (posts.length === 0 || slug.length > 1) notFound();
  const post = slug.length ? getPost(slug[0]) : undefined;
  if (slug.length && !post) notFound();

  return ogImage({
    section: 'Blog',
    eyebrow: post ? `${formatDate(post.date)} · ${post.author}` : `${posts.length} post${posts.length === 1 ? '' : 's'}`,
    title: clampText(post ? post.title : 'Notes from the team.', 90),
    line: clampText(post ? post.description : `${BLOG_TITLE}: how Platinum is built and run.`, 150),
  });
}

export function generateStaticParams() {
  return blogOgParams(posts);
}
