// Raw markdown for a single page — the "View as Markdown" target, the source for
// the copy-for-LLM button, and every /docs/<path>.md twin (lib/api-proxy.ts
// rewrites those here, top-level guides included since 2026-11-19).
import { source } from '@/lib/source';
import { getLLMText, guideParams } from '@/lib/llms';
import { getPost, posts } from '@/lib/blog-source';
import { blogPostMarkdown } from '@/lib/blog';
import { notFound } from 'next/navigation';

export const revalidate = false;

// Every guide is written at build. A guide's text is its .md file on the build
// machine's disk (getText('raw')), and a Vercel function has no such file: on
// prod (2026-11-16) every /md/<guide> rendered at request time and came back as
// its 3-line header, 91-167 bytes, so "Copy for LLM" and "Open in Claude /
// ChatGPT" handed over no page at all. API pages read their bundled schema from
// memory and still render on request.
// A blog post's twin is /md/blog/<slug>, served at /blog/<slug>.md (lib/blog-routes.ts BLOG_MD_REWRITE). Its text
// is its .md file too, so it is written at build like a guide.
export function generateStaticParams() {
  return [...guideParams(source.getPages()), ...posts.map((p) => ({ slug: ['blog', p.slug] }))];
}

export async function GET(_req: Request, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await params;
  const page = source.getPage(slug);
  const post = !page && slug?.length === 2 && slug[0] === 'blog' ? getPost(slug[1]) : undefined;
  if (post) {
    const text = blogPostMarkdown(post, await post.entry.getText('raw'));
    return new Response(text, { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
  }
  if (!page) notFound();
  const text = await getLLMText(page);
  return new Response(text, { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
}
