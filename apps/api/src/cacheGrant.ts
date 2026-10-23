import { createPrivateKey, createPublicKey, sign } from 'node:crypto';

export const CACHE_GRANT_PURPOSE = 'platinum.regional-cache.data.v1';
export const CACHE_GRANT_TTL_SECONDS = 45;

// TRUST BOUNDARY — this grant is deliberately NOT org-scoped, and that is a
// property of the L2 CAS, not an omission.
//
// The regional L2 is a CONTENT-ADDRESSED, cross-org dedup pool: a chunk is
// keyed by its SHA-256 alone (cacheLiveset.ts, internal/cas), so one copy of
// identical bytes is shared by every template and snapshot in the region that
// references it — that shared copy IS the warm-pool / CAS hit rate. A host is
// multi-tenant (the general fleet runs sandboxes for every org at once), so
// there is no single org to bind a per-host grant to, and binding one would
// either break dedup (per-org copies) or need a per-SHA ownership index the
// data plane does not have. So the grant binds (host_id, region) and is
// short-lived (CACHE_GRANT_TTL_SECONDS, ≤60 s enforced host-side in
// regionalcache/grant.go), and the cache node authorizes a fetch on it alone.
//
// What that does and does NOT expose, with a COMPROMISED host as the precond:
//   • A holder can GET /v1/chunks/<sha> and POST /v1/has for ANY chunk the
//     region holds — but a chunk is addressed by its full content hash, so a
//     fetch needs a SHA the caller already knows; `has` is an existence oracle
//     for content you can already name, not an enumerator. No data-plane
//     endpoint lists SHAs (regionalcache/server.go: every one takes a
//     caller-supplied SHA or returns only aggregate counts).
//   • The one region-wide enumeration — the liveset of live chunk SHA prefixes
//     — is NOT on the data plane. It is served by the control plane
//     (/internal/cache-nodes/:id/liveset) only to a `role==='cache'`
//     credential bound to that node id (api/cacheNodes.ts, cacheConfinement.ts),
//     never to a data-plane grant, and a cache node already holds its region's
//     chunks. So a rogue host with a data grant cannot enumerate the region.
// Tightening further (per-grant chunk allow-lists, or intra-org dedup) would
// cost the cross-region, cross-org hit rate the L2 exists to provide; it is a
// deliberate trade, revisited only if a host compromise becomes in-scope.
export type CacheGrantPayload = {
  v: 1;
  purpose: typeof CACHE_GRANT_PURPOSE;
  host_id: string;
  region: string;
  iat: number;
  exp: number;
};

export type IssuedCacheGrant = {
  token: string;
  expiresAt: string;
};

export type CacheGrantPublicKey = { kid: string; public_key: string };

type Signer = CacheGrantPublicKey & { privateKey: ReturnType<typeof createPrivateKey> };
type KeySet = { signer: Signer | null; publicKeys: CacheGrantPublicKey[] };
let cached: { source: string; keys: KeySet } | undefined;

const KID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const MAX_PREVIOUS_KEYS = 4;

function b64url(input: Buffer): string { return input.toString('base64url'); }

function canonicalKid(raw: string, name: string): string {
  if (!KID_PATTERN.test(raw)) {
    throw new Error(`${name} must match ${KID_PATTERN.source}`);
  }
  return raw;
}

function canonicalPublicKey(raw: unknown, name: string): string {
  if (typeof raw !== 'string') throw new Error(`${name} must be a base64url Ed25519 public key`);
  let decoded: Buffer;
  try { decoded = Buffer.from(raw, 'base64url'); }
  catch { throw new Error(`${name} must be a base64url Ed25519 public key`); }
  if (decoded.length !== 32 || b64url(decoded) !== raw) {
    throw new Error(`${name} must decode canonically to exactly 32 bytes`);
  }
  return raw;
}

function signerFromSeed(kid: string, raw: string): Signer {
  let seed: Buffer;
  try { seed = Buffer.from(raw, 'base64url'); }
  catch { throw new Error('PT_CACHE_GRANT_PRIVATE_KEY must be a base64url Ed25519 seed'); }
  if (seed.length !== 32 || b64url(seed) !== raw) {
    throw new Error('PT_CACHE_GRANT_PRIVATE_KEY must decode canonically to exactly 32 bytes');
  }
  // RFC 8410 PKCS#8 prefix for a raw Ed25519 private-key seed.
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8',
  });
  const publicDer = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }) as Buffer;
  return { kid, privateKey, public_key: b64url(publicDer.subarray(-32)) };
}

