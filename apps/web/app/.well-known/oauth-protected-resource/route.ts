import { PROTECTED_RESOURCE_METADATA } from '@/lib/agent-discovery';

export const dynamic = 'force-static';

export function GET() {
  return Response.json(PROTECTED_RESOURCE_METADATA, {
    headers: { 'cache-control': 'public, max-age=3600' },
  });
}
