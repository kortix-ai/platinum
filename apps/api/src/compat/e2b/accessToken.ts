import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthCtx } from '../../auth';

// The envd access token is the sole gate on the per-sandbox filesystem/process
// channel, so its signing key must be a real, private secret. If none is
// configured we fall back to a well-known literal ONLY to keep local dev import-
// safe — and then FAIL CLOSED: mint throws and verify rejects everything, so the
// channel is unusable rather than universally forgeable. Never serve envd with
// the default secret; set PT_COMPAT_TOKEN_SECRET.
const DEFAULT_SECRET = 'platinum-compat-development-secret';
// Read lazily (not at module load) so the process can be configured after import
// and so tests can control it. The env var is the source of truth per call.
function currentSecret(): string {
  return process.env.PT_COMPAT_TOKEN_SECRET
    ?? process.env.EDGE_HMAC_SECRET
    ?? process.env.ADMIN_TOKEN
    ?? DEFAULT_SECRET;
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
    auth,
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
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
