import { AGENT_LINK_HEADER, API_CATALOG } from '@/lib/agent-discovery';

export const dynamic = 'force-static';

export function GET() {
  return Response.json(API_CATALOG, {
    headers: {
      'content-type': 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"',
      'cache-control': 'public, max-age=3600',
      link: AGENT_LINK_HEADER,
    },
  });
}

export function HEAD() {
  return new Response(null, {
    headers: {
      'content-type': 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"',
      'cache-control': 'public, max-age=3600',
      link: AGENT_LINK_HEADER,
    },
  });
}
