// Database-isolated host edges receive signed route hints from the CP. They
// cannot poll token_revocations, so the gateway enforces revocation before
// forwarding HTTP or a WebSocket upgrade. HMAC verification stays at the edge;
// this is an additional deny-list check, not a second verifier.
import { sql } from './db/client';
import { extractPreviewToken } from '../../edge/src/previewToken';

export async function previewRevocationDenial(req: Request, isPublic: boolean): Promise<Response | null> {
  if (isPublic) return null;
  const token = extractPreviewToken(req.headers, new URL(req.url));
  if (!token) return null; // The edge rejects missing/invalid signatures.
  const denied = (status: number, verdict: string) => new Response('Preview access denied', {
    status, headers: { 'x-pt-edge-verdict': verdict, 'cache-control': 'no-store' },
  });
  if (token.length > 8192) return denied(404, 'bad-token');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = sql`SELECT true AS revoked FROM token_revocations WHERE token = ${token} LIMIT 1`;
    const rows = await Promise.race([
      query,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('preview revocation lookup timed out'));
          try { void Promise.resolve(query.cancel?.()).catch(() => {}); } catch {}
        }, 2000);
      }),
    ]);
    return rows.some((row: any) => row.revoked === true) ? denied(404, 'bad-token') : null;
  } catch {
    // Never turn an unavailable revocation catalogue into authorized traffic.
    return denied(503, 'revocation-unavailable');
  } finally {
    clearTimeout(timer);
  }
}
