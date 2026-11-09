// /llms-full.txt — the entire documentation corpus as one markdown file, for
// pasting into a model's context or feeding a retrieval index.
import { source } from '@/lib/source';
import { getLLMCorpus } from '@/lib/llms';
import { AUTOMATION_MD } from '@/lib/agent-discovery';

export const revalidate = false;

export async function GET() {
  const corpus = await getLLMCorpus(source.getPages());
  return new Response(`${AUTOMATION_MD}\n\n---\n\n${corpus}`, {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
