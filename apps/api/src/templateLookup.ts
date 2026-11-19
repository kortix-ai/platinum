// Shared unchanged create-template lookup, used by the authorized request opening.
import { getTableColumns, sql as sqlExpr } from 'drizzle-orm';
import { db } from './db/client';
import { templates } from './db/schema';
import type { AuthCtx } from './auth';
import { isCrossOrgActor } from './api/_helpers';

// Template lookup cache — templates change rarely. 5 s TTL on the lookup-by-key cuts
// ~2 ms off each /v1/sandboxes create. Keyed by (org, user-supplied template name OR id).
// The org MUST be part of the key: template names are per-org unique (not global —
// see migration 0013 / #88), so two orgs can own a live row under the same content-
// addressed name (kortix-default-<hash>). A name-only cache key would serve one
// org's row to another org's caller (cross-tenant) — and, before this fix, that is
// exactly the class of bug that 404'd every kortix-dev spawn once the kortix org
// built the same-named template.
const tplCache = new Map<string, { row: any; expires: number }>();
const TPL_CACHE_TTL_MS = 5000;
/**
 * Every template column but build_logs and build_spec, for the template a
 * create resolves. The logs are a build's whole output: ~137 KB of text for a
 * busy template, read on every lookup a create missed the cache with and used by
 * nothing on this path (~34 KB/s of billed PlanetScale egress, prod 2026-11-05,
 * [db.egress]). The spec is the same cost on the create itself: 119 KB for a
 * VULCAN runner template, whose cache miss took 75 ms at p50 against 17-29 ms for
 * a template with no spec (prod 2026-11-06). Create needs it only to judge a
 * removed celld env name, which reads it for that one case.
 * getTableColumns for the same reason as SANDBOX_LIST_COLUMNS: a new column is
 * included without anyone remembering to add it here. tplCache holds `any`, so a
 * caller reading an omitted column gets undefined, not a type error.
 */
const { buildLogs: _omitBuildLogs, buildSpec: _omitBuildSpec, ...TEMPLATE_LOOKUP_COLUMNS } = getTableColumns(templates);

// Only an uncached read's exact row can replace a second caps read. Do not
// serialize this evidence or put it in tplCache: ordinary cache hits are never
// fresh observations, even if a different request just refreshed that cache.
const freshRows = new WeakMap<object, number>();
export const TEMPLATE_OBSERVATION_REUSE_MS = 250;
export function hasFreshTemplateObservation(row: unknown): boolean {
  if (!row || typeof row !== 'object') return false;
  const asked = freshRows.get(row);
  return asked !== undefined && performance.now() - asked < TEMPLATE_OBSERVATION_REUSE_MS;
}

/**
 * The platform's own (org_id IS NULL) ready template of this name, or null.
 * For a managed runner (a cell's pt-celld), where an org's same-named row must
 * not win the way it does for an ordinary by-name lookup. Uncached: a cell
 * create is rare and must see a runner swap at once.
 */
export async function lookupGlobalReadyTemplate(name: string) {
  const n = (name ?? '').trim();
  if (!n) return null;
  const [row] = await db.select(TEMPLATE_LOOKUP_COLUMNS).from(templates)
    .where(sqlExpr`LOWER(name) = LOWER(${n}) AND state = 'ready' AND org_id IS NULL`)
    .orderBy(sqlExpr`created_at DESC`)
    .limit(1);
  return row ?? null;
}

