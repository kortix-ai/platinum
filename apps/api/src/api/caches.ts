// /v1/caches: volume caches (volcache/service.ts). Experimental and granted per
// organization (config.ts volumeCacheMaxBytes, limits.org_overrides[org].cacheMaxGiB):
// for any other org every route answers 404, as if it did not exist.
//
//   POST   /v1/caches           save a volume's commit as (namespace, key)     caches:write + volumes:read
//   POST   /v1/caches/restore   a new volume from the best entry, or empty     caches:read  + volumes:write
//   GET    /v1/caches           the org's entries, used and max bytes          caches:read
//   DELETE /v1/caches/{id}      delete one entry                               caches:write
//
// A restore's volume is an ordinary volume of the caller: mount it at create
// (`volumes: {"/path": {"volume": id}}`, or exclusive with delete_with_sandbox
// where the org has exclusive mounts, to have it go with the sandbox), keep it,
// delete it.

import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { err } from '../apiError';
import { audit } from '../audit';
import { volumeCacheMaxBytes, volumesAvailable, VOLUMES_UNAVAILABLE_MESSAGE } from '../config';
import { OAUTH_EXCLUDED_SCOPE_RESOURCES } from '../oauth';
import { scopeAllows } from '../scopes';
import { jsonObjectBody } from '../vol/validate';
import { parseSyncMode, serializeVolume } from '../vol/service';
import { volumeNameProblem } from '../vol/paths';
import { VolConflict } from '../vol/commits';
import { authorOf, fail, volumeSpendGate } from './volumes';
import {
  deleteEntry, listEntries, parseKey, parseMaxBytes, parseMaxEntries, parseNamespace, parseRestoreKeys, parseTtl,
  restoreEntry, saveEntry, serializeEntry,
} from '../volcache/service';

type Env = { Variables: { auth: AuthCtx } };

const ENTRY_ID_RE = /^vce_[0-9A-HJKMNP-TV-Z]{26}$/;

function wrap(h: (c: any) => Promise<Response>) {
  return async (c: any) => { try { return await h(c); } catch (e) { return fail(c, e); } };
}

/** 404 for an org without volume caches, before any handler or query. */
async function cacheGate(c: any, next: () => Promise<void>) {
  const auth = c.get('auth') as AuthCtx | undefined;
  if (!auth) return err(c, 404, 'not_found', 'no such route');
  if (!volumesAvailable()) return err(c, 503, 'unavailable', VOLUMES_UNAVAILABLE_MESSAGE);
  if (!volumeCacheMaxBytes(auth.orgId)) return err(c, 404, 'not_found', 'no such route');
  return next();
}

/**
 * The second scope a route needs, beyond what the /v1 gate graded
 * (scopes.ts requiredScope): a restore makes a volume, a save reads one.
 * Unscoped credentials (sessions, ADMIN_TOKEN) have full access.
 */
function secondScope(c: any, resource: 'volumes', action: 'read' | 'write', what: string): Response | null {
  const auth = c.get('auth') as AuthCtx;
  if (!Array.isArray(auth.scopes)) return null;
  if (scopeAllows(auth.scopes, resource, action, auth.oauth ? OAUTH_EXCLUDED_SCOPE_RESOURCES : undefined)) return null;
  return err(c, 403, 'insufficient_scope', `${what} needs the ${resource}:${action} scope too — this API key's scopes are [${auth.scopes.join(', ')}]`, { required: `${resource}:${action}` });
}

export const cachesRoute = new Hono<Env>()
  .use('*', cacheGate)

  .get('/', wrap(async (c) => {
    const auth = c.get('auth');
    const ns = c.req.query('namespace');
    return c.json(await listEntries(auth.orgId, ns ? parseNamespace(ns) : null));
  }))

  .post('/', wrap(async (c) => {
    const refused = secondScope(c, 'volumes', 'read', 'saving a volume into a cache');
    if (refused) return refused;
    const blocked = await volumeSpendGate(c);
    if (blocked) return blocked;
    const auth = c.get('auth');
    const body = await jsonObjectBody(c.req, { allowEmpty: false });
    if (typeof body.volume !== 'string' || !body.volume) throw new VolConflict(400, 'bad_request', 'volume (a volume id or name) is required');
    if (body.ref !== undefined && (typeof body.ref !== 'string' || !body.ref)) throw new VolConflict(400, 'bad_request', 'ref must be a commit id, a tag or head');
    const input = {
      namespace: parseNamespace(body.namespace), key: parseKey(body.key), volume: body.volume, ref: body.ref,
      ttlSeconds: parseTtl(body.ttl_seconds), maxEntries: parseMaxEntries(body.max_entries), maxBytes: parseMaxBytes(body.max_bytes),
    };
    const t0 = Date.now();
    const { entry, evicted } = await saveEntry(auth.orgId, authorOf(auth), input);
    console.log(`[cache] save org=${auth.orgId} ns=${entry.namespace} key=${entry.key} entry=${entry.id} bytes=${entry.sizeBytes} evicted=${evicted.length} ms=${Date.now() - t0}`);
    await audit(c, 'cache.save', { resourceType: 'cache_entry', resourceId: entry.id, metadata: {
      namespace: entry.namespace, key: entry.key, volume: entry.sourceVolumeId, commit_id: entry.sourceCommitId, size_bytes: Number(entry.sizeBytes), evicted,
    } });
    return c.json({ ...serializeEntry(entry), evicted }, 201);
  }))

  .post('/restore', wrap(async (c) => {
    const refused = secondScope(c, 'volumes', 'write', 'restoring a cache entry into a new volume');
    if (refused) return refused;
    const blocked = await volumeSpendGate(c);
    if (blocked) return blocked;
    const auth = c.get('auth');
    const body = await jsonObjectBody(c.req, { allowEmpty: false });
    const namespace = parseNamespace(body.namespace);
    const key = body.key === undefined || body.key === null ? null : parseKey(body.key);
    const restoreKeys = parseRestoreKeys(body.restore_keys);
    if (!key && !restoreKeys.length) throw new VolConflict(400, 'bad_request', 'key or restore_keys is required');
    const nameProblem = volumeNameProblem(body.name);
    if (nameProblem) throw new VolConflict(400, 'bad_request', `name: ${nameProblem}`);
    const syncMode = parseSyncMode(body.sync_mode);
    if (!syncMode) throw new VolConflict(400, 'bad_request', 'sync_mode must be "drive" or "git"');
    const t0 = Date.now();
    const r = await restoreEntry(auth.orgId, authorOf(auth), { namespace, key, restoreKeys, name: body.name, syncMode });
    const ms = Date.now() - t0;
    console.log(`[cache] restore org=${auth.orgId} ns=${namespace} hit=${r.hit} entry=${r.entry?.id ?? '-'} volume=${r.volume.id} ms=${ms}`);
    await audit(c, 'cache.restore', { resourceType: 'volume', resourceId: r.volume.id, metadata: {
      namespace, key, hit: r.hit, entry: r.entry?.id ?? null, entry_key: r.entry?.key ?? null, ms,
    } });
    return c.json({ hit: r.hit, entry: r.entry ? serializeEntry(r.entry) : null, volume: serializeVolume(r.volume) }, 201);
  }))

  .delete('/:id', wrap(async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (!ENTRY_ID_RE.test(id) || !(await deleteEntry(auth.orgId, id))) return err(c, 404, 'cache_entry_not_found', 'cache entry not found');
    await audit(c, 'cache.delete', { resourceType: 'cache_entry', resourceId: id });
    return c.body(null, 204);
  }));
