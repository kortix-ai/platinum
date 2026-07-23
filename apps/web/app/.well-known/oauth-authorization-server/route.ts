import { API_ORIGIN } from '@/lib/site';

export const dynamic = 'force-dynamic';

export async function GET() {
  const response = await fetch(`${API_ORIGIN}/.well-known/oauth-authorization-server`, {
    cache: 'no-store',
  });
  return new Response(response.body, {
    status: response.status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'public, max-age=300',
      'access-control-allow-origin': '*',
    },
  });
}
