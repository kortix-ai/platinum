// /v1/runners/caches: the org's named runner caches (runners/apiCaches.ts),
// and /v1/runners/live: its live runner counts and limits (below).
// Mounted ahead of /v1/runners (server.ts) because it needs no GitHub App: a
// cache is written only by runner VMs made through POST /v1/sandboxes
// {runner}. Graded as sandboxes (scopes.ts): read to list, write to delete.
// With runners.enabled off it 404s like the rest of /v1/runners.

import { Hono } from 'hono';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { apiRunnerCaps, orgMaxRunners, runnersOn } from '../config';
import { scopedSandboxIds } from '../sandboxScope';
import { CACHE_TAG_RE, deleteCache, listCaches } from '../runners/apiCaches';
import { regionRunnerCounts } from '../runners/apiRunners';
import { NO_PEERS, peerRunnerCounts } from '../runners/runnerPeers';
import { ORG_MAX_RUNNERS } from '../runners/vm';
import { wantsAllRegions } from '../regionFanout';
import { publicRegionForDatacenter } from '../regions';
import { PT_REGION } from '../cpRegion';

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

// GET /v1/runners/live: the org's live runner VMs and its runner limits.
// This region's by default; ?regions=all adds every other region the org may
// use (runners/runnerPeers.ts), which is also how a runner create in one
// region counts the org's runners in the others. Graded as sandboxes:read
// (scopes.ts). Counts only: the same numbers a runner_limit refusal states.
export const runnerLiveRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .use('*', async (c, next) => (runnersOn() ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404)))
  .get('/', async (c) => {
    const orgId = c.get('auth').orgId;
    const [here, there] = await Promise.all([
      regionRunnerCounts(orgId),
      wantsAllRegions(c) ? peerRunnerCounts(c, orgId) : Promise.resolve(NO_PEERS),
    ]);
    const caps = apiRunnerCaps(orgId);
    return c.json({
      region: publicRegionForDatacenter(PT_REGION) ?? PT_REGION ?? null,
      api_runners: here.api + there.counts.api,
      runners: here.all + there.counts.all,
      limits: { api_runners: caps.maxConcurrent, api_runner_vcpus: caps.maxVcpu, runners: orgMaxRunners(orgId, ORG_MAX_RUNNERS) },
      ...(wantsAllRegions(c) ? { regions: { unavailable: there.unavailable } } : {}),
    });
  });
