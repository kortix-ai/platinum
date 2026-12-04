// /v1/runners/caches: the org's named runner caches (runners/apiCaches.ts).
// Mounted ahead of /v1/runners (server.ts) because it needs no GitHub App: a
// cache is written only by runner VMs made through POST /v1/sandboxes
// {runner}. Graded as sandboxes (scopes.ts): read to list, write to delete.
// With runners.enabled off it 404s like the rest of /v1/runners.

import { Hono } from 'hono';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { runnersOn } from '../config';
import { scopedSandboxIds } from '../sandboxScope';
import { CACHE_TAG_RE, deleteCache, listCaches } from '../runners/apiCaches';

export const runnerCachesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .use('*', async (c, next) => (runnersOn() ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404)))
  // A `sandbox:<id>` key passes the sandboxes grade (scopes.ts) but is one box's credential: never the org's caches.
  .use('*', async (c, next) => (scopedSandboxIds(c.get('auth').scopes).length
    ? c.json({ error: 'a key scoped to a sandbox cannot read or change the organization\'s runner caches', code: 'insufficient_scope' }, 403)
    : next()))

  .get('/', async (c) => c.json(await listCaches(c.get('auth').orgId)))

  // The next runner with this tag starts from an empty cache. Copies still mounted are discarded when their VM ends.
  .delete('/:tag', async (c) => {
    const auth = c.get('auth'), tag = c.req.param('tag');
    const ok = CACHE_TAG_RE.test(tag) && await deleteCache(auth.orgId, tag);
    await audit(c, 'runner.cache.delete', { resourceType: 'runner_cache', resourceId: tag, status: ok ? 'ok' : 'error' });
    return ok ? c.json({ ok: true, tag }) : c.json({ error: 'cache not found', code: 'not_found' }, 404);
  });
