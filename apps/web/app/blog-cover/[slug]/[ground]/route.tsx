import { getPost, posts } from '@/lib/blog-source';
import { blogCover } from '@/lib/blog-covers';
import { coverImage } from '@/lib/og-card';
import { notFound } from 'next/navigation';

// A post's cover (1200x630 PNG), drawn by the share-card renderer (lib/og-card.tsx coverImage): /blog-cover/<slug>/dark
// and /blog-cover/<slug>/light, one per site theme. The piece comes from lib/blog-covers.ts. Written at build
// for every published post; anything else, and everything while no post is published, is a 404.

export const runtime = 'nodejs';
export const dynamicParams = false;

const GROUNDS = ['dark', 'light'] as const;

export async function GET(_req: Request, { params }: { params: Promise<{ slug: string; ground: string }> }) {
  const { slug, ground } = await params;
  const post = getPost(slug);
  if (!post || !(GROUNDS as readonly string[]).includes(ground)) notFound();
  return coverImage({ art: blogCover(post).art, ground: ground as (typeof GROUNDS)[number] });
}

export function generateStaticParams() {
  return posts.flatMap((p) => GROUNDS.map((ground) => ({ slug: p.slug, ground })));
}
