// Preview-token extraction for the edge proxy. Kept in its own module so the
// header-precedence contract is unit-testable without booting Bun.serve + the
// DB connection that src/server.ts opens on import.
//
// Accepted forms, all carrying the same HMAC token, same verify path:
//   ?t=<token>                    query  — what platinum mints into expose URLs
//   x-pt-token: <token>           header — platinum SDK / dashboard
//   x-pt-preview-token: <token>   header — platinum's preview header
//   x-daytona-preview-token: <token>  header — what the Daytona SDKs send with
//                                 the token our Daytona-compat getPreviewLink
//                                 returns (compat/daytona/router.ts)
//
// `?t=` is highest precedence; `x-pt-preview-token` is the preferred header for
// callers that must carry the token out-of-band (can't append it to the URL).
//
// The Daytona header was dropped in #78, a rename with no security reason
// behind it, while Platinum shipped no Daytona surface. It now does, and a
// Daytona SDK client of a private preview was refused like one with no token
// at all (giga compat.daytona_preview_token, 2026-10-16). It is the same token
// on the same verify path, only another carrier, so it is read last.
export function extractPreviewToken(headers: Headers, url: URL): string | null {
  return url.searchParams.get('t')
    ?? headers.get('x-pt-token')
    ?? headers.get('x-pt-preview-token')
    ?? headers.get('x-daytona-preview-token');
}

// The one HMAC verifier for preview tokens. The edge runs it on every private
// preview request; the CP runs it too, before it answers a private port's
// WebSocket upgrade, so a missing or bad token is a clean 404 instead of a 101
// followed by close 1011 (giga network.edge_websocket, 2026-10-16). One module
// for both sides, so the two cannot drift. Token: base64url(payload).base64url(hmac),
// payload {s: sandboxId, p: port, g: generation, x: expiresAtUnix} (apps/api/src/hmac.ts).
export async function verifyPreviewToken(
  token: string, secret: string, sandboxId: string, port: number, expectGeneration = 0,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const fromB64u = (v: string) => {
    v = v.replace(/-/g, '+').replace(/_/g, '/'); while (v.length % 4) v += '=';
    const raw = atob(v); const u = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i); return u;
  };
  try {
    const payloadBytes = fromB64u(parts[0]);
    const sigBytes = fromB64u(parts[1]);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('HMAC', key, sigBytes, payloadBytes))) return false;
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (payload.s !== sandboxId) return false;
    if (payload.p !== port) return false;
    // Generation gate: bumped on revoke. Old tokens carry a stale g (or omit it = 0).
    if ((payload.g ?? 0) !== expectGeneration) return false;
    if (payload.x < nowSec) return false;
    return true;
  } catch { return false; }
}
