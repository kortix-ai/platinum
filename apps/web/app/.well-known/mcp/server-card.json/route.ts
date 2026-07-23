import { MCP_SERVER_CARD } from '@/lib/agent-discovery';

export const dynamic = 'force-static';

export function GET() {
  return Response.json(MCP_SERVER_CARD, {
    headers: { 'cache-control': 'public, max-age=3600' },
  });
}
