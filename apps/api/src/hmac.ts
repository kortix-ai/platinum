// HMAC token mint + verify for shareable public links.
// Token format: base64url(payload).base64url(hmac)
// Payload (compact JSON): {s: sandboxId, p: port, x: expiresAtUnix}

import { resolvePreviewSecret } from './bootSecrets';

// Fails CLOSED like the edge: unset or the published default leaves SECRET
// null (no private preview token is minted or verifies) except on a local
// dev/test process; PT_PRODUCTION=1 refuses to start instead.
const SECRET = resolvePreviewSecret().secret;
if (!SECRET) console.warn('[hmac] EDGE_HMAC_SECRET is unset or the published default: private preview tokens are DISABLED until a real secret matching the edge is set (local dev: `bun run dev`)');

function b64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function hmac(payloadBytes: Uint8Array): Promise<Uint8Array> {
  if (!SECRET) throw new Error('private preview tokens are disabled: EDGE_HMAC_SECRET is unset or the published default — set a real secret matching the edge');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const sig = await crypto.subtle.sign('HMAC', key, new Uint8Array(payloadBytes));
  return new Uint8Array(sig);
}

// Mint includes a per-(sandbox,port) generation `g` that the CP bumps every
// time the user revokes the port. Verifiers compare against the current
// generation; an old token whose port was revoked + re-exposed has a stale g
// and 401s. Without this, a leaked URL stayed valid forever once the port
// was re-exposed at any future point.
/** The preview-token secret, for the CP's pre-upgrade check of a private port's
 *  WebSocket; null when private tokens are disabled (every one is refused). */
export function previewTokenSecret(): string | null { return SECRET; }

export async function mintHmacToken(sandboxId: string, port: number, ttlSeconds: number, generation: number = 0): Promise<string> {
  const payload = { s: sandboxId, p: port, g: generation, x: Math.floor(Date.now() / 1000) + ttlSeconds };
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const sig = await hmac(payloadBytes);
  return `${b64url(payloadBytes)}.${b64url(sig)}`;
}

// Token verification is the edge's (apps/edge/src/previewToken.ts verifyPreviewToken).
// The CP runs that SAME function before answering a private port's WebSocket
// upgrade (sandboxProxy.ts), so there is one verifier, not two that can drift.
