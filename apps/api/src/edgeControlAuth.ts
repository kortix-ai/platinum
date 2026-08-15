import { createHmac, timingSafeEqual } from 'node:crypto';

export const DEFAULT_EDGE_SECRET = 'dev-hmac-secret-change-in-production-please';
const EDGE_CONTROL_CONTEXT = 'platinum-edge-control-v1';

export function edgeSecretIsSafe(secret: string): boolean {
  return secret.length >= 16 && secret !== DEFAULT_EDGE_SECRET;
}

export function deriveEdgeControlToken(secret: string): string {
  return `pt_edge_${createHmac('sha256', secret).update(EDGE_CONTROL_CONTEXT).digest('base64url')}`;
}

export function requireEdgeSecret(): string {
  const secret = process.env.EDGE_HMAC_SECRET ?? '';
  if (!edgeSecretIsSafe(secret)) {
    if (process.env.NODE_ENV === 'test') return DEFAULT_EDGE_SECRET;
    if (process.env.PT_ALLOW_INSECURE_DEV_SECRETS === '1') return DEFAULT_EDGE_SECRET;
    throw new Error('refusing to start: EDGE_HMAC_SECRET is missing, too short, or the published development default');
  }
  return secret;
}

export function edgeBearerMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7));
  const wanted = Buffer.from(expected);
  return supplied.length === wanted.length && timingSafeEqual(supplied, wanted);
}
