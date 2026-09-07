// /llms-full.txt — the entire documentation corpus as one markdown file, for
// pasting into a model's context or feeding a retrieval index.
import { source } from '@/lib/source';
import { getLLMText } from '@/lib/llms';
import { createLLMCorpusStream } from '@/lib/llm-corpus-stream';

export const revalidate = false;
// This corpus is larger than Vercel's static ISR artifact limit. Keep the
// endpoint dynamic so Next does not try to materialize/cache one giant body;
// the response is streamed below in page-sized chunks.
export const dynamic = 'force-dynamic';

export async function GET() {
  return new Response(createLLMCorpusStream(source.getPages(), getLLMText), {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
