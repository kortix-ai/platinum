// Shared volumes: the credential that scopes a host (or this control plane's
// file API calls) to one volume, read-only or read/write. The format and
// its checks live with metad (hosts/sharedfs/internal/access):
//
//   sfa1.<base64url(json {h, v, m, iat, exp, n, k})>.<base64url(hmac-sha256)>
//
// The key is HMAC-SHA256(secret, "sharedfs access v1") of the secret this
// control plane already shares with metad (PT_SHAREDFS_FILES_TOKEN = metad's
// SFS_FILES_TOKEN; a comma list signs with the first), never the secret
// itself. A host gets one only for a volume it has a live attachment of, and
// renews it before expiry (POST /internal/hosts/:id/vol/sharedfs/credentials).
// When the last attachment leaves the host nothing is issued, and metad ends
// the host's session at the expiry of the last one.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';

/** Lifetime of a host credential. The host renews it at half-life. */
export const SHAREDFS_CRED_TTL_S = 600;
/** Lifetime of a credential this control plane signs for one file API call. */
export const SHAREDFS_CALL_CRED_TTL_S = 120;
/** The host id metad's file API accepts in this control plane's credentials. */
export const SHAREDFS_CP_HOST = 'control-plane';

type Key = { id: string; k: Buffer };

function deriveKey(secret: string): Key {
  const k = createHmac('sha256', secret).update('sharedfs access v1').digest();
  return { id: createHash('sha256').update(k).digest('hex').slice(0, 8), k };
}

let cached: { secret: string; key: Key } | null = null;
let override: string | null | undefined;
/** Test seam: the shared secret (undefined = the environment). */
export function __setSharedfsAccessSecretForTests(s: string | null | undefined): void { override = s; cached = null; }

function signingKey(): Key | null {
  const raw = override !== undefined ? override : process.env.PT_SHAREDFS_FILES_TOKEN;
  const secret = (raw ?? '').split(',')[0]?.trim() ?? '';
  if (!secret) return null;
  if (cached?.secret !== secret) cached = { secret, key: deriveKey(secret) };
  return cached.key;
}

export type SharedfsMode = 'ro' | 'rw';
export type SharedfsClaims = { h: string; v: string; m: SharedfsMode; iat: number; exp: number; n: string };

/** Sign exact claims (k is set to the signing key). null = no secret configured. */
export function signSharedfsClaims(c: SharedfsClaims): string | null {
  const key = signingKey();
  if (!key) return null;
  // the field order of metad's Claims struct, so both sides produce the same text
  const js = JSON.stringify({ h: c.h, v: c.v, m: c.m, iat: c.iat, exp: c.exp, n: c.n, k: key.id });
  const body = `sfa1.${Buffer.from(js, 'utf8').toString('base64url')}`;
  return `${body}.${createHmac('sha256', key.k).update(body).digest('base64url')}`;
}

/** A fresh credential for host on vol, valid ttlS seconds from now. */
export function mintSharedfsCred(host: string, vol: string, mode: SharedfsMode, ttlS: number, nowMs = Date.now()): { token: string; expiresAt: number } | null {
  const iat = Math.floor(nowMs / 1000);
  const token = signSharedfsClaims({ h: host, v: vol, m: mode, iat, exp: iat + ttlS, n: randomBytes(8).toString('hex') });
  return token ? { token, expiresAt: iat + ttlS } : null;
}

/** The volumes (of `volumeIds`) this host serves an attachment of now, and whether any of them writes. */
export async function sharedfsHostScopes(ex: any, hostId: string, volumeIds: string[]): Promise<Map<string, SharedfsMode>> {
  const out = new Map<string, SharedfsMode>();
  if (volumeIds.length === 0) return out;
  const rows = await ex.execute(sql`
    SELECT m.volume_id, bool_or(NOT m.read_only) AS rw
      FROM volume_mounts m JOIN volumes v ON v.id = m.volume_id
     WHERE m.host_id = ${hostId} AND m.unmounted_at IS NULL
       AND m.state IN ('pending', 'mounted', 'pulling', 'unmounting', 'parked')
       AND v.fs_type = 'sharedfs'
       AND m.volume_id IN (${sql.join(volumeIds.map((id) => sql`${id}`), sql`, `)})
     GROUP BY m.volume_id
  `) as Array<{ volume_id: string; rw: boolean }>;
  for (const r of rows) out.set(r.volume_id, r.rw ? 'rw' : 'ro');
  return out;
}

/**
 * POST /internal/hosts/:id/vol/sharedfs/credentials {volumeIds}: a
 * credential per volume the host still serves an attachment of. A volume
 * missing from the answer has none left on the host: its credential is not
 * renewed. 503 when no secret is configured (the host then runs its clients
 * without one, as before).
 */
export async function hostSharedfsCredentials(ex: any, hostId: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const ids = (body as { volumeIds?: unknown } | null)?.volumeIds;
  if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 128)) {
    return { status: 400, body: { error: 'volumeIds must be an array of at most 1000 volume ids' } };
  }
  if (!signingKey()) return { status: 503, body: { error: 'sharedfs_access_unconfigured' } };
  // A host id may be any [A-Za-z0-9._-] string its bootstrap names, and
  // metad's file API takes a credential of host "control-plane" as this
  // control plane's: a host enrolled under that id must not be handed one.
  if (hostId === SHAREDFS_CP_HOST) return { status: 403, body: { error: 'reserved_host_id' } };
  const scopes = await sharedfsHostScopes(ex, hostId, [...new Set(ids as string[])]);
  const credentials: Array<{ volumeId: string; mode: SharedfsMode; token: string; expiresAt: number }> = [];
  for (const [volumeId, mode] of scopes) {
    const c = mintSharedfsCred(hostId, volumeId, mode, SHAREDFS_CRED_TTL_S);
    if (c) credentials.push({ volumeId, mode, ...c });
  }
  return { status: 200, body: { credentials, ttlS: SHAREDFS_CRED_TTL_S } };
}
