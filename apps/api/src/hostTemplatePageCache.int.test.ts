// The host agent advertises templatePageCacheV on every beat (with volV) and
// marks each snapshot template it baked with the guest page cache kept
// (snapshotTemplates[].pageCacheKept). The seed baker reads both from
// hosts.metadata to re-bake a browser snapshot an older agent baked with the
// cache dropped (seedBaker.ts pageCacheRebakeStep). Drive the real route against
// real Postgres: both must survive the schema, and the capability must go away
// when a rolled-back agent stops sending it, like volPrewarmV.
//
// Run: DATABASE_URL=... bun test src/hostTemplatePageCache.int.test.ts

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './api/hosts';
import { DB_READY, dbTest, intPg } from './test/integration';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_template_page_cache_int';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((_err, c) => c.json({ error: 'invalid heartbeat' }, 400));

async function beat(extra: Record<string, unknown>): Promise<Response> {
  return app.request(`/h/${HOST}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vms: [], cpuUsedPct: 1, ...extra }),
  });
}

async function metadata(): Promise<any> {
  const [row] = await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`;
  return row?.metadata ?? {};
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                              disk_total_gb, last_heartbeat, created_at, metadata)
           VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.88', 'ready', 8, 16384,
                   500, now(), now(), ${pg.json({ cordoned: true })})`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

// Exactly what host-agent presence.go scanSnapshotTemplates marshals.
const snaps = [{ name: 'stateful-tpl_kept', pageCacheKept: true }, { name: 'stateful-tpl_dropped' }];

dbTest('the capability and the per-snapshot mark are stored in hosts.metadata', async () => {
  expect((await beat({ volV: 1, templatePageCacheV: 1, snapshotTemplates: snaps })).status).toBe(200);
  const md = await metadata();
  expect(md.templatePageCacheV).toBe(1);
  expect(md.snapshotTemplates).toEqual(snaps);
  expect(md.cordoned).toBe(true);
});

dbTest('a beat with volV and without the capability (a rolled-back agent) drops it', async () => {
  expect((await beat({ volV: 1, templatePageCacheV: 1 })).status).toBe(200);
  expect((await metadata()).templatePageCacheV).toBe(1);
  expect((await beat({ volV: 1, snapshotTemplates: [{ name: 'stateful-tpl_dropped' }] })).status).toBe(200);
  const md = await metadata();
  expect(md).not.toHaveProperty('templatePageCacheV');
  expect(md.snapshotTemplates).toEqual([{ name: 'stateful-tpl_dropped' }]);
});

dbTest('a beat that carries neither (an agent before volumes) leaves the capability alone', async () => {
  expect((await beat({ volV: 1, templatePageCacheV: 1 })).status).toBe(200);
  expect((await beat({})).status).toBe(200);
  expect((await metadata()).templatePageCacheV).toBe(1);
});
