import { notFound } from 'next/navigation';
import { ogImage } from '@/lib/og-card';
import { OG_HEADLINE, OG_PRODUCTS, OG_SUBLINE } from '@/lib/og-copy';

// The site's share images, drawn by lib/og-card.tsx and written at build:
//   /og            the master cover: the lockup, the master headline and line, the scale piece
//   /og/<product>  one cover per product: the product lockup, the product's one-liner and its piece
// The root layout's openGraph/twitter metadata points at /og; /aec-cover.png is the same image as a file.

export const runtime = 'nodejs';
export const dynamicParams = false;

export async function GET(_req: Request, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug = [] } = await params;
  if (slug.length === 0) return ogImage({ title: OG_HEADLINE, line: OG_SUBLINE, art: 'scale' });
  const product = slug.length === 1 ? OG_PRODUCTS.find((p) => p.slug === slug[0]) : undefined;
  if (!product) notFound();
  return ogImage({ section: product.name, title: product.line, art: product.art });
}

export function generateStaticParams() {
  return [{ slug: [] }, ...OG_PRODUCTS.map((p) => ({ slug: [p.slug] }))];
}
