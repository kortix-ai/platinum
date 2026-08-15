import { createHmac } from 'node:crypto';

const EDGE_CONTROL_CONTEXT = 'platinum-edge-control-v1';
export const DEFAULT_EDGE_SECRET = 'dev-hmac-secret-change-in-production-please';

export function deriveEdgeControlToken(secret: string): string {
  return `pt_edge_${createHmac('sha256', secret).update(EDGE_CONTROL_CONTEXT).digest('base64url')}`;
}

export function requireEdgeSecret(): string {
  const secret = process.env.EDGE_HMAC_SECRET ?? '';
  if (secret.length >= 16 && secret !== DEFAULT_EDGE_SECRET) return secret;
  if (process.env.NODE_ENV === 'test' || process.env.PT_ALLOW_INSECURE_DEV_SECRETS === '1') {
    return DEFAULT_EDGE_SECRET;
  }
  throw new Error('refusing to start: EDGE_HMAC_SECRET is missing, too short, or the published development default');
}
