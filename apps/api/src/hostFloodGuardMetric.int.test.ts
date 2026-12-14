// The host-agent reports its per-sandbox flood guard on every heartbeat as
// `floodGuard`: whether drop mode really drops (only for sources anti-spoof
// pins to one TAP) or is log-only, and why. Drive the real route against real
// Postgres so the status reaches hosts.metadata instead of being dropped by
// the schema, and so an older agent that does not send it still beats.
//
// Run: DATABASE_URL=... bun test src/hostFloodGuardMetric.int.test.ts

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './api/hosts';
import { DB_READY, dbTest, intPg } from './test/integration';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_flood_guard_metric_int';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((_err, c) => c.json({ error: 'invalid heartbeat' }, 400));

// Exactly what host-agent floodguard.go floodStatus marshals.
const armed = { on: true, mode: 'drop', pinned: 3, logOnly: 0, overPackets: 1200, droppedPackets: 1100 };
const logOnly = {
  on: true, mode: 'drop', pinned: 0, logOnly: 3,
  reason: 'PT_L2_ISOLATION is not enforce, so anti-spoof only counts forged sources',
  overPackets: 1200, droppedPackets: 0,
};
const off = { on: false, pinned: 0, logOnly: 0, overPackets: 0, droppedPackets: 0, removePending: true };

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
           VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.90', 'ready', 8, 16384,
                   500, now(), now(), ${pg.json({ cordoned: true })})`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

dbTest('the flood guard status, log-only reason included, is persisted without clobbering operator keys', async () => {
  const before = Date.now();
  expect((await beat({ floodGuard: armed })).status).toBe(200);
  let md = await metadata();
  expect(md.floodGuard).toEqual(armed);
  expect(md.cordoned).toBe(true);
  expect(Date.parse(md.floodGuardAt)).toBeGreaterThanOrEqual(before);

  expect((await beat({ floodGuard: logOnly })).status).toBe(200);
  md = await metadata();
  expect(md.floodGuard.reason).toContain('not enforce');
  expect(md.floodGuard.logOnly).toBe(3);

  expect((await beat({ floodGuard: off })).status).toBe(200);
  expect((await metadata()).floodGuard).toEqual(off);
});

dbTest('an older agent without floodGuard still beats and leaves the last status', async () => {
  expect((await beat({ floodGuard: armed })).status).toBe(200);
  expect((await beat({})).status).toBe(200);
  expect((await metadata()).floodGuard).toEqual(armed);
});

dbTest('a malformed floodGuard never fails the beat', async () => {
  expect((await beat({ floodGuard: armed })).status).toBe(200);
  for (const bad of [{ on: 'yes' }, 'drop', [1], { pinned: 'x' }, { reason: 'x'.repeat(600) }]) {
    expect((await beat({ floodGuard: bad })).status).toBe(200);
    expect((await metadata()).floodGuard).toEqual(armed);
  }
});

dbTest('null clears the status', async () => {
  expect((await beat({ floodGuard: armed })).status).toBe(200);
  expect((await beat({ floodGuard: null })).status).toBe(200);
  const md = await metadata();
  expect(md.floodGuard).toBeUndefined();
  expect(md.floodGuardAt).toBeUndefined();
});
