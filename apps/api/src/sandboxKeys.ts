// Delegated sandbox keys: POST /v1/sandboxes/:id/keys mints an API key confined to
// one sandbox (the `sandbox:<id>` scope, sandboxScope.ts).
//
// A full-access credential may mint one for any sandbox in its org. A key that is
// itself confined to a sandbox may mint only for that sandbox's direct CHILDREN, so
// every hand-off is strictly narrower than the key that made it: an agent hands
// each child sandbox a key for that child alone, and the child's agent does the
// same one level down. Before this a confined key could mint nothing (key minting
// is an account-level route), so an agent could only pass its own key down, and a
// grandchild was out of every key's reach.
//
// Bounds, each for a reason:
//   - Depth. A key is minted only for a sandbox at most DELEGATION_DEPTH_MAX levels
//     below its root, so whatever that key creates lands inside the TREE_DEPTH_MAX
//     levels a capped ancestor's max_cost_usd counts (sandboxBudget.ts). Deeper, a
//     tree could grow past the reach of the cap that is supposed to stop it.
//   - Expiry. Default 24 h, at most 30 days, and never later than the minting key's
//     own expiry: a delegated key cannot outlive the credential it came from.
//   - Revocation. Each key records the key that minted it (parent_key_id), and
//     revoking a key revokes every key minted from it, down the chain.
//   - Counts. At most SANDBOX_KEYS_PER_SANDBOX live keys per sandbox and
//     DELEGATED_KEYS_PER_ORG per org, counted apart from the org's ordinary key cap
//     (auth.ts apiKeysPerOrgMax) so a busy agent tree can never use up the keys its
//     owner mints. A mint first revokes this org's delegated keys whose sandbox was
//     deleted, so those stop holding places in either count.

