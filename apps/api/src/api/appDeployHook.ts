// An app's deploy hook: a secret address, and a POST to it deploys the app as it is, for tools that have no key of ours.
// It grants that deploy and nothing else: it reads nothing, and takes no source, setting or command from the request.
// The owner makes it, is shown it once, and replaces or removes it. Only a hash of its key is kept.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { K, appsEnabled, cfgBool } from '../config';
import { db } from '../db/client';
import { rateCheck } from '../rateLimit';
import { act, deploymentRef, sameAs, uploadGone } from '../apps/deploys';
import { apps, type AppDeployHook } from '../apps/schema';
import { spendRefusal } from '../apps/spend';
import type { AppRow } from '../apps/state';
import { volumeScopeRefusal } from '../apps/volumes';
import { UPLOAD_GONE, gate, loadApp, noRowId, refusals } from './apps';

/** One app's deploys by its hook. A new one takes the place of what still waits, so more than this would build nothing more. */
export const HOOK_PACE = { ratePerS: 1 / 10, burst: 5 };

const hashOf = (key: string) => createHash('sha256').update(key).digest('hex');
const opens = (hook: AppDeployHook | null, key: string): boolean => !!hook && timingSafeEqual(Buffer.from(hook.hash, 'hex'), Buffer.from(hashOf(key), 'hex'));
/** As the owner sees it from then on. */
export const hookView = (hook: AppDeployHook | null) => hook && { created_at: hook.created_at };

/** POST /v1/apps/:id/deploy-hook: makes it, or another in its place, which ends the one before. The one answer that has the address. */
export const makeHook = (c: any) => refusals(c, async () => {
  const no = gate(c); if (no) return no;
  const { app, auth } = await loadApp(c);
  if (!app) return c.json({ error: 'app not found' }, 404);
  const key = randomBytes(32).toString('base64url'), created_at = new Date().toISOString();
  await act(app.id, async (x) => {
    // A deploy mounts the app's volumes, so whoever makes the hook must be allowed to. A key that may mount only some
    // makes one that ends when the volumes change; a person's, or a full key's, goes on.
    const refused = volumeScopeRefusal(auth, x.app.volumes);
    if (refused) throw refused;
    await x.save({ deployHook: { hash: hashOf(key), created_at, ...(limited(auth) ? { volumes: x.app.volumes ?? {} } : {}) } });
  });
  await audit(c, 'app.deploy_hook.create', { resourceType: 'app', resourceId: app.id, sync: true });
  // In the query, not in the path: our own logs have the path of every request. What stands in front of the API can log
  // the query as well, so a tool that can send a header sends the key there (keyOf).
  return c.json({ path: `/v1/apps/${app.id}/deploy-hook/run?key=${key}`, created_at }, 201);
});
const limited = (auth: AuthCtx) => Array.isArray(auth.scopes) && !auth.scopes.includes('*');

/** DELETE /v1/apps/:id/deploy-hook. */
export const removeHook = (c: any) => refusals(c, async () => {
  const no = gate(c); if (no) return no;
  const { app } = await loadApp(c);
  if (!app) return c.json({ error: 'app not found' }, 404);
  const had = await act(app.id, async (x) => { const had = !!x.app.deployHook; if (had) await x.save({ deployHook: null }); return had; });
  if (had) await audit(c, 'app.deploy_hook.delete', { resourceType: 'app', resourceId: app.id, sync: true });
  return c.json({ deploy_hook: null });
});

/** Why a hook does not deploy the app as it is now, or null. */
function notNow(app: AppRow): { error: string; code: string } | null {
  if (app.stoppedAt) return { error: 'the app is stopped', code: 'app_stopped' };
  // As with a push: going back was a person's decision, and what the branch holds now is what they left.
  if (app.autoDeployHold) return { error: 'the app was rolled back; deploy it by hand, or turn deploys on push back on', code: 'rolled_back' };
  if (app.deployHook?.volumes && !sameAs(app.deployHook.volumes, app.volumes ?? {})) return { error: "the app's volumes changed since this deploy hook was made; make another", code: 'volumes_changed' };
  if (app.source.kind === 'image' && !app.source.image) return { error: 'the app has nothing to deploy; set its source first', code: 'no_source' };
  return null;
}

/** The key that came with the request: `Authorization: Bearer`, or `?key=` when there is no such header. */
function keyOf(c: any): string {
  const sent = c.req.header('authorization');
  return sent === undefined ? String(c.req.query('key') ?? '') : /^bearer +(\S+)$/i.exec(sent)?.[1] ?? '';
}

/**
 * POST /v1/apps/:id/deploy-hook/run: PUBLIC, registered before the /v1 auth like the git webhook, so a key of ours in the
 * header is only a wrong one here. Whether the app is not there, has no hook or has another one is not said apart. The body
 * is not read.
 */
export const runHook = (c: any) => refusals(c, async () => {
  const none = () => c.json({ error: 'no such deploy hook', code: 'not_found' }, 404);
  if (!cfgBool(K.APPS_ENABLED)) return none();
  const id = c.req.param('id'), key = keyOf(c);
  const [app] = noRowId(id) || !key ? [] : await db.select().from(apps).where(and(eq(apps.id, id), isNull(apps.deletedAt))).limit(1);
  if (!app || !opens(app.deployHook, key) || !appsEnabled(app.orgId)) return none();
  const pace = rateCheck(`deploy-hook:${app.id}`, HOOK_PACE.ratePerS, HOOK_PACE.burst);
  if (!pace.ok) {
    c.header('retry-after', String(pace.retryAfterS));
    return c.json({ error: 'too many deploys by this hook, try again shortly', code: 'rate_limited' }, 429);
  }
  const refused = await spendRefusal(app.orgId, app.createdBy);
  if (refused) return c.json(refused.body, refused.status);
  return act(app.id, async (x): Promise<Response> => {
    // It was replaced or removed meanwhile.
    if (!opens(x.app.deployHook, key)) return none();
    const no = notNow(x.app);
    if (no) return c.json(no, 409);
    if (await uploadGone(x.app.id, x.app.source, x.tx)) return c.json(UPLOAD_GONE, 409);
    const commit = await x.commitOf(x.app.source);
    return c.json({ queued: true, deployment: deploymentRef(await x.queue({ by: null, trigger: 'hook', createdBy: null, commit })) }, 202);
  });
});
