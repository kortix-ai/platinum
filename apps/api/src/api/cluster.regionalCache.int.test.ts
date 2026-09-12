// POST /v1/admin/hosts/:id/regional-cache and .../hosts/regional-cache —
// the canary toggle for the regional L2 cache, and the heartbeat gate it
// controls (hosts.ts's /:id/heartbeat). Integration because the claim is a
// database fact plus the heartbeat's actual response shape: hosts.regional
// CacheEnabled must be the ONLY thing that decides whether a heartbeat gets
// real endpoints or an explicit `endpoints: []`, and the field must never be
// omitted (an omission would leave a stale client running for up to 45s on
// the host side — see hosts.ts's comment on the gate).
//
// Run: DATABASE_URL=postgres://... bun test src/api/cluster.regionalCache.int.test.ts

import { afterAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeHost } from '../test/factories';
import { clusterRoute } from './cluster';
import { hostsRoute } from './hosts';
import type { AuthCtx } from '../auth';

const pg = intPg(4);
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

const made = { orgs: [] as string[], hosts: [] as string[] };

async function org(): Promise<string> {
  const id = await makeOrg(pg);
  made.orgs.push(id);
  return id;
}
async function host(region: string): Promise<string> {
  const id = await makeHost(pg, { state: 'ready', region });
  made.hosts.push(id);
  return id;
}

function adminApp(orgId: string): Hono<{ Variables: { auth: AuthCtx } }> {
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { orgId, apiKeyId: null, userId: 'regional-cache-int-test', role: 'admin' });
    await next();
  });
  app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
  app.route('/v1/admin', clusterRoute);
  return app;
}

// Heartbeat is host-self-authenticated (hostSelfGuard reads auth.hostId), so
// this harness stubs a 'host' auth bound to the specific id under test.
function hostApp(hostId: string): Hono<{ Variables: { auth: AuthCtx } }> {
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { orgId: '', apiKeyId: `host:${hostId}`, role: 'host', hostId });
    await next();
  });
  app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
  app.route('/internal/hosts', hostsRoute);
  return app;
}

async function json(res: Response): Promise<any> { return await res.json() as any; }

afterAll(async () => {
  for (const id of made.hosts) await pg`DELETE FROM hosts WHERE id = ${id}`;
  for (const id of made.orgs) await cleanupOrg(pg, id);
  await pg.end();
});

describe('regional-cache canary toggle', () => {
  dbTest('per-host toggle flips hosts.regional_cache_enabled and gates the heartbeat topology field', async () => {
    const orgId = await org();
    const region = `region-${uniq('rc')}`;
    const hostId = await host(region);
    const admin = adminApp(orgId);
    const heartbeats = hostApp(hostId);

    const [before] = await pg`SELECT regional_cache_enabled FROM hosts WHERE id = ${hostId}`;
    expect(before.regional_cache_enabled).toBe(false);

    // OFF by default: the heartbeat still returns an explicit empty array,
    // never an omitted field.
    const offBeat = await heartbeats.request(`/internal/hosts/${hostId}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(offBeat.status).toBe(200);
    const offBody = await json(offBeat);
    expect(offBody.regionalCacheConfig).toEqual({ version: 1, region, endpoints: [] });

    const enable = await admin.request(`/v1/admin/hosts/${hostId}/regional-cache`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
    });
    expect(enable.status).toBe(200);
    expect(await json(enable)).toEqual({ id: hostId, regional_cache_enabled: true });

    const [afterOn] = await pg`SELECT regional_cache_enabled FROM hosts WHERE id = ${hostId}`;
    expect(afterOn.regional_cache_enabled).toBe(true);

    // ON, but no ready cache nodes in this region yet: topology is dark for a
    // different reason (no healthy endpoints), but still a real empty array.
    const onBeatNoNodes = await heartbeats.request(`/internal/hosts/${hostId}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(await json(onBeatNoNodes)).toMatchObject({ regionalCacheConfig: { version: 1, region, endpoints: [] } });

    const disable = await admin.request(`/v1/admin/hosts/${hostId}/regional-cache`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    });
    expect(disable.status).toBe(200);
    const [afterOff] = await pg`SELECT regional_cache_enabled FROM hosts WHERE id = ${hostId}`;
    expect(afterOff.regional_cache_enabled).toBe(false);

    const missingHost = await admin.request('/v1/admin/hosts/does-not-exist/regional-cache', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
    });
    expect(missingHost.status).toBe(404);
  });

  dbTest('region-wide toggle flips every host in the region and none outside it', async () => {
    const orgId = await org();
    const region = `region-${uniq('rc-wide')}`;
    const otherRegion = `region-${uniq('rc-other')}`;
    const a = await host(region);
    const b = await host(region);
    const outside = await host(otherRegion);
    const admin = adminApp(orgId);

    const res = await admin.request('/v1/admin/hosts/regional-cache', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ region, enabled: true }),
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ region, regional_cache_enabled: true, host_count: 2 });

    const rows = await pg`SELECT id, regional_cache_enabled FROM hosts WHERE id IN (${a}, ${b}, ${outside})`;
    const byId = Object.fromEntries(rows.map((r: any) => [r.id, r.regional_cache_enabled]));
    expect(byId[a]).toBe(true);
    expect(byId[b]).toBe(true);
    expect(byId[outside]).toBe(false);
  });
});