export async function lookupTemplate(key: string, auth: AuthCtx) {
  return lookupTemplateRow(key, auth, false);
}
export async function lookupFreshTemplate(key: string, auth: AuthCtx) {
  return lookupTemplateRow(key, auth, true);
}
async function lookupTemplateRow(key: string, auth: AuthCtx, freshCaps: boolean) {
  const asked = performance.now();
  // Normalize for cache so 'Kortix-Computer' and 'kortix-computer' don't both
  // miss. ID match stays case-sensitive (ULIDs are case-sensitive); name uses
  // LOWER both sides.
  const k = (key ?? '').trim();
  // Bare ADMIN_TOKEN super-admin (no session) resolves cross-org; everyone else
  // (org users AND cookie-session admins) is scoped to their active org. Keep the
  // cache bucket in lockstep with the query scope below.
  const crossOrg = isCrossOrgActor(auth);
  const scopeKey = crossOrg ? '*' : auth.orgId;
  const cacheKey = `${scopeKey}:${k.toLowerCase()}`;
  const hit = tplCache.get(cacheKey);
  if (!freshCaps && hit && hit.expires > Date.now()) return hit.row;
  // ORG SCOPE. A by-name lookup must resolve to a template the CALLER can use:
  // its own-org row, or a global/admin row (org_id IS NULL). It must NEVER pick a
  // different org's same-named row — names are per-org unique, so ordering by
  // created_at alone would otherwise return the wrong org's newer duplicate and
  // the downstream isolation check would 404 it (the #88 regression). Own-org rows
  // rank ahead of globals so a tenant override wins over a shared vendor template.
  // The bare ADMIN_TOKEN super-admin sees every org (crossOrg), matching orgScope().
  const orgFilter = crossOrg
    ? sqlExpr`true`
    : sqlExpr`(org_id = ${auth.orgId} OR org_id IS NULL)`;
  // Own-org rows outrank globals — but ONLY for org-scoped callers. crossOrg
  // (bare ADMIN_TOKEN) has no org preference, so the rank term is OMITTED, not
  // replaced by a placeholder: Postgres rejects EVERY constant in ORDER BY — a
  // bare integer is a positional column ref (`ORDER BY 0` → "position 0 is not
  // in select list") and any non-integer constant (`ORDER BY NULL`) throws
  // "non-integer constant in ORDER BY". So we drop the term from the list.
  // (`ORDER BY 0` here 500'd every super-admin by-name lookup, incl. apps
  // rollout bootVm.) Spread `orgRankCols` into orderBy: 1 element or 0.
  const orgRankCols = crossOrg
    ? []
    : [sqlExpr`CASE WHEN org_id = ${auth.orgId} THEN 0 ELSE 1 END`];
  // Multiple templates can share a name as rebuilds happen (v1 → v2 → v3,
  // older marked `deprecated`). The lookup wants:
  //   - by name: most-recent ready template with that name, in the caller's scope
  //   - by id: that specific row, BUT if it's deprecated transparently swap
  //     in the most-recent ready sibling with the same name (callers usually
  //     pin an id once in a config and don't want to chase rebuilds)
  // Without this redirect, a deprecated-id lookup 409s with "template not
  // ready" — surprising and forces every consumer to track template lineage.
  const [direct] = await db.select(TEMPLATE_LOOKUP_COLUMNS).from(templates)
    .where(sqlExpr`(LOWER(name) = LOWER(${k}) OR id = ${k}) AND state IN ('ready', 'building') AND ${orgFilter}`)
    .orderBy(...orgRankCols, sqlExpr`CASE state WHEN 'ready' THEN 0 WHEN 'building' THEN 1 ELSE 2 END`, sqlExpr`created_at DESC`)
    .limit(1);
  let row = direct;
  if (!row) {
    // Fallback: maybe the caller pinned an id that's now deprecated. Pull
    // that row (respecting org scope), find a ready sibling under the same name.
    const [deprecated] = await db.select(TEMPLATE_LOOKUP_COLUMNS).from(templates)
      .where(sqlExpr`id = ${k} AND ${orgFilter}`).limit(1);
    if (deprecated) {
      const [sibling] = await db.select(TEMPLATE_LOOKUP_COLUMNS).from(templates)
        .where(sqlExpr`name = ${deprecated.name} AND state IN ('ready', 'building') AND ${orgFilter}`)
        .orderBy(...orgRankCols, sqlExpr`CASE state WHEN 'ready' THEN 0 ELSE 1 END`, sqlExpr`created_at DESC`)
        .limit(1);
      row = sibling;
    }
  }
  if (freshCaps) {
    if (row) freshRows.set(row, asked);
  } else {
    tplCache.set(cacheKey, { row, expires: Date.now() + TPL_CACHE_TTL_MS });
  }
  return row;
}

