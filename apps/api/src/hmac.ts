// HMAC token mint + verify for shareable public links.
// Token format: base64url(payload).base64url(hmac)
// Payload (compact JSON): {s: sandboxId, p: port, x: expiresAtUnix}

import { requireEdgeSecret } from './edgeControlAuth';

const SECRET = requireEdgeSecret();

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

function fromB64url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('invalid base64url');
  let padded = value.replace(/-/g, '+').replace(/_/g, '/');
  while (padded.length % 4) padded += '=';
  const raw = atob(padded);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

// Mint includes a per-(sandbox,port) generation `g` that the CP bumps every
// time the user revokes the port. Verifiers compare against the current
// generation; an old token whose port was revoked + re-exposed has a stale g
// and 401s. Without this, a leaked URL stayed valid forever once the port
// was re-exposed at any future point.
export async function mintHmacToken(sandboxId: string, port: number, ttlSeconds: number, generation: number = 0): Promise<string> {
  const payload = { s: sandboxId, p: port, g: generation, x: Math.floor(Date.now() / 1000) + ttlSeconds };
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const sig = await hmac(payloadBytes);
  return `${b64url(payloadBytes)}.${b64url(sig)}`;
}

/**
 * Verify a preview token before the CP returns a WebSocket 101. The host edge
 * remains the final authorization point and additionally applies its revocation
 * set; this check prevents missing, malformed, expired, cross-sandbox, and
 * stale-generation credentials from receiving a premature successful upgrade.
 */
export async function verifyHmacToken(
  token: string,
  sandboxId: string,
  port: number,
  expectedGeneration = 0,
): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  try {
    const payloadBytes = fromB64url(parts[0]);
    const sigBytes = fromB64url(parts[1]);
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(SECRET),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
    );
    if (!(await crypto.subtle.verify(
      'HMAC', key, new Uint8Array(sigBytes), new Uint8Array(payloadBytes),
    ))) return false;
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes));
    return payload !== null
      && typeof payload === 'object'
      && payload.s === sandboxId
      && payload.p === port
      && (payload.g ?? 0) === expectedGeneration
      && Number.isSafeInteger(payload.x)
      && payload.x >= Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}
