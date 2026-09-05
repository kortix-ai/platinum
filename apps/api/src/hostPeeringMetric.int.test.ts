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
const HOST = 'host_peering_metric_int';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((_err, c) => c.json({ error: 'invalid heartbeat' }, 400));

const counters = {
  groupsWanted: 2, groupsResolved: 1, membersSkipped: 3,
  pairsAdded: 2, pairsDeleted: 0, ipsAdded: 2, ipsDeleted: 0, failures: 0,
};

async function heartbeat(peering: unknown): Promise<Response> {
  return app.request(`/h/${HOST}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vms: [], peering }),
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

dbTest("heartbeat persists the host's peer reconciliation counters without clobbering operator metadata", async () => {
  const before = Date.now();
  expect((await heartbeat(counters)).status).toBe(200);
  const md = await metadata();
  expect(md.peering).toEqual(counters);
  expect(md.cordoned).toBe(true);
  expect(Date.parse(md.peeringAt)).toBeGreaterThanOrEqual(before);
});

dbTest('negative, fractional, incomplete, and unsafe counters reject the whole heartbeat', async () => {
  const lastGood = (await metadata()).peering;
  for (const invalid of [
    { ...counters, failures: -1 },
    { ...counters, groupsResolved: 1.5 },
    { ...counters, membersSkipped: undefined },
    { ...counters, pairsAdded: Number.MAX_SAFE_INTEGER + 1 },
    { ...counters, at: 'x'.repeat(41) },
  ]) {
    expect((await heartbeat(invalid)).status).not.toBe(200);
    expect((await metadata()).peering).toEqual(lastGood);
  }
});

dbTest('the reconciliation timestamp is carried, and stays optional so a host that has not reconciled yet still beats', async () => {
  const stamped = { ...counters, at: '2026-09-05T00:00:00Z', lastError: 'pair pt-a . pt-b: exit status 1: Error: No such file or directory' };
  expect((await heartbeat(stamped)).status).toBe(200);
  expect((await metadata()).peering).toEqual(stamped);
  expect((await heartbeat(counters)).status).toBe(200);
});
