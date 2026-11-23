// Signed blob URLs (cache -> VM). Constant-time comparison.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const hmac = (key: string, msg: string) => createHmac('sha256', key).update(msg).digest('base64url');

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** 128 random bits, hex. Upload ids and blob ids are never sequential. */
export const randomId = () => randomBytes(16).toString('hex');

export type BlobKind = 'u' | 'd';

/**
 * Who a URL was issued to: the org and repository the entry belongs to, and
 * the sandbox that asked. A blob request must come from that same sandbox, so
 * a URL copied to another VM (any org) is refused.
 */
export type UrlHolder = { orgId: string; repoId: number; sandboxId: string };

const blobMsg = (kind: BlobKind, id: string, h: UrlHolder, exp: number) =>
  `${kind}|${id}|${h.orgId}|${h.repoId}|${h.sandboxId}|${exp}`;

/** `{base}/blob/{kind}/{id}?exp=…&sig=HMAC(kind|id|org|repo|sandbox|exp)` */
export function signBlobUrl(key: string, base: string, kind: BlobKind, id: string, h: UrlHolder, exp: number): string {
  const sig = hmac(key, blobMsg(kind, id, h, exp));
  return `${base.replace(/\/+$/, '')}/blob/${kind}/${id}?exp=${exp}&sig=${sig}`;
}

export function verifyBlobSig(key: string, kind: BlobKind, id: string, h: UrlHolder, exp: number, sig: string, now = Date.now()): boolean {
  if (!Number.isFinite(exp) || exp < Math.floor(now / 1000)) return false;
  return safeEqual(hmac(key, blobMsg(kind, id, h, exp)), sig);
}
