// /ptxp/install.sh — the ptxp installer: `curl -fsSL https://platinum.dev/ptxp/install.sh | sh`.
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
      // Browsers and proxies revalidate after 5 minutes; the CDN keeps the
      // copy of this deploy (the next deploy replaces it).
      'cache-control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
      'content-disposition': 'inline; filename="install.sh"',
    },
  });
}
