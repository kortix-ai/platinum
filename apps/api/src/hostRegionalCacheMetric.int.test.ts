// The host heartbeat is the control-plane's only view of the L2 client. Drive
// the real route against real Postgres so a schema-only or host-only change
// cannot silently leave operators blind during a burst or cache-node outage.
//
// Run: DATABASE_URL=... bun test src/hostRegionalCacheMetric.int.test.ts

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './api/hosts';
import { DB_READY, dbTest, intPg } from './test/integration';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_regional_cache_metric_int';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((_err, c) => c.json({ error: 'invalid heartbeat' }, 400));

const counters = {
  hits: 101,
  misses: 23,
  errors: 7,
  circuitSkips: 5,
  bytesRead: 123_456_789,
  fillsQueued: 19,
  fillsCoalesced: 11,
  fillsStored: 17,
  fillsDropped: 2,
  fillErrors: 1,
  corruptions: 3,
  slowResponses: 4,
};

async function heartbeat(regionalCache: unknown): Promise<Response> {
  return app.request(`/h/${HOST}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vms: [], regionalCache }),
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

dbTest('heartbeat persists the complete bounded aggregate without clobbering operator metadata', async () => {
  const before = Date.now();
  expect((await heartbeat(counters)).status).toBe(200);
  const md = await metadata();
  expect(md.regionalCache).toEqual(counters);
  expect(md.cordoned).toBe(true);
  expect(Date.parse(md.regionalCacheAt)).toBeGreaterThanOrEqual(before);
});

dbTest('negative, fractional, incomplete, and unsafe counters reject the whole heartbeat', async () => {
  const lastGood = (await metadata()).regionalCache;
  for (const invalid of [
    { ...counters, errors: -1 },
    { ...counters, hits: 1.5 },
    { ...counters, slowResponses: undefined },
    { ...counters, bytesRead: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    expect((await heartbeat(invalid)).status).not.toBe(200);
    expect((await metadata()).regionalCache).toEqual(lastGood);
  }
});

dbTest('fillsSuppressed is carried, and stays optional so an un-upgraded host still beats', async () => {
  const withSuppressed = { ...counters, fillsSuppressed: 41 };
  expect((await heartbeat(withSuppressed)).status).toBe(200);
  expect((await metadata()).regionalCache).toEqual(withSuppressed);
  // The other twelve counters are required. This one cannot be: a host that
  // predates it would have every heartbeat rejected, and a host whose
  // heartbeats are rejected is a host on its way to `lost`.
  expect((await heartbeat(counters)).status).toBe(200);
  expect((await metadata()).regionalCache).toEqual(counters);
});

dbTest('unknown sensitive-looking fields are stripped instead of entering metadata', async () => {
  expect((await heartbeat({
    ...counters,
    endpoint: 'https://cache.internal',
    bearerToken: 'must-not-persist',
    sha: 'a'.repeat(64),
  })).status).toBe(200);
  expect((await metadata()).regionalCache).toEqual(counters);
});
