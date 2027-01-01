// CAS tier stats: the heartbeat's cumulative casTierTotals become hourly
// increases, restarts are recognised, and the admin read sums a window.
//
// Run: DATABASE_URL=... bun test src/hostCasTierStats.int.test.ts

import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { hostsRoute } from './api/hosts';
import { cacheNodesAdminRoute } from './api/cacheNodes';
import { casTierDelta, CasTierTotalsBody, purgeCasTierStats, type CasTierTotals } from './hostCasTierStats';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeHost } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let host = '';
let quietHost = '';
let role = 'host';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role, hostId: host, apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.route('/admin', cacheNodesAdminRoute);

const INSTANCE_A = 'agent-instance-aaaaaaaa';
const INSTANCE_B = 'agent-instance-bbbbbbbb';

// The pre-class wire shape: an older agent's beat, which must still ingest.
const zero = {
  materializes: 0, l1: 0, l2: 0, s3: 0, trash: 0, zeroed: 0,
  l2Attempts: 0, l2Misses: 0, l2Timeouts: 0, l2Errors: 0, s3Attempts: 0, s3Errors: 0,
  bytesL2: 0, bytesS3: 0, bytesTrash: 0,
};
// Defaults fill the per-class fields an older agent leaves out.
const totals = (t: Partial<CasTierTotals>): CasTierTotals => CasTierTotalsBody.parse({ ...zero, ...t });

async function beat(casTierTotals: unknown, agentInstanceId = INSTANCE_A): Promise<Response> {
  role = 'host';
  return app.request(`/h/${host}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ownedSandboxes: [], agentInstanceId, casTierTotals }),
  });
}

async function hourly(hostId = host): Promise<any[]> {
  return pg!`SELECT * FROM host_cas_tier_hourly WHERE host_id = ${hostId} ORDER BY hour`;
}

async function stats(window?: string, asRole = 'admin'): Promise<Response> {
  role = asRole;
  return app.request(`/admin/cache-nodes/tier-stats${window ? `?window=${window}` : ''}`);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  host = await makeHost(pg, { state: 'ready' });
  quietHost = await makeHost(pg, { state: 'ready' });
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_cas_tier_hourly WHERE host_id IN (${host}, ${quietHost})`;
  await pg`DELETE FROM host_cas_tier_cursor WHERE host_id IN (${host}, ${quietHost})`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id IN (${host}, ${quietHost})`.catch(() => {});
  await pg.end();
});

test('delta: increase since the cursor, whole value on a new instance or a counter going backwards', () => {
  const cur = { agentInstanceId: INSTANCE_A, totals: totals({ l1: 10, s3: 4 }) };
  expect(casTierDelta(cur, INSTANCE_A, totals({ l1: 15, s3: 4 }))).toEqual({ delta: totals({ l1: 5 }), reset: false });
  expect(casTierDelta(cur, INSTANCE_B, totals({ l1: 3 }))).toEqual({ delta: totals({ l1: 3 }), reset: true });
  expect(casTierDelta(cur, INSTANCE_A, totals({ l1: 20, s3: 1 }))).toEqual({ delta: totals({ l1: 20, s3: 1 }), reset: true });
  expect(casTierDelta(null, INSTANCE_A, totals({ l2: 7 }))).toEqual({ delta: totals({ l2: 7 }), reset: true });
});

dbTest('first beat writes the whole cumulative value, the next only its increase', async () => {
  expect((await beat(totals({ materializes: 1, l1: 100, l2: 20, s3: 5 }))).status).toBe(200);
  let rows = await hourly();
  expect(rows).toHaveLength(1);
  expect([Number(rows[0].l1), Number(rows[0].l2), Number(rows[0].s3)]).toEqual([100, 20, 5]);

  expect((await beat(totals({ materializes: 2, l1: 130, l2: 20, s3: 9, l2Attempts: 4, l2Timeouts: 4 }))).status).toBe(200);
  rows = await hourly();
  expect(rows).toHaveLength(1);
  expect([Number(rows[0].materializes), Number(rows[0].l1), Number(rows[0].s3), Number(rows[0].l2_timeouts)]).toEqual([2, 130, 9, 4]);
});

dbTest('an agent restart counts the new totals from zero, not as a negative increase', async () => {
  await beat(totals({ l1: 500 }));
  expect((await beat(totals({ l1: 40 }), INSTANCE_B)).status).toBe(200);
  const [row] = await hourly();
  expect(Number(row.l1)).toBe(540);
  const [cur] = await pg!`SELECT agent_instance_id, l1 FROM host_cas_tier_cursor WHERE host_id = ${host}`;
  expect(cur.agent_instance_id).toBe(INSTANCE_B);
  expect(Number(cur.l1)).toBe(40);
});

dbTest('an unchanged beat adds nothing, and a beat without the block writes nothing', async () => {
  await beat(totals({ s3: 3 }));
  const before = await hourly();
  await beat(totals({ s3: 3 }));
  expect((await beat(undefined)).status).toBe(200);
  const after = await hourly();
  expect(Number(after[0].s3)).toBe(3);
  expect(after[0].updated_at).toEqual(before[0].updated_at);
});

dbTest('a malformed block is dropped and the beat is still accepted', async () => {
  expect((await beat({ l1: -1 })).status).toBe(200);
  expect(await hourly()).toHaveLength(0);
});

dbTest('tier-stats: super-admin only, known windows only', async () => {
  expect((await stats('24h', 'org')).status).toBe(403);
  expect((await stats('30m')).status).toBe(400);
  expect((await stats()).status).toBe(200);
});

dbTest('tier-stats sums the window, derives L2 hits, and lists a host that has never reported', async () => {
  await beat(totals({ materializes: 3, l1: 80, l2: 15, s3: 5, l2Attempts: 20, l2Misses: 1, l2Timeouts: 2, l2Errors: 1 }));
  // Older rows: one inside 7d but outside 24h, one outside both.
  await pg!`INSERT INTO host_cas_tier_hourly (host_id, hour, l1, s3) VALUES
    (${host}, date_trunc('hour', now()) - interval '3 days', 1000, 10),
    (${host}, date_trunc('hour', now()) - interval '9 days', 99999, 99999)`;

  const day = await (await stats('24h')).json() as any;
  const h = day.hosts.find((x: any) => x.id === host);
  expect(h.reporting).toBe(true);
  expect([h.l1, h.l2, h.s3, h.l2_hits]).toEqual([80, 15, 5, 16]);
  expect(day.hosts.find((x: any) => x.id === quietHost)).toMatchObject({ reporting: false, l1: 0 });
  expect(day.totals.l1).toBeGreaterThanOrEqual(80);

  const week = await (await stats('7d')).json() as any;
  const w = week.hosts.find((x: any) => x.id === host);
  expect([w.l1, w.s3]).toEqual([1080, 15]);
});

dbTest('retention purge drops only rows older than the cutoff', async () => {
  await pg!`INSERT INTO host_cas_tier_hourly (host_id, hour, l1) VALUES
    (${host}, date_trunc('hour', now()) - interval '31 days', 1),
    (${host}, date_trunc('hour', now()) - interval '1 day', 2)`;
  await purgeCasTierStats(30);
  const rows = await hourly();
  expect(rows.map((r) => Number(r.l1))).toEqual([2]);
});
