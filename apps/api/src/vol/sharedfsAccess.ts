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
// When the last attachment leaves the host, or the volume is deleted, nothing
// is issued, and metad ends the host's session at the expiry of the last one
// (a delete also ends it at once, when metad drops the volume).
//
// A fork names two volumes, so it gets a credential of its own (only from
// this control plane, only for a fork, sharedfsHistory.ts sfsFork):
//
//   sfa2.<base64url(json {h, v, s, m: "rw", iat, exp, n, k})>.<hmac>
//
// v is the new volume (written), s the source (read). The sfa2 prefix makes
// a verifier that predates it reject the token instead of reading it as a
// credential for v alone, and metad admits it for the fork between those two
// volumes and nothing else.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';

/**
 * Lifetime of a host credential: the bound on how long a host keeps a volume
 * after it stopped serving it. The host renews it once it is 2 minutes old
 * (hosts/host-agent/cmd/host-agent/sharedfs_cred.go), so a mount rides out a
 * control plane outage of at least 7.5 minutes.
 */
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

/**
 * The active secret of PT_SHAREDFS_FILES_TOKEN: the first entry of a comma
 * list (a rotation overlap: metad accepts every entry, this control plane
 * signs and sends the first). Both the credential key and the bearer use it.
 */
export function activeSharedfsSecret(raw: string | null | undefined): string {
  return (raw ?? '').split(',')[0]?.trim() ?? '';
}

function signingKey(): Key | null {
  const raw = override !== undefined ? override : process.env.PT_SHAREDFS_FILES_TOKEN;
  const secret = activeSharedfsSecret(raw);
  if (!secret) return null;
  if (cached?.secret !== secret) cached = { secret, key: deriveKey(secret) };
  return cached.key;
}

export type SharedfsMode = 'ro' | 'rw';
/** s: a fork credential's source (read; v is then the volume written). */
/** o: the volume's org (metad stores its chunks in that org's store and takes the org from here, not the client). */
export type SharedfsClaims = { h: string; v: string; s?: string; m: SharedfsMode; iat: number; exp: number; n: string; o?: string };

/** Sign exact claims (k is set to the signing key). null = no secret configured. */
export function signSharedfsClaims(c: SharedfsClaims): string | null {
  const key = signingKey();
  if (!key) return null;
  // the field order of metad's Claims struct, so both sides produce the same text
  const fork = !!c.s;
  if (fork && (c.m !== 'rw' || c.s === c.v)) throw new Error('a fork credential writes its target, a volume other than its source');
  const js = JSON.stringify({ h: c.h, v: c.v, ...(fork ? { s: c.s } : {}), m: c.m, iat: c.iat, exp: c.exp, n: c.n, k: key.id, ...(c.o ? { o: c.o } : {}) });
  const body = `${fork ? 'sfa2' : 'sfa1'}.${Buffer.from(js, 'utf8').toString('base64url')}`;
  return `${body}.${createHmac('sha256', key.k).update(body).digest('base64url')}`;
}

/** A fresh credential for host on vol, valid ttlS seconds from now. */
export function mintSharedfsCred(host: string, vol: string, mode: SharedfsMode, ttlS: number, nowMs = Date.now(), org?: string): { token: string; expiresAt: number } | null {
  const iat = Math.floor(nowMs / 1000);
  const token = signSharedfsClaims({ h: host, v: vol, m: mode, iat, exp: iat + ttlS, n: randomBytes(8).toString('hex'), ...(org ? { o: org } : {}) });
  return token ? { token, expiresAt: iat + ttlS } : null;
}

/**
 * A fork credential of this control plane: `src` read, `dst` written, valid
 * ttlS seconds. The caller has checked both volumes belong to the org.
 */
export function mintSharedfsForkCred(src: string, dst: string, ttlS = SHAREDFS_CALL_CRED_TTL_S, nowMs = Date.now()): { token: string; expiresAt: number } | null {
  const iat = Math.floor(nowMs / 1000);
  const token = signSharedfsClaims({ h: SHAREDFS_CP_HOST, v: dst, s: src, m: 'rw', iat, exp: iat + ttlS, n: randomBytes(8).toString('hex') });
  return token ? { token, expiresAt: iat + ttlS } : null;
}

/** The volumes (of `volumeIds`) this host serves an attachment of now, and whether any of them writes. */
export async function sharedfsHostScopes(ex: any, hostId: string, volumeIds: string[]): Promise<Map<string, SharedfsMode>> {
  const out = new Map<string, SharedfsMode>();
  for (const [id, s] of await sharedfsHostScopesOrg(ex, hostId, volumeIds)) out.set(id, s.mode);
  return out;
}

/** sharedfsHostScopes with each volume's org. */
export async function sharedfsHostScopesOrg(ex: any, hostId: string, volumeIds: string[]): Promise<Map<string, { mode: SharedfsMode; org: string }>> {
  const out = new Map<string, { mode: SharedfsMode; org: string }>();
  if (volumeIds.length === 0) return out;
  const rows = await ex.execute(sql`
    SELECT m.volume_id, bool_or(NOT m.read_only) AS rw, min(v.org_id) AS org_id
      FROM volume_mounts m JOIN volumes v ON v.id = m.volume_id
     WHERE m.host_id = ${hostId} AND m.unmounted_at IS NULL
       AND m.state IN ('pending', 'mounted', 'pulling', 'unmounting', 'parked')
       AND v.fs_type = 'sharedfs' AND v.deleted_at IS NULL
       AND m.volume_id IN (${sql.join(volumeIds.map((id) => sql`${id}`), sql`, `)})
     GROUP BY m.volume_id
  `) as Array<{ volume_id: string; rw: boolean; org_id: string }>;
  for (const r of rows) out.set(r.volume_id, { mode: r.rw ? 'rw' : 'ro', org: r.org_id });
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
  const scopes = await sharedfsHostScopesOrg(ex, hostId, [...new Set(ids as string[])]);
  const credentials: Array<{ volumeId: string; mode: SharedfsMode; token: string; expiresAt: number }> = [];
  for (const [volumeId, { mode, org }] of scopes) {
    const c = mintSharedfsCred(hostId, volumeId, mode, SHAREDFS_CRED_TTL_S, Date.now(), org);
    if (c) credentials.push({ volumeId, mode, ...c });
  }
  return { status: 200, body: { credentials, ttlS: SHAREDFS_CRED_TTL_S } };
}
