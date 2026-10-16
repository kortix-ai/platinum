// The host-agent reports its guest-to-host INPUT chain (pt_guest_in) on every
// heartbeat as `guestInput`. Drive the real route against real Postgres so the
// status reaches hosts.metadata (and so the admin hosts view, which returns
// h.*) instead of being dropped by the schema, and so an older agent that does
// not send it, or a newer one that sends more, still beats.
//
// Run: DATABASE_URL=... bun test src/hostGuestInputMetric.int.test.ts

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './api/hosts';
import { DB_READY, dbTest, intPg } from './test/integration';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_guest_input_metric_int';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((_err, c) => c.json({ error: 'invalid heartbeat' }, 400));

// Exactly what host-agent guestinput.go guestInputStatus marshals.
const enforce = { mode: 'enforce', tag: 'pt-gin 358392c9' };
const audit = { mode: 'audit', tag: 'pt-gin 1a2b3c4d', extraTcp: ['5000', '7470'], skipped: ['PT_GUEST_INPUT=off'] };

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
           VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.89', 'ready', 8, 16384,
                   500, now(), now(), ${pg.json({ cordoned: true })})`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

dbTest('the guest input status is persisted into hosts.metadata without clobbering operator keys', async () => {
  const before = Date.now();
  expect((await beat({ guestInput: enforce })).status).toBe(200);
  const md = await metadata();
  expect(md.guestInput).toEqual(enforce);
  expect(md.cordoned).toBe(true);
  expect(Date.parse(md.guestInputAt)).toBeGreaterThanOrEqual(before);

  expect((await beat({ guestInput: audit })).status).toBe(200);
  expect((await metadata()).guestInput).toEqual(audit);
});

dbTest('an apply error and fields a newer agent adds (counters) ride along', async () => {
  const failing = { mode: 'enforce', tag: 'pt-gin 358392c9', error: 'apply guest input chain: exit status 1', counters: { packets: 12, bytes: 840 }, mtu: 1500 };
  expect((await beat({ guestInput: failing })).status).toBe(200);
  expect((await metadata()).guestInput).toEqual(failing);
});

dbTest('an older agent without guestInput still beats and leaves the last status in place', async () => {
  expect((await beat({ guestInput: enforce })).status).toBe(200);
  const res = await beat({});
  expect(res.status).toBe(200);
  expect((await metadata()).guestInput).toEqual(enforce);
});

dbTest('a malformed guestInput never fails the beat; it is dropped and the last good status kept', async () => {
  expect((await beat({ guestInput: enforce })).status).toBe(200);
  for (const bad of [{ mode: 7 }, 'enforce', [1], { counters: { packets: 'x' } }, { mode: 'x'.repeat(100) }]) {
    expect((await beat({ guestInput: bad })).status).toBe(200);
    expect((await metadata()).guestInput).toEqual(enforce);
  }
});

dbTest('null clears the status', async () => {
  expect((await beat({ guestInput: enforce })).status).toBe(200);
  expect((await beat({ guestInput: null })).status).toBe(200);
  const md = await metadata();
  expect(md.guestInput).toBeUndefined();
  expect(md.guestInputAt).toBeUndefined();
});
