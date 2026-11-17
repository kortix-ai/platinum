// Raw markdown for a single page — the "View as Markdown" target and the source
// for the copy-for-LLM button. Served under /md/* to avoid the /docs/*.md
// rewrite (which proxies to the control plane's raw repo files).
import { source } from '@/lib/source';
import { getLLMText, guideParams } from '@/lib/llms';
import { notFound } from 'next/navigation';

export const revalidate = false;

// Every guide is written at build. A guide's text is its .md file on the build
// machine's disk (getText('raw')), and a Vercel function has no such file: on
// prod (2026-11-16) every /md/<guide> rendered at request time and came back as
// its 3-line header, 91-167 bytes, so "Copy for LLM" and "Open in Claude /
// ChatGPT" handed over no page at all. API pages read their bundled schema from
// memory and still render on request.
export function generateStaticParams() {
  return guideParams(source.getPages());
}

export async function GET(_req: Request, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) notFound();
  const text = await getLLMText(page);
  return new Response(text, { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
}
