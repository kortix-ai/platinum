// HMAC token mint + verify for shareable public links.
// Token format: base64url(payload).base64url(hmac)
// Payload (compact JSON): {s: sandboxId, p: port, x: expiresAtUnix}

const DEFAULT_SECRET = 'dev-hmac-secret-change-in-production-please';
const SECRET = process.env.EDGE_HMAC_SECRET ?? DEFAULT_SECRET;
if (process.env.PT_PRODUCTION === '1' && SECRET === DEFAULT_SECRET) {
  throw new Error('refusing to start: EDGE_HMAC_SECRET is the dev default but PT_PRODUCTION=1 — generate a real secret (openssl rand -hex 32)');
}

function b64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function hmac(payloadBytes: Uint8Array): Promise<Uint8Array> {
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
/** The preview-token secret, for the CP's pre-upgrade check of a private port's WebSocket. */
export function previewTokenSecret(): string { return SECRET; }

export async function mintHmacToken(sandboxId: string, port: number, ttlSeconds: number, generation: number = 0): Promise<string> {
  const payload = { s: sandboxId, p: port, g: generation, x: Math.floor(Date.now() / 1000) + ttlSeconds };
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const sig = await hmac(payloadBytes);
  return `${b64url(payloadBytes)}.${b64url(sig)}`;
}

// Token verification is the edge's (apps/edge/src/previewToken.ts verifyPreviewToken).
// The CP runs that SAME function before answering a private port's WebSocket
// upgrade (sandboxProxy.ts), so there is one verifier, not two that can drift.
