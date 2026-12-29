// API keys bound to an app (appScope.ts): the app that a new one names, and their end when it is deleted.
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { auditRaw } from '../audit';
import { authCacheKey, evict } from '../authCache';
import { recordAuthInvalidations } from '../authInvalidation';
import { dbGlobal } from '../db/global';
import { apiKeys } from '../db/schema';
import type { Tx } from './deploys';
import { apps } from './schema';

/**
 * The scope set with every `app:<slug>` turned into `app:<id>` of a live app of `orgId`. An id is never given to another
 * app, a slug is. Throws for an app that the organization does not have, and for a preview: it follows its pull request,
 * and a key for its app reaches it through that one.
 */
export async function resolveAppScopes(orgId: string, scopes: string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const scope of scopes) {
    const [, ref, read = ''] = /^app:([^:]+)(:read)?$/.exec(scope) ?? [];
    if (!ref) { out.add(scope); continue; }
    const [app] = await dbGlobal.select({ id: apps.id, previewOf: apps.previewOf }).from(apps)
      .where(and(eq(apps.orgId, orgId), isNull(apps.deletedAt), or(eq(apps.id, ref), eq(apps.slug, ref)))).limit(1);
    if (!app) throw new Error(`app scope "${scope}" names no app of this organization`);
    if (app.previewOf) throw new Error(`app scope "${scope}" names the preview of a pull request; name its app instead`);
    out.add(`app:${app.id}${read}`);
  }
  return [...out];
}

export type EndedKey = { id: string; prefix: string };

/** Revoke the keys that name this app, which `g` has just deleted, and no other app that is still there. */
export async function endKeysOf(g: Tx, app: { id: string; orgId: string }): Promise<EndedKey[]> {
  const ended = await g.update(apiKeys).set({ revokedAt: new Date() }).where(and(
    eq(apiKeys.orgId, app.orgId), isNull(apiKeys.revokedAt),
    sql`(${apiKeys.scopes} @> ${JSON.stringify([`app:${app.id}`])}::jsonb OR ${apiKeys.scopes} @> ${JSON.stringify([`app:${app.id}:read`])}::jsonb)`,
    sql`NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${apiKeys.scopes}) named JOIN ${apps} a ON a.id = split_part(named, ':', 2) WHERE a.org_id = ${app.orgId} AND a.deleted_at IS NULL)`,
  )).returning({ id: apiKeys.id, prefix: apiKeys.prefix });
  await recordAuthInvalidations(g, ended.map((k) => authCacheKey.apiKey(k.prefix)));
  return ended;
}

/** Once that is committed: this control plane knows them no more, as the others read it from the row above. */
export async function keysEnded(app: { id: string; orgId: string }, ended: EndedKey[]): Promise<void> {
  for (const k of ended) evict(authCacheKey.apiKey(k.prefix));
  for (const k of ended) {
    await auditRaw({
      orgId: app.orgId, action: 'apikey.revoked', resourceType: 'apikey', resourceId: k.id, actorType: 'system', status: 'ok',
      metadata: { reason: 'app_deleted', app_id: app.id },
    });
  }
}
