// SCOPED VOLUME S3 CREDENTIALS: one volume (bucket), an optional key prefix,
// read or read-write, an expiry, and optionally the largest object and the
// Content-Types a write may have. Minted by an API key
// (POST /v1/volumes/s3-credentials with a `volume`), for handing to something
// that should reach one place and nothing else: a browser uploading straight
// to a bucket, a job that reads one prefix.
//
// The mechanism is Worker storage's (scopedCredential.ts): the access key id
// carries the grant, the secret is an HMAC of the id, nothing is stored. A
// credential is the minting API key narrowed, never widened: every request
// authenticates as that key (its scopes, suspension, spend gates, audit), and
// then the grant's own bounds apply. It stops working when
//   - it expires;
//   - the minting key is revoked or expires, or its member leaves the org;
//   - its volume is deleted (a new volume of the same name is another id).
import type { ScopedCredentialKind } from '../scopedCredential';
import { mintScoped, scopedGrantOf, scopedSecret } from '../scopedCredential';

export const VOLUME_S3_SCOPED_KIND: ScopedCredentialKind = { prefix: 'PTV1', purpose: 'platinum/volume-s3/scoped/v1' };
// Older servers must reject a credential with write exclusions, never ignore them.
const WITH_READ_ONLY_KEYS: ScopedCredentialKind = { prefix: 'PTV2', purpose: 'platinum/volume-s3/scoped/v2' };
function kindOf(id: string): ScopedCredentialKind {
  if (id.startsWith(WITH_READ_ONLY_KEYS.prefix)) return WITH_READ_ONLY_KEYS;
  return VOLUME_S3_SCOPED_KIND;
}
export const SCOPED_TTL_DEFAULT_S = 3600;
/** As long as a presigned URL may live (sigv4.ts PRESIGN_MAX_S). */
export const SCOPED_TTL_MAX_S = 7 * 24 * 3600;

export type VolumeS3Grant = {
  orgId: string;
  volumeId: string;
  /** The volume's name when minted: the bucket the credential names. */
  bucket: string;
  /** Every key the credential reaches starts with it ('' for the whole bucket). */
  prefix: string;
  access: 'read' | 'read-write';
  /** Unix seconds. */
  expiresAt: number;
  apiKeyId: string;
  /** The minting key's public prefix: the request authenticates as it. */
  apiKeyPrefix: string;
  userId: string | null;
  /** Unix ms. */
  issuedAt: number;
  /** Exact GET/HEAD exceptions. Inside the prefix these also forbid mutation. */
  readOnlyKeys?: string[];
  maxObjectBytes?: number;
  contentTypes?: string[];
};

const ORG = /^[A-Za-z0-9_-]{1,128}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const KEY_PREFIX = /^pt_live_[A-Za-z0-9]{1,64}$/;

export function mintVolumeS3Credential(g: VolumeS3Grant): { accessKeyId: string; secretAccessKey: string } {
  if (!ORG.test(g.orgId) || !ID.test(g.volumeId) || !KEY_PREFIX.test(g.apiKeyPrefix)) throw new Error('unusable grant for a volume S3 credential');
  if (g.readOnlyKeys !== undefined && !validReadOnlyKeys(g.readOnlyKeys)) throw new Error('invalid read-only keys');
  return mintScoped(g.readOnlyKeys ? WITH_READ_ONLY_KEYS : VOLUME_S3_SCOPED_KIND, {
    ...(g.readOnlyKeys ? { ro: g.readOnlyKeys } : {}),
    o: g.orgId, v: g.volumeId, b: g.bucket, p: g.prefix, m: g.access === 'read' ? 'r' : 'rw', x: g.expiresAt,
    k: g.apiKeyId, kp: g.apiKeyPrefix, u: g.userId, i: g.issuedAt,
    ...(g.maxObjectBytes !== undefined ? { mb: g.maxObjectBytes } : {}),
    ...(g.contentTypes?.length ? { ct: g.contentTypes } : {}),
  });
}

export const isScopedAccessKey = (accessKeyId: string) => accessKeyId.startsWith(kindOf(accessKeyId).prefix);
export const scopedVolumeS3Secret = (accessKeyId: string) => scopedSecret(kindOf(accessKeyId), accessKeyId);

/** The grant an access key id names, or null. Checks neither the expiry nor any signature. */
export function parseVolumeS3AccessKey(accessKeyId: string): VolumeS3Grant | null {
  const kind = kindOf(accessKeyId);
  const p: any = scopedGrantOf(kind, accessKeyId);
  if (!p || (kind === WITH_READ_ONLY_KEYS ? !validReadOnlyKeys(p.ro) : p.ro !== undefined)) return null;
  if (typeof p.o !== 'string' || !ORG.test(p.o) || typeof p.v !== 'string' || !ID.test(p.v) || typeof p.b !== 'string' || typeof p.p !== 'string') return null;
  if ((p.m !== 'r' && p.m !== 'rw') || !Number.isSafeInteger(p.x) || typeof p.k !== 'string' || typeof p.kp !== 'string' || !KEY_PREFIX.test(p.kp) || !Number.isSafeInteger(p.i)) return null;
  if (p.mb !== undefined && !(Number.isSafeInteger(p.mb) && p.mb > 0)) return null;
  if (p.ct !== undefined && !(Array.isArray(p.ct) && p.ct.every((t: unknown) => typeof t === 'string'))) return null;
  return {
    orgId: p.o, volumeId: p.v, bucket: p.b, prefix: p.p, access: p.m === 'r' ? 'read' : 'read-write', expiresAt: p.x,
    apiKeyId: p.k, apiKeyPrefix: p.kp, userId: typeof p.u === 'string' ? p.u : null, issuedAt: p.i,
    ...(p.ro ? { readOnlyKeys: p.ro } : {}),
    ...(p.mb !== undefined ? { maxObjectBytes: p.mb } : {}), ...(p.ct !== undefined ? { contentTypes: p.ct } : {}),
  };
}

/** Whether the grant reaches `key` (a key, or a listing prefix). Pure. */
export const grantReaches = (g: Pick<VolumeS3Grant, 'prefix'>, key: string): boolean => key.startsWith(g.prefix);

export function validReadOnlyKeys(keys: unknown): keys is string[] {
  return Array.isArray(keys) && keys.length > 0 && Buffer.byteLength(JSON.stringify(keys)) <= 1024 &&
    keys.every(k => typeof k === 'string' && !k.includes('\0') &&
      k.split('/').every(s => s && s !== '.' && s !== '..' && Buffer.byteLength(s) <= 255));
}

/** A file and a directory cannot share a volume path. Protect both shapes. */
export function grantAllowsMutation(g: VolumeS3Grant, key: string): boolean {
  if (g.access !== 'read-write' || !grantReaches(g, key)) return false;
  const path = key.endsWith('/') ? key.slice(0, -1) : key;
  return !g.readOnlyKeys?.some(k => k === path || k.startsWith(path + '/') || path.startsWith(k + '/'));
}
