import { NextRequest, NextResponse } from 'next/server';
import {
  acceptsMarkdown,
  AGENT_LINK_HEADER,
  HOMEPAGE_MARKDOWN,
  HOMEPAGE_MARKDOWN_TOKENS,
} from '@/lib/agent-discovery';

export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname !== '/') return NextResponse.next();

  if (acceptsMarkdown(request.headers.get('accept'))) {
    return new Response(HOMEPAGE_MARKDOWN, {
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        'cache-control': 'public, max-age=0, must-revalidate',
        'x-markdown-tokens': String(HOMEPAGE_MARKDOWN_TOKENS),
        link: AGENT_LINK_HEADER,
        vary: 'Accept',
      },
    });
  }

  return NextResponse.next();
}

export const config = { matcher: '/' };
