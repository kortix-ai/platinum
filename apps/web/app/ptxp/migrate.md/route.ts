// /ptxp/migrate.md — the migration prompt. The whole onboarding is one sentence
// pasted into the user's coding agent: "Set me up on PTXP: follow
// https://www.platinum.dev/ptxp/migrate.md". Served verbatim from the repo's
// ptxp/prompts/migrate.md (the same text the binary embeds for `ptxp migrate`),
// read once at prerender like ../install.sh/route.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const dynamic = 'force-static';
export const revalidate = false;

const PROMPT = readFileSync(join(process.cwd(), '..', '..', 'ptxp', 'prompts', 'migrate.md'), 'utf8');

export function GET() {
  return new Response(PROMPT, {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      // PRIVATE (proxy.ts, lib/ptxp-access.ts): never in a shared cache.
      'cache-control': 'private, no-store',
    },
  });
}
