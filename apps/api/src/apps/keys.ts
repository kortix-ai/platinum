// API keys bound to an app (appScope.ts), and the OIDC trusts that make them: the app that a new one names, and their
// end when it is deleted.
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { auditRaw } from '../audit';
import { authCacheKey, evict } from '../authCache';
import { recordAuthInvalidations } from '../authInvalidation';
import { dbGlobal } from '../db/global';
import { apiKeys, oidcTrusts } from '../db/schema';
import type { Tx } from './deploys';
import { apps } from './schema';

/**
 * The scope set with every `app:<slug>` turned into `app:<id>` of a live app of `orgId`. An id is never given to another
 * app, a slug is. Throws for an app that the organization does not have, and for a preview: it follows its pull request,
 * and a key for its app reaches it through that one. And for more than one app: a key is bound to one, and ends with it.
 */
export async function resolveAppScopes(orgId: string, scopes: string[]): Promise<string[]> {
  const out = new Set<string>(), bound = new Set<string>();
  for (const scope of scopes) {
    const [, ref, read = ''] = /^app:([^:]+)(:read)?$/.exec(scope) ?? [];
    if (!ref) { out.add(scope); continue; }
    const [app] = await dbGlobal.select({ id: apps.id, previewOf: apps.previewOf }).from(apps)
      .where(and(eq(apps.orgId, orgId), isNull(apps.deletedAt), or(eq(apps.id, ref), eq(apps.slug, ref)))).limit(1);
    if (!app) throw new Error(`app scope "${scope}" names no app of this organization`);
    if (app.previewOf) throw new Error(`app scope "${scope}" names the preview of a pull request; name its app instead`);
    out.add(`app:${app.id}${read}`);
    bound.add(app.id);
  }
  if (bound.size > 1) throw new Error(`an app scope binds a key to one app, and this names ${bound.size}: make a key for each`);
  if (bound.size && out.size > 1) throw new Error('name the app once: app:<id> to change it, or app:<id>:read to only read it');
  return [...out];
}

export type Ended = { keys: { id: string; prefix: string }[]; trusts: { id: string }[] };

/** Revoke the keys that are bound to this app, which `g` has just deleted, and end the OIDC trusts that make such keys. */
export async function endKeysOf(g: Tx, app: { id: string; orgId: string }): Promise<Ended> {
  const named = (scopes: typeof apiKeys.scopes | typeof oidcTrusts.scopes) =>
    sql`(${scopes} @> ${JSON.stringify([`app:${app.id}`])}::jsonb OR ${scopes} @> ${JSON.stringify([`app:${app.id}:read`])}::jsonb)`;
  // DESTROY(app-delete-trusts): oidc_trusts, soft-deleted as their own route does it. Before the keys: this waits for a
  // key that is being made from one (oidc/service.ts exchange holds its row), so that the next statement finds it.
  const trusts = await g.update(oidcTrusts).set({ deletedAt: new Date() })
    .where(and(eq(oidcTrusts.orgId, app.orgId), isNull(oidcTrusts.deletedAt), named(oidcTrusts.scopes))).returning({ id: oidcTrusts.id });
  const keys = await g.update(apiKeys).set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.orgId, app.orgId), isNull(apiKeys.revokedAt), named(apiKeys.scopes))).returning({ id: apiKeys.id, prefix: apiKeys.prefix });
  await recordAuthInvalidations(g, keys.map((k) => authCacheKey.apiKey(k.prefix)));
  return { keys, trusts };
}

/** Once that is committed: this control plane knows them no more, as the others read it from the row above. */
export async function keysEnded(app: { id: string; orgId: string }, ended: Ended): Promise<void> {
  for (const k of ended.keys) evict(authCacheKey.apiKey(k.prefix));
  for (const k of ended.keys) {
    await auditRaw({
      orgId: app.orgId, action: 'apikey.revoked', resourceType: 'apikey', resourceId: k.id, actorType: 'system', status: 'ok',
      metadata: { reason: 'app_deleted', app_id: app.id },
    });
  }
  for (const t of ended.trusts) {
    await auditRaw({
      orgId: app.orgId, action: 'oidc.trust_deleted', resourceType: 'oidc_trust', resourceId: t.id, actorType: 'system', status: 'ok',
      metadata: { reason: 'app_deleted', app_id: app.id },
    });
  }
}
