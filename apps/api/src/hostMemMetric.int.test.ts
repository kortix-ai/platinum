// THE ROLLBACK TRAP, driven through the real heartbeat route and a real DB.
//
// api/hosts.ts folds live host telemetry into hosts.metadata, and every field in
// that block only ever ASSIGNS. Nothing removes a key that STOPPED being
// reported, so once mem_used_pct is written it is written forever — and the
// 30-second freshness gate does NOT save you, because a rolled-BACK agent still
// sends cpuUsedPct. The metadata branch is still entered, last_heartbeat still
// refreshes, and the host still looks perfectly healthy.
//
// The concrete failure: a host reports 92% during a spike, hostHealthGate
// correctly refuses it, an operator rolls the agent back to an older build to
// diagnose, and mem_used_pct stays 92 forever. The host is silently unplaceable
// with a fresh heartbeat and a green dashboard, and no code path anywhere can
// clear it. That is this repo's recurring bug class — a guard still measuring
// something whose premise expired — so it gets its own test rather than riding
// on the key-contract check in hostHealthGate.test.ts, which would pass with the
// delete removed.
//
// Run: DATABASE_URL=... bun test src/hostMemMetric.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { hostsRoute } from './api/hosts';
import { hostHealthGate } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
// The route lets a schema rejection throw; the real server has a global handler
// that turns it into a non-200. Mirror that here so "the beat was rejected" is
// observable as a status code rather than an unhandled rejection.
app.onError((_e, c) => c.json({ error: 'invalid heartbeat' }, 400));

/**
 * One heartbeat. `mem` undefined models a ROLLED-BACK agent: cpuUsedPct is still
 * there (so the metadata branch is entered and the beat is entirely ordinary),
 * memUsedPct simply is not. That is the shape that used to leave the key frozen.
 */
async function beat(mem?: number): Promise<number> {
  const res = await app.request(`/h/${HOST}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': HOST },
    body: JSON.stringify({ vms: [], cpuUsedPct: 7.5, loadAvg1: 1.25, ...(mem === undefined ? {} : { memUsedPct: mem }) }),
  });
  return res.status;
}

const metaOf = async (): Promise<any> => {
  const [r] = (await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`) as any[];
  return r?.metadata ?? {};
};

/** The scheduler's OWN fragment, executed — not a hand-written replica of it. */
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
  // The factory's default cpu_total is 0, and hostHealthGate's load clause is
  // `load1 <= cpu_total * 1.5` — on a 0-vCPU host any reported load refuses,
  // which would make every assertion below pass or fail for the wrong reason.
  await pg`UPDATE hosts SET cpu_total = 8 WHERE id = ${HOST}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

dbTest('a rolled-back agent clears mem_used_pct instead of freezing it', async () => {
  // 1. A rolled host reports real memory pressure past the refuse threshold.
  expect(await beat(92.4)).toBe(200);
  expect((await metaOf()).mem_used_pct).toBe(92.4);
  expect(await schedulerAdmits(), 'the gate must refuse a 92.4% host').toBe(false);

  // 2. The operator rolls the agent BACK to diagnose. Nothing else changes: the
  //    beat still carries cpuUsedPct, so the metadata branch is still entered
  //    and last_heartbeat is still fresh. Freshness cannot detect this.
  expect(await beat()).toBe(200);

  const md = await metaOf();
  expect(md.mem_used_pct, 'a metric that stopped being reported must not persist').toBeUndefined();
  // The beat is otherwise perfectly normal — the delete must be surgical, not a
  // metadata wipe. If this fails the fix took the neighbours down with it.
  expect(md.cpu_used_pct).toBe(7.5);
  expect(md.load1).toBe(1.25);

  // 3. And the host is placeable again, which is the whole point: absent is
  //    fail-OPEN (COALESCE → 0), stale is a permanent refusal.
  expect(await schedulerAdmits(), 'a host with no reported memory metric must be placeable').toBe(true);
});

dbTest('re-rolling the agent restores the metric on the very next beat', async () => {
  // The inverse mutation: a delete that also broke the write, or a write the
  // delete then raced, would leave the field permanently absent — the gate would
  // become decorative and nothing would ever fail.
  expect(await beat()).toBe(200);
  expect((await metaOf()).mem_used_pct).toBeUndefined();

  expect(await beat(41.7)).toBe(200);
  expect((await metaOf()).mem_used_pct).toBe(41.7);
  expect(await schedulerAdmits(), '41.7% is well under the refuse threshold').toBe(true);
});

dbTest('the stored value is what the gate compares, rounded to one decimal', async () => {
  // The write rounds to 0.1 (Math.round(x*10)/10) exactly as cpu_used_pct does.
  // Pinned because the agent sends full float precision and a rounding change
  // here silently moves where the threshold actually bites.
  expect(await beat(89.94)).toBe(200);
  expect((await metaOf()).mem_used_pct).toBe(89.9);
  expect(await schedulerAdmits(), '89.9 is under 90 — must still place').toBe(true);

  expect(await beat(89.96)).toBe(200);
  expect((await metaOf()).mem_used_pct).toBe(90);
  expect(await schedulerAdmits(), '90 is not < 90 — must be refused').toBe(false);
});

dbTest('an out-of-range reading is rejected without costing the whole beat', async () => {
  // The Zod bound is [0,100] and it rejects the ENTIRE heartbeat, not just the
  // field — ownedSandboxes and all. The agent clamps for this reason; assert the
  // CP end of that contract so nobody widens the bound without noticing what it
  // is protecting, and confirm a rejected beat leaves the last good value alone
  // rather than half-applying.
  expect(await beat(55.5)).toBe(200);
  // Zod throws here; the real server's error handler turns that into a non-200.
  // Either way the beat did not apply, which is the property under test.
  const status = await Promise.resolve(app.request(`/h/${HOST}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': HOST },
    body: JSON.stringify({ vms: [], cpuUsedPct: 7.5, memUsedPct: 101 }),
  })).then((r) => r.status, () => 0);
  expect(status).not.toBe(200);
  expect((await metaOf()).mem_used_pct).toBe(55.5);
});
