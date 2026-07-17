import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthCtx } from '../../auth';

const secret = process.env.PT_COMPAT_TOKEN_SECRET
  ?? process.env.EDGE_HMAC_SECRET
  ?? process.env.ADMIN_TOKEN
  ?? 'platinum-compat-development-secret';

type TokenPayload = {
  sandboxId: string;
  auth: AuthCtx;
  expiresAt: number;
};

function signature(payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function mintEnvdAccessToken(auth: AuthCtx, sandboxId: string): string {
  const payload = Buffer.from(JSON.stringify({
    sandboxId: sandboxId.toLowerCase(),
    auth,
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  } satisfies TokenPayload)).toString('base64url');
  return `${payload}.${signature(payload)}`;
}

export function verifyEnvdAccessToken(token: string | null, sandboxId: string): AuthCtx | null {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const supplied = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(signature(payload));
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as TokenPayload;
    if (decoded.expiresAt <= Date.now() || decoded.sandboxId !== sandboxId.toLowerCase()) return null;
    return decoded.auth;
  } catch {
    return null;
  }
}
