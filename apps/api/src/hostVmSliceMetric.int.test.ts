// The VM slice's memory line, driven through the real heartbeat route and the scheduler's
// own SQL against a real DB: a host whose pt-vms.slice holds >= 95% of its MemoryHigh in
// guest memory takes no new placement, is reported as such, and a rolled-back agent that
// stops sending the metric does not leave the host refused forever.
//
// Run: DATABASE_URL=... bun test src/hostVmSliceMetric.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { hostsRoute } from './api/hosts';
import { hostHealthGate, placementExclusions } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((_e, c) => c.json({ error: 'invalid heartbeat' }, 400));

/** One heartbeat; `slice` undefined models an agent that does not report the slice. */
async function beat(slice?: number): Promise<number> {
  const res = await app.request(`/h/${HOST}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': HOST },
    body: JSON.stringify({ vms: [], cpuUsedPct: 7.5, memUsedPct: 40, loadAvg1: 1.25,
                           ...(slice === undefined ? {} : { vmSliceMemPct: slice }) }),
  });
  return res.status;
}

const metaOf = async (): Promise<any> => {
  const [r] = (await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`) as any[];
  return r?.metadata ?? {};
};

const schedulerAdmits = async (): Promise<boolean> => {
  const q = new PgDialect().sqlToQuery(hostHealthGate());
  const rows = await pg!.unsafe(
    `SELECT count(*) AS n FROM hosts WHERE id = $${q.params.length + 1} AND (${q.sql})`,
    [...q.params, HOST] as any[],
  );
  return Number((rows[0] as any).n) === 1;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET cpu_total = 8 WHERE id = ${HOST}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

dbTest('a host whose VM slice is at 95% of MemoryHigh takes no new placement, at 94.9% it does', async () => {
  // 40% host memory used: the HOST line alone would place here, the slice line must not
  expect(await beat(94.94)).toBe(200);
  expect((await metaOf()).vm_slice_mem_pct).toBe(94.9);
  expect(await schedulerAdmits(), '94.9 is under 95 — must place').toBe(true);
  expect(await beat(95)).toBe(200);
  expect(await schedulerAdmits(), 'the slice at 95% of MemoryHigh — must refuse while the host reads 40%').toBe(false);
  expect(await beat(130)).toBe(200);
  expect((await metaOf()).vm_slice_mem_pct, 'over MemoryHigh is a real reading and is stored').toBe(130);
  expect(await schedulerAdmits()).toBe(false);
});

dbTest('the refusal names the slice, not a generic capacity shortage', async () => {
  expect(await beat(97)).toBe(200);
  const ex = await placementExclusions(null);
  const mine = ex.find((e) => e.host_id === HOST);
  expect(mine, 'the refused host must be reported').toBeTruthy();
  expect(mine!.reason).toBe('vm_slice_memory_high');
});

dbTest('an agent that stops reporting the slice clears it instead of freezing the refusal', async () => {
  expect(await beat(99)).toBe(200);
  expect(await schedulerAdmits()).toBe(false);
  expect(await beat()).toBe(200);
  const md = await metaOf();
  expect(md.vm_slice_mem_pct, 'a metric that stopped being reported must not persist').toBeUndefined();
  expect(md.mem_used_pct).toBe(40);   // surgical: the neighbours stay
  expect(await schedulerAdmits(), 'absent is fail-open').toBe(true);
});

dbTest('an out-of-range reading is rejected without half-applying the beat', async () => {
  expect(await beat(50)).toBe(200);
  const status = await Promise.resolve(app.request(`/h/${HOST}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': HOST },
    body: JSON.stringify({ vms: [], cpuUsedPct: 7.5, vmSliceMemPct: 1001 }),
  })).then((r) => r.status, () => 0);
  expect(status).not.toBe(200);
  expect((await metaOf()).vm_slice_mem_pct).toBe(50);
});