function parsePreviousPublicKeys(raw: string): CacheGrantPublicKey[] {
  if (!raw) return [];
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new Error('PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS must be valid JSON'); }
  if (!Array.isArray(value) || value.length > MAX_PREVIOUS_KEYS) {
    throw new Error(`PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS must be an array of at most ${MAX_PREVIOUS_KEYS} keys`);
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS[${index}] must be an object`);
    }
    const record = entry as Record<string, unknown>;
    const names = Object.keys(record).sort();
    if (names.length !== 2 || names[0] !== 'kid' || names[1] !== 'public_key') {
      throw new Error(`PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS[${index}] must contain only kid and public_key`);
    }
    if (typeof record.kid !== 'string') {
      throw new Error(`PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS[${index}].kid must be a string`);
    }
    return {
      kid: canonicalKid(record.kid, `PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS[${index}].kid`),
      public_key: canonicalPublicKey(record.public_key, `PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS[${index}].public_key`),
    };
  });
}

function currentKeySet(): KeySet {
  const seed = (process.env.PT_CACHE_GRANT_PRIVATE_KEY ?? '').trim();
  const activeKid = (process.env.PT_CACHE_GRANT_ACTIVE_KID ?? '').trim();
  const previousRaw = (process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS ?? '').trim();
  const source = `${activeKid}\0${seed}\0${previousRaw}`;
  if (cached?.source === source) return cached.keys;

  if (!seed && !activeKid && !previousRaw) {
    const keys = { signer: null, publicKeys: [] };
    cached = { source, keys };
    return keys;
  }
  if (!seed) throw new Error('PT_CACHE_GRANT_PRIVATE_KEY is required when cache grant keys are configured');
  if (!activeKid) throw new Error('PT_CACHE_GRANT_ACTIVE_KID is required when PT_CACHE_GRANT_PRIVATE_KEY is configured');

  const signer = signerFromSeed(canonicalKid(activeKid, 'PT_CACHE_GRANT_ACTIVE_KID'), seed);
  const previous = parsePreviousPublicKeys(previousRaw);
  const publicKeys: CacheGrantPublicKey[] = [
    { kid: signer.kid, public_key: signer.public_key },
    ...previous,
  ];
  const seen = new Set<string>();
  for (const key of publicKeys) {
    if (seen.has(key.kid)) throw new Error(`cache grant trust roots contain duplicate kid ${key.kid}`);
    seen.add(key.kid);
  }
  const keys = { signer, publicKeys };
  cached = { source, keys };
  return keys;
}

export function cacheGrantPublicKey(): string | null {
  return currentKeySet().signer?.public_key ?? null;
}

export function cacheGrantPublicKeys(): CacheGrantPublicKey[] {
  return currentKeySet().publicKeys.map(key => ({ ...key }));
}

export function issueCacheGrant(hostId: string, region: string, now = new Date()): IssuedCacheGrant | null {
  const signer = currentKeySet().signer;
  if (!signer) return null;
  if (!hostId || hostId.length > 128 || !region || region.length > 64) throw new Error('invalid cache grant binding');
  const iat = Math.floor(now.getTime() / 1000);
  const payload: CacheGrantPayload = {
    v: 1, purpose: CACHE_GRANT_PURPOSE, host_id: hostId, region,
    iat, exp: iat + CACHE_GRANT_TTL_SECONDS,
  };
  const encoded = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const message = Buffer.from(`${CACHE_GRANT_PURPOSE}\0${signer.kid}\0${encoded}`, 'utf8');
  const signature = sign(null, message, signer.privateKey);
  return { token: `v1.${signer.kid}.${encoded}.${b64url(signature)}`, expiresAt: new Date(payload.exp * 1000).toISOString() };
}

/**
 * Sign an arbitrary grant payload with the cache-grant key material under a
 * different purpose. The signed bytes are `<purpose>\0<kid>\0<b64url(payload)>`,
 * so a token minted for one purpose never verifies as another. Null when no
 * signer is configured.
 */
export function signPurposeGrant(purpose: string, payload: Record<string, unknown>): string | null {
  const signer = currentKeySet().signer;
  if (!signer) return null;
  const encoded = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const message = Buffer.from(`${purpose}\0${signer.kid}\0${encoded}`, 'utf8');
  return `v1.${signer.kid}.${encoded}.${b64url(sign(null, message, signer.privateKey))}`;
}

/** Test-only reset. It deliberately has no effect on the signing contract. */
export function resetCacheGrantSignerForTest(): void { cached = undefined; }
