// OIDC login from any CI: an organization trusts a CI provider's identity
// tokens (a trust: issuer + audience + subject glob + claim globs), and a job
// exchanges its token for a short-lived API key of that organization with the
// trust's scopes. No long-lived secret is stored in the CI system.
//
// The minted key is an ordinary api_keys row (pt_live_ token, sha256 at rest,
// expires_at enforced by authenticate()) carrying oidc_trust_id. That column
// gives these keys their own per-org cap, revokes them all when their trust is
// deleted, and stops them from managing trusts or minting further API keys: a
// five-minute CI token must not turn into a credential that outlives it.

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { dbGlobal } from '../db/global';
import { apiKeys } from '../db/schema';
import { bauthMember, bauthUser } from '../auth/schema';
import { oidcTrusts } from './schema';
import { sha256Hex, b32 } from '../crypto';
import { normalizeScopes } from '../scopes';
import { resolveVolumeScopes } from '../volumeScope';
import { auditRaw } from '../audit';
import { evict, authCacheKey } from '../authCache';
import { recordAuthInvalidations } from '../authInvalidation';
import { revokeKeyChainWhere } from '../sandboxKeys';
import { isOrgTombstoned } from '../orgTombstone';
import { getOrgSuspension } from '../orgSuspension';
import type { AuthCtx } from '../auth';
import { normalizeIssuer, trustProblem, pickTrust, trustPinsToken, claimText, type TrustRow } from './match';
import { verifyOidcToken, decodeUnverified, OidcError, type JwtClaims } from './jwt';

export { OidcError } from './jwt';

export const TTL_MIN_S = 60;
export const TTL_MAX_S = 86_400;
export const TTL_DEFAULT_S = 3_600;
/** Live trusts per organization. */
export const TRUSTS_PER_ORG_MAX = 50;
/** Organizations a refused exchange is written to at most (each one's trust pins the token's tenant). */
export const DENIED_AUDIT_ORGS_MAX = 5;

/** Live OIDC-minted keys per organization: one per running CI job, so far above the ordinary key cap. */
export function oidcKeysPerOrgMax(): number {
  const v = Math.floor(Number(process.env.PT_OIDC_KEYS_PER_ORG_MAX ?? ''));
  return Number.isFinite(v) && v > 0 ? v : 500;
}

export type Trust = typeof oidcTrusts.$inferSelect;

export function publicTrust(t: Trust) {
  return {
    id: t.id, name: t.name, issuer: t.issuer, audience: t.audience,
    subject_pattern: t.subjectPattern, claims: t.claims ?? {}, scopes: t.scopes,
    ttl_seconds: t.ttlSeconds, created_by: t.createdBy,
    created_at: t.createdAt.toISOString(), last_used_at: t.lastUsedAt?.toISOString() ?? null,
  };
}

// ── who may manage trusts ───────────────────────────────────────────────────

/** True when `apiKeyId` was minted by an exchange. Read from the global DB so a fresh key is never missed. */
export async function isOidcMintedKey(apiKeyId: string | null | undefined): Promise<boolean> {
  if (!apiKeyId || !apiKeyId.startsWith('key_')) return false;
  const [row] = await dbGlobal.select({ t: apiKeys.oidcTrustId }).from(apiKeys).where(eq(apiKeys.id, apiKeyId)).limit(1);
  return !!row?.t;
}

/** null when `auth` may create and delete trusts, else the refusal. Org owner/admin (session or their key with '*'), or a platform admin. */
export async function trustManagerRefusal(auth: AuthCtx): Promise<{ status: 403; code: string; error: string } | null> {
  if (auth.role === 'host' || auth.role === 'cache') return { status: 403, code: 'forbidden', error: 'machine credentials cannot manage OIDC trusts' };
  if (auth.oauth) return { status: 403, code: 'oauth_forbidden', error: "managing OIDC trusts needs an API key or a dashboard session, not an OAuth app's token" };
  if (auth.impersonatedBy) return { status: 403, code: 'impersonated_session', error: 'an impersonation session cannot manage OIDC trusts' };
  if (auth.role !== 'admin' && auth.orgRole !== 'owner' && auth.orgRole !== 'admin') {
    return { status: 403, code: 'forbidden', error: 'only an organization owner or admin can manage OIDC trusts' };
  }
  if (auth.apiKeyId && !(auth.scopes ?? ['*']).includes('*')) {
    return { status: 403, code: 'insufficient_scope', error: "managing OIDC trusts needs a key with the '*' scope" };
  }
  if (await isOidcMintedKey(auth.apiKeyId)) {
    return { status: 403, code: 'oidc_key_forbidden', error: 'a key minted by an OIDC exchange cannot manage OIDC trusts' };
  }
  return null;
}

