// /ptxp/install.sh — the ptxp installer. PRIVATE: proxy.ts answers 404 unless
// the caller's org has PTXP (lib/ptxp-access.ts), so it is fetched with the
// caller's key: `curl -fsSL -H "Authorization: Bearer $PLATINUM_API_KEY" …`.
// Served verbatim from the repo's ptxp/install.sh, read once when the route is
// prerendered (force-static), so the script in git is the script users run and
// a deploy is what changes it. The build runs in apps/web with the whole repo
// checked out (the docs sync reads ../../docs the same way).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const dynamic = 'force-static';
export const revalidate = false;

const INSTALL_SH = readFileSync(join(process.cwd(), '..', '..', 'ptxp', 'install.sh'), 'utf8');

export function GET() {
  return new Response(INSTALL_SH, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      // Per caller (proxy.ts decides who may have it): never in a shared cache.
      'cache-control': 'private, no-store',
      'content-disposition': 'inline; filename="install.sh"',
    },
  });
}
