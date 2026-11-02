import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthCtx } from '../../auth';

// The envd access token is the sole gate on the per-sandbox filesystem/process
// channel, so its signing key must be a real, private secret dedicated to this
// surface. It is derived from PT_COMPAT_TOKEN_SECRET ONLY — no fall-back to
// EDGE_HMAC_SECRET / ADMIN_TOKEN: reusing another subsystem's secret couples the
// blast radius of a rotation/leak across surfaces and lets a token minted for
// one purpose be forged from another's key. If PT_COMPAT_TOKEN_SECRET is unset
// we use a well-known literal ONLY to keep local dev import-safe — and then FAIL
// CLOSED: mint throws and verify rejects everything, so the channel is unusable
// rather than universally forgeable. Never serve envd with the default secret;
// set PT_COMPAT_TOKEN_SECRET.
const DEFAULT_SECRET = 'platinum-compat-development-secret';
// Read lazily (not at module load) so the process can be configured after import
// and so tests can control it. The env var is the source of truth per call.
// An empty or blank value is unset, not a secret: HMAC under '' is forgeable by
// anyone who reads this file.
function currentSecret(): string {
  const s = process.env.PT_COMPAT_TOKEN_SECRET;
  return s && s.trim() ? s : DEFAULT_SECRET;
}

/** Whether envd access tokens can be minted at all. Without it an E2B create
 *  can make a sandbox but never hand back the token the SDK needs, so the
 *  control plane refuses up front instead of stranding a running box. */
export function envdTokenSecretConfigured(): boolean {
  return currentSecret() !== DEFAULT_SECRET;
}

// Token lifetime. Kept short (default 15 min) so a leaked token has a small
// window and the periodic DB re-validation (revalidate.ts) bounds staleness.
// Override with PT_COMPAT_TOKEN_TTL_MS; a missing/invalid value uses the default.
const DEFAULT_TTL_MS = 15 * 60 * 1000;
function tokenTtlMs(): number {
  const raw = process.env.PT_COMPAT_TOKEN_TTL_MS;
  const parsed = raw != null ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TTL_MS;
}

type TokenPayload = {
  sandboxId: string;
  auth: AuthCtx;
  expiresAt: number;
};

function signature(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function mintEnvdAccessToken(auth: AuthCtx, sandboxId: string): string {
  const secret = currentSecret();
  if (secret === DEFAULT_SECRET) {
    throw new Error('refusing to mint an envd access token with the default compat secret; set PT_COMPAT_TOKEN_SECRET');
  }
  const payload = Buffer.from(JSON.stringify({
    sandboxId: sandboxId.toLowerCase(),
    // `auth` carries apiKeyId (see AuthCtx), which revalidate.ts looks up to
    // enforce revocation/expiry mid-session.
    auth,
    expiresAt: Date.now() + tokenTtlMs(),
  } satisfies TokenPayload)).toString('base64url');
  return `${payload}.${signature(payload, secret)}`;
}

export function verifyEnvdAccessToken(token: string | null, sandboxId: string): AuthCtx | null {
  const secret = currentSecret();
  // Fail closed: with no real secret configured, no token is ever accepted.
  if (secret === DEFAULT_SECRET) return null;
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const supplied = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(signature(payload, secret));
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as TokenPayload;
    if (decoded.expiresAt <= Date.now() || decoded.sandboxId !== sandboxId.toLowerCase()) return null;
    return decoded.auth;
  } catch {
    return null;
  }
}