// ── trusts ──────────────────────────────────────────────────────────────────

export type TrustInput = {
  issuer: string; audience: string; subject_pattern: string;
  claims?: Record<string, string>; scopes: string[]; ttl_seconds?: number; name?: string;
};

export class TrustInputError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

/** Validate and canonicalize a trust. Throws TrustInputError. */
export function canonicalTrust(input: TrustInput) {
  let issuer: string;
  try { issuer = normalizeIssuer(input.issuer); }
  catch (e: any) { throw new TrustInputError(400, 'bad_issuer', e.message); }
  const claims = input.claims ?? {};
  if (typeof claims !== 'object' || Array.isArray(claims)) throw new TrustInputError(400, 'bad_trust', 'claims must be an object of claim name to glob');
  const shape = { issuer, audience: input.audience, subjectPattern: input.subject_pattern, claims };
  const problem = trustProblem(shape);
  if (problem) throw new TrustInputError(400, 'bad_trust', problem);
  if (!Array.isArray(input.scopes) || input.scopes.length === 0) throw new TrustInputError(400, 'bad_scope', 'scopes must name at least one scope');
  if (input.scopes.length > 32) throw new TrustInputError(400, 'bad_scope', 'at most 32 scopes');
  let scopes: string[];
  try { scopes = normalizeScopes(input.scopes); }
  catch (e: any) { throw new TrustInputError(400, 'bad_scope', String(e?.message ?? e)); }
  // Machine scopes are minted by host and cache-node registration only (auth.ts).
  if (scopes.some((s) => s === 'host' || s === 'host:*' || s === 'cache' || s === 'cache:*')) {
    throw new TrustInputError(403, 'scope_forbidden', 'machine scopes cannot be granted through an OIDC trust');
  }
  const ttl = input.ttl_seconds ?? TTL_DEFAULT_S;
  if (!Number.isInteger(ttl) || ttl < TTL_MIN_S || ttl > TTL_MAX_S) {
    throw new TrustInputError(400, 'bad_ttl', `ttl_seconds must be an integer from ${TTL_MIN_S} to ${TTL_MAX_S}`);
  }
  const name = input.name === undefined ? null : String(input.name).slice(0, 120);
  return { ...shape, scopes, ttlSeconds: ttl, name };
}

/**
 * Who a trust stands on (oidc_trusts.created_by): the API key the request came
 * with, else the session's person. A key is recorded even when it belongs to a
 * person, so revoking or expiring that key ends the trust's minting, and the
 * person behind it is still checked through the key (trustCreatorRefusal).
 * Recording only the person would let a trust made with a leaked, since
 * revoked key keep minting for as long as its owner stays an admin.
 */
export function trustMaker(auth: Pick<AuthCtx, 'apiKeyId' | 'userId'>): string | null {
  if (auth.apiKeyId?.startsWith('key_')) return auth.apiKeyId;
  return auth.userId ?? null;
}

