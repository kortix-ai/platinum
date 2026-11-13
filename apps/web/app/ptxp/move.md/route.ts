// /ptxp/move.md — the move runbook (ptxp/prompts/move-work.md, `ptxp docs
// move`) for a coding agent that was handed an AGENT LINK: "Move this project
// to PTXP: https://www.platinum.dev/ptxp/move.md?k=ptxpl_…". proxy.ts lets the
// request through only with a valid link (or a signed-in caller of an org with
// PTXP); everyone else gets the site's 404. The runbook's install line names
// the link as PTXP_AGENT_LINK, filled in here so the agent can install ptxp
// with it. Private, never cached, never indexed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { linkToken } from '../../../lib/ptxp-access';

export const dynamic = 'force-dynamic';

const RUNBOOK = readFileSync(join(process.cwd(), '..', '..', 'ptxp', 'prompts', 'move-work.md'), 'utf8');

/** The runbook as this caller gets it: their link and this site's origin filled in. */
export function runbookFor(url: URL, headers: Headers): string {
  const link = linkToken(url, headers);
  // The runbook names production's canonical origin; each lane serves its own.
  let text = RUNBOOK.replaceAll('https://www.platinum.dev', url.origin);
  if (link) text = text.replaceAll('PTXP_AGENT_LINK', link);
  return text;
}

export function GET(req: Request) {
  return new Response(runbookFor(new URL(req.url), req.headers), {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-robots-tag': 'noindex, nofollow',
      'referrer-policy': 'no-referrer',
    },
  });
}
