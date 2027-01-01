import { NextRequest, NextResponse, type NextFetchEvent } from 'next/server';
import {
  acceptsMarkdown,
  HOMEPAGE_MARKDOWN,
  HOMEPAGE_MARKDOWN_TOKENS,
} from '@/lib/agent-discovery';
import { PTXP_PATHS } from '@/lib/ptxp-access';
import { ptxpGate } from '@/lib/ptxp-gate';
import { isApiProxyPath } from '@/lib/api-proxy';
import { API_ORIGIN } from '@/lib/site';
import { RecentUserAgents } from '@/lib/user-agent-observation';
import { REF_COOKIE, referralDecision } from '@/lib/referral';

const recentUserAgents = new RecentUserAgents();

export async function proxy(request: NextRequest, event: NextFetchEvent) {
  const { pathname } = request.nextUrl;
  const userAgent = request.headers.get('user-agent');
  if (userAgent !== null && !isApiProxyPath(pathname) && recentUserAgents.claim(userAgent)) {
    // Keep collection alive after the response without holding up routing or
    // forwarding any request context beyond the original, unparsed header.
    event.waitUntil(
      fetch(`${API_ORIGIN}/telemetry/user-agent`, {
        method: 'POST',
        headers: { 'user-agent': userAgent },
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      }).then((response) => {
        if (response.status !== 204) recentUserAgents.forget(userAgent);
      }).catch(() => {
        // Retry on a later request after failure, but never hold up access.
        recentUserAgents.forget(userAgent);
      }),
    );
  }
  // A referral link (lib/referral.ts): /r/CODE → /?r=CODE, and ?r=CODE on any
  // page sets the first-touch pt_ref cookie and redirects to the URL without it.
  // API rewrites never carry one.
  if (!isApiProxyPath(pathname)) {
    const ref = referralDecision(request.nextUrl, request.cookies.get(REF_COOKIE)?.value, request.method);
    if (ref.kind === 'redirect') {
      const res = NextResponse.redirect(new URL(ref.location, request.url), 307);
      res.headers.set('cache-control', 'no-store');
      for (const { name, value, ...opts } of ref.cookies) res.cookies.set(name, value, opts);
      return res;
    }
  }
  // PTXP is private (lib/ptxp-access.ts): 404 unless the caller's org has it.
  if (PTXP_PATHS.test(pathname)) return ptxpGate(request);
  if (pathname !== '/') return NextResponse.next();

  if (acceptsMarkdown(request.headers.get('accept'))) {
    return new Response(HOMEPAGE_MARKDOWN, {
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        'cache-control': 'public, max-age=0, must-revalidate',
        'x-markdown-tokens': String(HOMEPAGE_MARKDOWN_TOKENS),
        vary: 'Accept',
      },
    });
  }

  return NextResponse.next();
}

// Include pages, public resources, RSC/prefetch and unknown paths regardless of
// extension or client type. Only framework bundles and image optimization are
// excluded to avoid a telemetry POST per framework asset. Control-plane
// rewrites are observed by the API instead, without a second web report.
export const config = { matcher: '/((?!_next/static(?:/|$)|_next/image(?:/|$)).*)' };