import { and, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { apiKeys, sandboxes } from './db/schema';
import { sha256Hex, b32 } from './crypto';
import { recordAuthInvalidations } from './authInvalidation';
import { evict, authCacheKey } from './authCache';
import { confinementRoots } from './sandboxScope';
import { TREE_DEPTH_MAX } from './sandboxTree';
import type { AuthCtx } from './auth';

export const SANDBOX_KEY_DEFAULT_TTL_MS = 24 * 3_600_000;
export const SANDBOX_KEY_MAX_TTL_MS = 30 * 24 * 3_600_000;
export const SANDBOX_KEYS_PER_SANDBOX = 5;
export const DELEGATED_KEYS_PER_ORG = 1000;
/** The deepest sandbox (levels below its root) a key may be minted for. Its children sit at
 *  TREE_DEPTH_MAX, the last level a root's spend cap still counts. */
export const DELEGATION_DEPTH_MAX = TREE_DEPTH_MAX - 1;
/** Revocation follows parent_key_id at most this many hops (a chain is at most DELEGATION_DEPTH_MAX + 2 long). */
const REVOKE_CHAIN_MAX = TREE_DEPTH_MAX + 4;

export type SandboxKey = {
  id: string; name: string; prefix: string; scopes: string[];
  sandbox_id: string; parent_key_id: string | null; created_at: string; expires_at: string;
};
export type MintOutcome =
  | { ok: true; key: SandboxKey & { token: string } }
  | { ok: false; status: 400 | 403 | 409; code: string; error: string; extra?: Record<string, unknown> };

/** Levels between `id` and its root (0 for a sandbox with no parent), counted up to TREE_DEPTH_MAX + 1. */
export async function sandboxDepth(id: string): Promise<number> {
  const rows = await db.execute(sql`
    WITH RECURSIVE up(id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM ${sandboxes} WHERE id = ${id}
      UNION ALL
      SELECT s.id, s.parent_id, u.depth + 1 FROM ${sandboxes} s JOIN up u ON s.id = u.parent_id
       WHERE u.depth <= ${TREE_DEPTH_MAX}
    )
    SELECT max(depth)::int AS depth FROM up`) as any[];
  return Number(rows[0]?.depth ?? 0);
}

/** Revoke `keyIds` and every live key minted from them, down the parent_key_id chain, inside `tx`.
 *  Returns the prefixes revoked so the caller can evict them from this process's cache. */
export async function revokeKeyChain(tx: any, orgId: string, keyIds: string[]): Promise<string[]> {
  if (keyIds.length === 0) return [];
  const rows = await tx.execute(sql`
    WITH RECURSIVE chain(id, depth) AS (
      SELECT id, 0 FROM ${apiKeys} WHERE org_id = ${orgId} AND id IN (${sql.join(keyIds.map((k) => sql`${k}`), sql`, `)})
      UNION ALL
      SELECT k.id, c.depth + 1 FROM ${apiKeys} k JOIN chain c ON k.parent_key_id = c.id
       WHERE k.org_id = ${orgId} AND c.depth < ${REVOKE_CHAIN_MAX}
    )
    UPDATE ${apiKeys} SET revoked_at = now()
     WHERE id IN (SELECT id FROM chain) AND revoked_at IS NULL
    RETURNING prefix`) as any[];
  const prefixes = rows.map((r: any) => String(r.prefix));
  await recordAuthInvalidations(tx, prefixes.map((p) => authCacheKey.apiKey(p)));
  return prefixes;
}

/**
 * As revokeKeyChain, for the live keys of `orgId` matching `seed`, a condition on api_keys
 * written with bare column names. The database picks the keys, so the statement carries a
 * fixed number of parameters however many match (oidc/service.ts deleteTrust: one key per CI
 * job a trust ever admitted). The seeds are never walked one by one: the first level of the
 * chain is the org's delegated keys whose parent matches `seed` (one primary-key probe each),
 * and only those descendants are followed down. Returns the prefixes revoked; unlike
 * revokeKeyChain it does not record them, so the caller records them (recordAuthInvalidations)
 * in the same transaction and evicts them after it commits.
 */
export async function revokeKeyChainWhere(tx: any, orgId: string, seed: SQL): Promise<string[]> {
  const rows = await tx.execute(sql`
    WITH RECURSIVE chain(id, depth) AS (
      SELECT k.id, 1 FROM ${apiKeys} k
       WHERE k.org_id = ${orgId} AND k.parent_key_id IS NOT NULL
         -- A scalar subquery, not EXISTS: Postgres never flattens it into a join, so it
         -- stays one primary-key probe per delegated key. As EXISTS, with stale statistics
         -- on a freshly filled table, the planner drove a nested loop from the seeds
         -- (66,000 seeds x every key of the org: minutes).
         AND COALESCE((SELECT (${seed}) FROM ${apiKeys} p WHERE p.id = k.parent_key_id AND p.org_id = ${orgId}), false)
      UNION ALL
      SELECT k.id, c.depth + 1 FROM ${apiKeys} k JOIN chain c ON k.parent_key_id = c.id
       WHERE k.org_id = ${orgId} AND c.depth < ${REVOKE_CHAIN_MAX}
    )
    UPDATE ${apiKeys} SET revoked_at = now()
     WHERE org_id = ${orgId} AND revoked_at IS NULL AND ((${seed}) OR id IN (SELECT id FROM chain))
    RETURNING prefix`) as any[];
  return rows.map((r: any) => String(r.prefix));
}

/** Revoke this org's live delegated keys whose sandbox is deleted. Only a sandbox this region's
 *  database HOLDS as deleted counts: a key for a sandbox it does not hold (another region's) is left. */
async function revokeKeysOfDeletedSandboxes(orgId: string): Promise<void> {
  const live = await db.select({ id: apiKeys.id, sandboxId: apiKeys.sandboxId }).from(apiKeys).where(and(
    eq(apiKeys.orgId, orgId), isNotNull(apiKeys.sandboxId), isNull(apiKeys.revokedAt),
    sql`(${apiKeys.expiresAt} IS NULL OR ${apiKeys.expiresAt} > now())`,
  ));
  if (live.length === 0) return;
  const ids = [...new Set(live.map((k) => k.sandboxId!))];
  const gone = await db.select({ id: sandboxes.id }).from(sandboxes)
    .where(and(inArray(sandboxes.id, ids), isNotNull(sandboxes.deletedAt)));
  if (gone.length === 0) return;
  const goneIds = new Set(gone.map((g) => g.id));
  const keyIds = live.filter((k) => goneIds.has(k.sandboxId!)).map((k) => k.id);
  const prefixes = await dbGlobal.transaction((tx) => revokeKeyChain(tx, orgId, keyIds));
  for (const p of prefixes) evict(authCacheKey.apiKey(p));
}

function publicKey(r: { id: string; name: string | null; prefix: string; scopes: string[]; sandboxId: string | null;
                       parentKeyId: string | null; createdAt: Date; expiresAt: Date | null }): SandboxKey {
  return {
    id: r.id, name: r.name ?? '', prefix: r.prefix, scopes: r.scopes, sandbox_id: r.sandboxId!,
    parent_key_id: r.parentKeyId, created_at: r.createdAt.toISOString(), expires_at: r.expiresAt!.toISOString(),
  };
}

/** Mint a key confined to `sbx` for the caller `auth`. The /v1 scope gate has already checked
 *  that a confined caller may act on `sbx` (it is the caller's root or a direct child). */
export async function mintSandboxKey(
  auth: AuthCtx, sbx: { id: string; orgId: string }, opts: { name?: string; expiresAt?: Date },
): Promise<MintOutcome> {
  const roots = confinementRoots(auth);
  if (roots.includes(sbx.id)) {
    return { ok: false, status: 403, code: 'key_not_narrower',
      error: `this key is confined to sandbox ${sbx.id}: it mints keys only for that sandbox's direct children` };
  }
  const depth = await sandboxDepth(sbx.id);
  if (depth > DELEGATION_DEPTH_MAX) {
    return { ok: false, status: 409, code: 'delegation_too_deep',
      error: `sandbox ${sbx.id} is ${depth} levels below its root; keys are minted at most ${DELEGATION_DEPTH_MAX} levels down`,
      extra: { depth, max_depth: DELEGATION_DEPTH_MAX } };
  }
  const now = Date.now();
  let parentExpiry: number | null = null;
  if (auth.apiKeyId && auth.apiKeyId.startsWith('key_')) {
    const [own] = await db.select({ expiresAt: apiKeys.expiresAt }).from(apiKeys).where(eq(apiKeys.id, auth.apiKeyId)).limit(1);
    parentExpiry = own?.expiresAt ? own.expiresAt.getTime() : null;
  }
  let expires = opts.expiresAt ? opts.expiresAt.getTime() : now + SANDBOX_KEY_DEFAULT_TTL_MS;
  if (expires <= now) return { ok: false, status: 400, code: 'bad_request', error: 'expires_at must be in the future' };
  expires = Math.min(expires, now + SANDBOX_KEY_MAX_TTL_MS, parentExpiry ?? Infinity);
  if (expires - now < 60_000) {
    return { ok: false, status: 409, code: 'minting_key_expiring',
      error: 'the key making this call expires within a minute; a key minted from it could not outlive it' };
  }
  await revokeKeysOfDeletedSandboxes(sbx.orgId);

  const id = `key_${ulid()}`;
  const pub = b32(8).toLowerCase();
  const token = `pt_live_${pub}_${b32(32).toLowerCase()}`;
  const prefix = `pt_live_${pub}`;
  const hash = await sha256Hex(token);
  const name = (opts.name ?? `sandbox ${sbx.id}`).slice(0, 120);
  const scopes = [`sandbox:${sbx.id}`];
  const refused = await dbGlobal.transaction(async (tx): Promise<MintOutcome | null> => {
    // The lock ordinary mints take (auth.ts), so the counts below and theirs never race.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'apikey-create:' + sbx.orgId}))`);
    const [counts] = await tx.execute(sql`
      SELECT count(*)::int AS org_n, count(*) FILTER (WHERE sandbox_id = ${sbx.id})::int AS sbx_n
        FROM ${apiKeys}
       WHERE org_id = ${sbx.orgId} AND sandbox_id IS NOT NULL AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())`) as any[];
    if (Number(counts?.sbx_n ?? 0) >= SANDBOX_KEYS_PER_SANDBOX) {
      return { ok: false, status: 409, code: 'sandbox_key_limit',
        error: `sandbox ${sbx.id} has ${SANDBOX_KEYS_PER_SANDBOX} live keys, the most it may hold; revoke one to mint another`,
        extra: { limit: SANDBOX_KEYS_PER_SANDBOX } };
    }
    if (Number(counts?.org_n ?? 0) >= DELEGATED_KEYS_PER_ORG) {
      return { ok: false, status: 409, code: 'delegated_key_limit',
        error: `this organization has ${DELEGATED_KEYS_PER_ORG} live sandbox keys, the most it may hold`,
        extra: { limit: DELEGATED_KEYS_PER_ORG } };
    }
    await tx.insert(apiKeys).values({
      id, orgId: sbx.orgId, userId: auth.userId ?? null, prefix, hash, scopes, name,
      expiresAt: new Date(expires), sandboxId: sbx.id,
      parentKeyId: auth.apiKeyId && auth.apiKeyId.startsWith('key_') ? auth.apiKeyId : null,
    });
    return null;
  });
  if (refused) return refused;
  return { ok: true, key: { ...publicKey({
    id, name, prefix, scopes, sandboxId: sbx.id,
    parentKeyId: auth.apiKeyId && auth.apiKeyId.startsWith('key_') ? auth.apiKeyId : null,
    createdAt: new Date(), expiresAt: new Date(expires),
  }), token } };
}

/** The live keys confined to `sandboxId` that were minted through POST /v1/sandboxes/:id/keys. */
export async function listSandboxKeys(orgId: string, sandboxId: string): Promise<SandboxKey[]> {
  const rows = await db.select({
    id: apiKeys.id, name: apiKeys.name, prefix: apiKeys.prefix, scopes: apiKeys.scopes, sandboxId: apiKeys.sandboxId,
    parentKeyId: apiKeys.parentKeyId, createdAt: apiKeys.createdAt, expiresAt: apiKeys.expiresAt,
  }).from(apiKeys).where(and(
    eq(apiKeys.orgId, orgId), eq(apiKeys.sandboxId, sandboxId), isNull(apiKeys.revokedAt),
    sql`(${apiKeys.expiresAt} IS NULL OR ${apiKeys.expiresAt} > now())`,
  )).orderBy(apiKeys.createdAt);
  return rows.map(publicKey);
}

/** Revoke one key confined to `sandboxId`, and every key minted from it. False when no live key
 *  with that id belongs to the sandbox. */
export async function revokeSandboxKey(orgId: string, sandboxId: string, keyId: string): Promise<boolean> {
  const prefixes = await dbGlobal.transaction(async (tx) => {
    const [k] = await tx.select({ id: apiKeys.id }).from(apiKeys).where(and(
      eq(apiKeys.id, keyId), eq(apiKeys.orgId, orgId), eq(apiKeys.sandboxId, sandboxId), isNull(apiKeys.revokedAt),
    )).limit(1);
    if (!k) return null;
    return revokeKeyChain(tx, orgId, [k.id]);
  });
  if (prefixes == null) return false;
  for (const p of prefixes) evict(authCacheKey.apiKey(p));
  return true;
}