export async function createTrust(auth: AuthCtx, input: TrustInput): Promise<Trust> {
  const t = canonicalTrust(input);
  // A volume:<name> scope is stored as the volume's id (volumeScope.ts).
  try { t.scopes = await resolveVolumeScopes(auth.orgId, t.scopes); }
  catch (e: any) { throw new TrustInputError(400, 'bad_scope', String(e?.message ?? e)); }
  const id = `oidct_${ulid()}`;
  const created = await dbGlobal.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'oidc-trust:' + auth.orgId}))`);
    const [n] = await tx.execute(sql`SELECT count(*)::int AS n FROM oidc_trusts WHERE org_id = ${auth.orgId} AND deleted_at IS NULL`) as any[];
    if (Number(n?.n ?? 0) >= TRUSTS_PER_ORG_MAX) {
      throw new TrustInputError(409, 'trust_limit', `this organization has ${TRUSTS_PER_ORG_MAX} OIDC trusts, the most it may hold; delete one to add another`);
    }
    const [row] = await tx.insert(oidcTrusts).values({
      id, orgId: auth.orgId, issuer: t.issuer, audience: t.audience, subjectPattern: t.subjectPattern,
      claims: t.claims, scopes: t.scopes, ttlSeconds: t.ttlSeconds, name: t.name,
      createdBy: trustMaker(auth),
    }).returning();
    return row;
  });
  return created;
}

export async function listTrusts(orgId: string): Promise<Trust[]> {
  return dbGlobal.select().from(oidcTrusts)
    .where(and(eq(oidcTrusts.orgId, orgId), isNull(oidcTrusts.deletedAt)))
    .orderBy(oidcTrusts.createdAt);
}

export async function getTrust(orgId: string, id: string): Promise<Trust | null> {
  const [row] = await dbGlobal.select().from(oidcTrusts)
    .where(and(eq(oidcTrusts.id, id), eq(oidcTrusts.orgId, orgId), isNull(oidcTrusts.deletedAt))).limit(1);
  return row ?? null;
}

/**
 * Delete a trust and revoke every live key it minted (and every key minted from
 * those, down the chain). The row lock taken by the UPDATE is the one an
 * exchange's mint takes FOR SHARE, so no key is minted from a trust after its
 * delete commits. Returns the number of keys revoked, or null when not found.
 *
 * The keys are chosen in the database by trust id, never sent back as a list
 * of ids: a busy trust holds one key per CI job it ever admitted, and a list
 * past the driver's parameter limit would fail the statement and roll the
 * delete back. Keys that have already expired are left alone: they
 * authenticate as nobody, and so does every key minted from them (a delegated
 * key never outlives its parent, sandboxKeys.ts).
 */
export async function deleteTrust(orgId: string, id: string): Promise<number | null> {
  const prefixes = await dbGlobal.transaction(async (tx) => {
    // DESTROY(oidc-trust-delete): oidc_trusts, not sandboxes.
    const [t] = await tx.update(oidcTrusts).set({ deletedAt: new Date() })
      .where(and(eq(oidcTrusts.id, id), eq(oidcTrusts.orgId, orgId), isNull(oidcTrusts.deletedAt)))
      .returning({ id: oidcTrusts.id });
    if (!t) return null;
    const revoked = await revokeKeyChainWhere(tx, orgId, sql`oidc_trust_id = ${id} AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > now())`);
    // Inserted in bounded slices (authInvalidation.ts), so the other processes drop them too.
    await recordAuthInvalidations(tx, revoked.map((p) => authCacheKey.apiKey(p)));
    return revoked;
  });
  if (prefixes === null) return null;
  for (const p of prefixes) evict(authCacheKey.apiKey(p));
  return prefixes.length;
}

// ── exchange ────────────────────────────────────────────────────────────────

// Claims worth keeping on the audit row: who ran what, per provider. Values are clipped.
const AUDIT_CLAIMS = [
  // GitHub Actions
  'repository', 'repository_id', 'repository_owner', 'ref', 'sha', 'workflow', 'workflow_ref', 'run_id', 'run_attempt', 'actor', 'event_name', 'environment', 'job_workflow_ref',
  // GitLab
  'project_path', 'project_id', 'namespace_path', 'pipeline_id', 'job_id', 'user_login', 'ref_type',
  // Buildkite
  'organization_slug', 'pipeline_slug', 'build_number', 'build_branch', 'job_id', 'agent_id',
];

function auditClaims(c: JwtClaims): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of AUDIT_CLAIMS) {
    const v = claimText(c[k]);
    if (v !== null) out[k] = v.slice(0, 200);
  }
  return out;
}

export type ExchangeResult = {
  api_key: string; key_id: string; expires_at: string; org_id: string; scopes: string[]; trust_id: string;
};

/**
 * Trusts an exchange looks at: live ones of this issuer naming one of the
 * token's audiences (and of `orgId` when the caller named one). From the
 * global DB, never a lagging replica. No row limit: a shared issuer (GitHub)
 * holds trusts of every customer, and a cap would turn away whichever trusts
 * fell past it. The audiences come from the UNVERIFIED token and only narrow
 * the lookup: pickTrust checks the verified `aud` again.
 */
async function trustsForIssuer(issuer: string, audiences: string[], orgId?: string): Promise<Trust[]> {
  if (!audiences.length) return [];
  return dbGlobal.select().from(oidcTrusts)
    .where(and(
      eq(oidcTrusts.issuer, issuer), isNull(oidcTrusts.deletedAt), inArray(oidcTrusts.audience, audiences),
      orgId ? eq(oidcTrusts.orgId, orgId) : undefined,
    ));
}

/** Whether any organization trusts `issuer` at all: the gate before anything of it is fetched. */
async function issuerHasTrust(issuer: string): Promise<boolean> {
  const [r] = await dbGlobal.select({ id: oidcTrusts.id }).from(oidcTrusts)
    .where(and(eq(oidcTrusts.issuer, issuer), isNull(oidcTrusts.deletedAt))).limit(1);
  return !!r;
}

/** The token's audiences as strings, at most 16 (unverified; a lookup filter only). */
function tokenAudiences(aud: unknown): string[] {
  const list = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
  return [...new Set(list.filter((a): a is string => typeof a === 'string' && a.length > 0 && a.length <= 512))].slice(0, 16);
}

/**
 * Why a trust may no longer mint keys, or null. A trust is the standing word of
 * the owner or admin who made it: once that person has left the organization,
 * lost the owner/admin role, or (for a trust made with an API key) that key was
 * revoked, it mints nothing more, the same rule that makes a removed member's
 * API keys authenticate as nobody (auth.ts). A platform admin's trust stands
 * while they are a platform admin. A trust with no recorded creator stands.
 */
export async function trustCreatorRefusal(t: Pick<Trust, 'orgId' | 'createdBy'>): Promise<string | null> {
  let userId = t.createdBy;
  if (!userId) return null;
  if (userId.startsWith('key_')) {
    const [k] = await dbGlobal.select({ userId: apiKeys.userId, revokedAt: apiKeys.revokedAt, expiresAt: apiKeys.expiresAt })
      .from(apiKeys).where(and(eq(apiKeys.id, userId), eq(apiKeys.orgId, t.orgId))).limit(1);
    if (!k || k.revokedAt || (k.expiresAt && k.expiresAt.getTime() <= Date.now())) return 'the API key that made this trust is revoked or expired';
    if (!k.userId) return null;
    userId = k.userId;
  }
  const [m] = await dbGlobal.select({ role: bauthMember.role }).from(bauthMember)
    .where(and(eq(bauthMember.organizationId, t.orgId), eq(bauthMember.userId, userId))).limit(1);
  if (m && (m.role === 'owner' || m.role === 'admin')) {
    const [u] = await dbGlobal.select({ banned: bauthUser.banned, banExpires: bauthUser.banExpires }).from(bauthUser).where(eq(bauthUser.id, userId)).limit(1);
    if (u?.banned && (!u.banExpires || u.banExpires.getTime() > Date.now())) return 'the person who made this trust is banned';
    return null;
  }
  const [u] = await dbGlobal.select({ role: bauthUser.role }).from(bauthUser).where(eq(bauthUser.id, userId)).limit(1);
  if (u?.role === 'admin') return null;
  return 'the person who made this trust is no longer an owner or admin of the organization';
}

/**
 * Verify `token` and mint a key for the one trust that admits it. `orgId`
 * picks between organizations when the token matches trusts of several.
 * Throws OidcError with an HTTP status and code.
 */
export async function exchange(token: string, opts: { orgId?: string; ip?: string | null } = {}): Promise<ExchangeResult> {
  let trusts: Trust[] = [];
  const audiences = tokenAudiences(decodeUnverified(token).claims.aud);
  const { issuer, claims } = await verifyOidcToken(token, async (iss) => {
    trusts = await trustsForIssuer(iss, audiences, opts.orgId);
    return trusts.length > 0 || await issuerHasTrust(iss);
  });
  const sub = claims.sub as string;
  const picked = pickTrust(trusts as (Trust & TrustRow)[], claims, opts.orgId);
  if (!picked.ok) {
    // Tell the organizations whose trust names this token's tenant that it was
    // turned away: a misconfigured pattern reads as silence otherwise. Only for a
    // VERIFIED token, and never an org that merely shares the issuer and
    // audience: the token's subject, repo, commit and actor belong to its own
    // tenant, and another customer's log is no place for them (trustPinsToken).
    const near = [...new Set(trusts.filter((t) => trustPinsToken(t as Trust & TrustRow, claims)).map((t) => t.orgId))]
      .sort().slice(0, DENIED_AUDIT_ORGS_MAX);
    for (const orgId of near) {
      await auditRaw({
        orgId, action: 'oidc.exchange', resourceType: 'oidc_trust', resourceId: null, status: 'denied',
        actorType: 'system', ip: opts.ip ?? null,
        metadata: { reason: picked.code, issuer, sub: sub.slice(0, 300), claims: auditClaims(claims) },
      });
    }
    if (picked.code === 'ambiguous_org') {
      throw new OidcError(409, 'ambiguous_org',
        `this token matches trusts of ${picked.orgs!.length} organizations; pass org_id to choose one`);
    }
    throw new OidcError(403, 'no_matching_trust', 'no trust admits this token');
  }
  const trust = picked.trust;
  // A deleted or suspended organization must not mint fresh keys.
  if (await isOrgTombstoned(trust.orgId)) throw new OidcError(403, 'organization_deleted', 'this organization has been deleted');
  if (await getOrgSuspension(trust.orgId)) throw new OidcError(403, 'organization_suspended', 'this organization is suspended');
  const gone = await trustCreatorRefusal(trust);
  if (gone) {
    await auditRaw({
      orgId: trust.orgId, action: 'oidc.exchange', resourceType: 'oidc_trust', resourceId: trust.id, status: 'denied',
      actorType: 'system', ip: opts.ip ?? null,
      metadata: { reason: 'trust_creator_gone', detail: gone, issuer, sub: sub.slice(0, 300), claims: auditClaims(claims) },
    });
    throw new OidcError(403, 'trust_creator_gone', `${gone}; an owner or admin must make the trust again`);
  }

  const id = `key_${ulid()}`;
  const pub = b32(8).toLowerCase();
  const apiKey = `pt_live_${pub}_${b32(32).toLowerCase()}`;
  const prefix = `pt_live_${pub}`;
  const hash = await sha256Hex(apiKey);
  const expiresAt = new Date(Date.now() + trust.ttlSeconds * 1000);
  const name = `oidc: ${trust.name ?? trust.id}`.slice(0, 120);
  const cap = oidcKeysPerOrgMax();
  const refused = await dbGlobal.transaction(async (tx) => {
    // The lock every key mint of this org takes (auth.ts, sandboxKeys.ts).
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'apikey-create:' + trust.orgId}))`);
    // FOR SHARE against deleteTrust's UPDATE: a delete that committed first is
    // seen here, and one that comes after waits and then revokes this key too.
    const live = await tx.execute(sql`SELECT 1 FROM oidc_trusts WHERE id = ${trust.id} AND deleted_at IS NULL FOR SHARE`) as any[];
    if (!live.length) return new OidcError(403, 'no_matching_trust', 'no trust admits this token');
    const [n] = await tx.execute(sql`
      SELECT count(*)::int AS n FROM api_keys
       WHERE org_id = ${trust.orgId} AND oidc_trust_id IS NOT NULL AND revoked_at IS NULL
         AND expires_at > now()`) as any[];
    if (Number(n?.n ?? 0) >= cap) {
      return new OidcError(429, 'oidc_key_limit', `this organization has ${cap} live OIDC-minted keys, the most it may hold; they expire on their own`);
    }
    await tx.insert(apiKeys).values({
      id, orgId: trust.orgId, userId: null, prefix, hash, scopes: trust.scopes, name, expiresAt, oidcTrustId: trust.id,
    });
    await tx.update(oidcTrusts).set({ lastUsedAt: new Date() }).where(eq(oidcTrusts.id, trust.id));
    return null;
  });
  if (refused) throw refused;
  // Committed before the key is handed out, as for every other credential mint.
  await auditRaw({
    orgId: trust.orgId, apiKeyId: id, action: 'oidc.exchange', resourceType: 'oidc_trust', resourceId: trust.id,
    status: 'ok', actorType: 'system', ip: opts.ip ?? null,
    metadata: {
      issuer, sub: sub.slice(0, 300), jti: claimText(claims.jti)?.slice(0, 200) ?? null,
      key_id: id, key_prefix: prefix, scopes: trust.scopes, expires_at: expiresAt.toISOString(),
      claims: auditClaims(claims),
    },
  }, { sync: true });
  return { api_key: apiKey, key_id: id, expires_at: expiresAt.toISOString(), org_id: trust.orgId, scopes: trust.scopes, trust_id: trust.id };
}
