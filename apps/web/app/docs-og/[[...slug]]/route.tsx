import { source } from '@/lib/source';
import { clampText, ogImage } from '@/lib/og-card';
import { notFound } from 'next/navigation';

// Per-page Open Graph image (1200x630) for the docs. One handler serves every docs page, guides and the
// OpenAPI-derived /docs/api/* virtual pages alike, keyed by the same slug array fumadocs uses everywhere else. The
// layout is the site's one share card (lib/og-card.tsx): the "Docs" lockup, the page title, its description.

export const runtime = 'nodejs';

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug?: string[] }> },
) {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) notFound();

  const data = page.data as { title?: string; description?: string };
  return ogImage({
    section: 'Docs',
    eyebrow: slug?.[0] === 'api' ? 'API reference' : undefined,
    title: clampText(data.title?.trim() || (slug ?? []).join('/') || 'Documentation', 80),
    line: data.description ? clampText(data.description, 150) : undefined,
  });
}

export function generateStaticParams() {
  return source.generateParams();
}
