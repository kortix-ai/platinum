// /ptxp/docs/<slug> — one page of ../pages.ts. Private: proxy.ts.
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { page, SLUGS } from '../pages';
import { DocsView } from '../view';

export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return SLUGS.map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const doc = page((await params).slug);
  return { title: doc ? `${doc.title} · PTXP docs` : 'PTXP docs', robots: { index: false, follow: false } };
}

export default async function PtxpDocsPage({ params }: { params: Promise<{ slug: string }> }) {
  const doc = page((await params).slug);
  if (!doc) notFound();
  return <DocsView doc={doc} />;
}
