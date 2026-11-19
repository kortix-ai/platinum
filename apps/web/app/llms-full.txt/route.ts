// /llms-full.txt — the entire documentation corpus as one markdown file, for
// pasting into a model's context or feeding a retrieval index.
import { source } from '@/lib/source';
import { getLLMCorpus } from '@/lib/llms';
import { AUTOMATION_MD } from '@/lib/agent-discovery';
import { posts } from '@/lib/blog-source';
import { blogPostMarkdown } from '@/lib/blog';

export const revalidate = false;

export async function GET() {
  const corpus = await getLLMCorpus(source.getPages());
  // Each published blog post after the docs, as its /blog/<slug>.md twin reads.
  const blog = await Promise.all(posts.map(async (p) => blogPostMarkdown(p, await p.entry.getText('raw'))));
  const parts = [AUTOMATION_MD, corpus, ...blog];
  return new Response(parts.join('\n\n---\n\n'), {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
