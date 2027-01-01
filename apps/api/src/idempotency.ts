// Helpers for the opt-in `Idempotency-Key` header on POST /v1/sandboxes.
//
// The request fingerprint is a hash of the CANONICALIZED PARSED body, not of
// the raw bytes. A legitimate retry may re-serialize with a different key
// order, or omit a field that the first attempt set conditionally (the
// vendor-compat layer sets `wait` conditionally), and raw-byte hashing would
// 422 it as "same key, different request".

import { createHash } from 'node:crypto';

// Recursive, key-sorted JSON. Arrays keep their order (order is semantic
// there: volume_ids, expose, ssh_keys). undefined is dropped exactly like
// JSON.stringify does, so an absent field and an explicitly-undefined field
// hash the same.
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of Object.keys(o).sort()) {
    if (o[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(o[k])}`);
  }
  return `{${parts.join(',')}}`;
}

export function sha256hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

// Deliberate 8-char floor: a one-character key ('1') is an anti-pattern that
// collides across a caller's own retries of DIFFERENT requests. 255 is the
// practical header-value ceiling we're willing to store.
export const IDEM_KEY_MIN = 8;
export const IDEM_KEY_MAX = 255;

export function idemKeyInvalid(key: string): boolean {
  return key.length < IDEM_KEY_MIN || key.length > IDEM_KEY_MAX;
}

/**
 * Whose key it is: apiKeyId ?? userId ?? 'org'. Keys are per ACTOR, never
 * org-wide (the sandboxIdempotencyKeys comment in db/schema.ts). The create
 * and the runner wrapper's replay check (runners/apiRunner.ts) both use this.
 */
export function idemActorKey(auth: { apiKeyId?: string | null; userId?: string | null }): string {
  return auth.apiKeyId ?? auth.userId ?? 'org';
}
