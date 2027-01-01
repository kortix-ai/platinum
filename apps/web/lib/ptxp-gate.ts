// proxy.ts's PTXP branch (lib/ptxp-access.ts says who may see PTXP).
import { NextRequest, NextResponse } from 'next/server';
import { LINK_PATHS, linkAccess, linkToken, PTXP_PRIVATE_HEADERS, ptxpAccess, type Fetch } from './ptxp-access';

/** Not a page anywhere: rewriting to it answers the site's own 404, as for any unknown path. */
export const MISSING_PATH = '/__not-found';

/**
 * PTXP pages and routes: for an org with PTXP they run as they are, private
 * and unindexed; for everyone else they are an unknown path. /experience was
 * PTXP's old address and is gated the same way.
 */
export async function ptxpGate(request: NextRequest, fetchImpl?: Fetch): Promise<NextResponse> {
  const { pathname } = request.nextUrl;
  // An agent link opens the runbook, the installer and the downloads only.
  const link = LINK_PATHS.test(pathname) ? linkToken(request.nextUrl, request.headers) : null;
  const byLink = link !== null && (await linkAccess(link, { fetch: fetchImpl }));
  if (!byLink && !(await ptxpAccess(request.headers, { fetch: fetchImpl }))) {
    return NextResponse.rewrite(new URL(MISSING_PATH, request.url));
  }
  const res = /^\/experience(?:\/|$)/.test(pathname)
    ? NextResponse.redirect(new URL('/ptxp/app', request.url), 307)
    : NextResponse.next();
  for (const [k, v] of PTXP_PRIVATE_HEADERS) res.headers.set(k, v);
  // A page opened by link never sends it on (no link on it leads off-site anyway).
  if (byLink) res.headers.set('referrer-policy', 'no-referrer');
  return res;
}
