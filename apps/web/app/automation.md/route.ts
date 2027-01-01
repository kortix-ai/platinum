import { AUTOMATION_MD } from '@/lib/agent-discovery';

export const dynamic = 'force-static';

export function GET() {
  return new Response(AUTOMATION_MD, {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    },
  });
}
