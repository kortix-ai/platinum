import { NextRequest, NextResponse } from 'next/server';
import {
  acceptsMarkdown,
  HOMEPAGE_MARKDOWN,
  HOMEPAGE_MARKDOWN_TOKENS,
} from '@/lib/agent-discovery';
import { isRickrolled, RICKROLL_URL } from '@/lib/claim-rickroll';
import { PTXP_PATHS } from '@/lib/ptxp-access';
import { ptxpGate } from '@/lib/ptxp-gate';

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (isRickrolled(pathname)) return NextResponse.redirect(RICKROLL_URL, 307);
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

export const config = {
  matcher: ['/', '/ptxp', '/ptxp/:path*', '/experience', '/experience/:path*', '/G4J42', '/0X4E'],
};
