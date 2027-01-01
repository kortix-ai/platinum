// DELETE /v1/sandboxes/:id with flags.delete_settle_after_answer (per org deleteSettleAfterAnswer):
// the answer waits for the tombstone, its host command and its audit row, and no longer for the
// accumulator settlement queued behind them on the same checkout.
//
// The settlement is held back by a row lock on the sandbox's billing watermark taken from another
// connection (its first statement after BEGIN is SELECT ... FOR UPDATE on that row). With the
// setting ON the DELETE answers 200 while it is held, and at that moment the row is tombstoned, the
// command is queued, the audit row is committed, the sandbox no longer counts in the org's pool, and
// the watermark is still open; once the lock goes, the settlement finishes (finalized, billed to
// deleted_at) and a shutdown's drain sees nothing left. With the setting OFF the DELETE still waits
// for the settlement, as before.
//
// Run: cd apps/api && DATABASE_URL=postgres://…/platinum_test bun test ./src/api/sandboxes.delete-settle-after-answer.int.test.ts
import { beforeAll, afterAll, afterEach, expect } from 'bun:test';
import postgres from 'postgres';
import { Hono } from 'hono';
import { url } from '../db/client';
import { sandboxesRoute } from './sandboxes';
import { dbTest, DB_READY, intPg, isDisposableTestDatabaseUrl } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { flushAudit } from '../audit';
import { __setConfigValueForTest, K, loadConfig } from '../config';
import { deleteSettlementsRunning, drainDeleteSettlements, settleAfterAnswer } from '../deleteSettlement';
import { publishRequestPoolMax, requestPoolMax } from '../db/poolSize';
import { orgPoolUsage } from '../orgPool';
import { db } from '../db/client';

let pg: ReturnType<typeof intPg>, org = '', host = '', tpl = '';
let saved: any[] = [];
const ids: string[] = [];
const keys = [K.BILLING_ENFORCED, K.BILLING_WRITE_MODE, K.COMPACT_READ_FROM, K.BILLING_RESUME_AT];
const app = new Hono();
app.use('*', async (c: any, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: null, userId: null, scopes: ['*'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('delete settlement proof requires disposable PostgreSQL');
  pg = intPg(); org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready' }); tpl = await makeTemplate(pg);
  saved = await pg`SELECT * FROM app_config WHERE key=ANY(${keys})`;
  for (const [key, value] of [[K.BILLING_ENFORCED, false], [K.BILLING_WRITE_MODE, 'accumulators'],
    [K.COMPACT_READ_FROM, new Date(0).toISOString()], [K.BILLING_RESUME_AT, '']] as const) {
    await pg`INSERT INTO app_config(key,value,updated_by) VALUES(${key},${pg.json(value)},'delete-settle-after-answer')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  }
  await loadConfig();
});
afterEach(() => {
  __setConfigValueForTest(K.DELETE_SETTLE_AFTER_ANSWER, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});
afterAll(async () => {
  if (!pg) return;
  await drainDeleteSettlements(5_000);
  await flushAudit();
  await pg`DELETE FROM app_config WHERE key=ANY(${keys})`;
  for (const r of saved) await pg`INSERT INTO app_config(key,value,updated_by,updated_at)
    VALUES(${r.key},${pg.json(r.value)},${r.updated_by},${r.updated_at})`;
  await loadConfig();
  for (const table of ['billing_settlement_outbox', 'billing_usage_segments', 'billing_events', 'host_commands', 'sandbox_billing_watermark', 'sandboxes']) {
    await pg.unsafe(`DELETE FROM ${table} WHERE ${table === 'sandboxes' ? 'id' : 'sandbox_id'}=ANY($1)`, [ids]);
  }
  await pg`DELETE FROM templates WHERE id=${tpl}`;
  await pg`DELETE FROM hosts WHERE id=${host}`;
  await cleanupOrg(pg, org); await pg.end();
});

/** A running sandbox on a host, metered for the last 60 s. */
async function runningBox(): Promise<string> {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host }, { state: 'running' }); ids.push(id);
  await pg`UPDATE sandbox_billing_watermark SET billed_through=now()-interval '60 seconds',
    storage_billed_through=now()-interval '60 seconds' WHERE sandbox_id=${id}`;
  return id;
}

/** Hold the watermark row lock from another connection until release(); resolves once it is taken. */
async function holdWatermark(id: string) {
  const blocker = postgres(url, { max: 1, onnotice() {} });
  let release!: () => void, taken!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { taken = r; });
  const tx = blocker.begin(async (t) => {
    await t`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id} FOR UPDATE`;
    taken(); await held;
  });
  await ready;
  return { release: async () => { release(); await tx; await blocker.end({ timeout: 2 }); } };
}

const settled = (p: Promise<unknown>, ms: number) => Promise.race([
  p.then(() => true, () => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms)),
]);

dbTest('setting ON: DELETE answers with its tombstone, command and audit durable while the settlement behind it is still held', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { deleteSettleAfterAnswer: true } });
  const id = await runningBox();
  const before = await orgPoolUsage(db, org);
  const lock = await holdWatermark(id);
  try {
    const answer = Promise.resolve(app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' }));
    // Without the setting's change this waits on the watermark lock, as the OFF case below does.
    expect(await settled(answer, 3_000), 'DELETE did not answer while its settlement was held').toBe(true);
    const res = await answer;
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ id, state: 'stopping' });
    const [s] = await pg`SELECT deleted_at, state FROM sandboxes WHERE id=${id}`;
    expect(s.deleted_at).not.toBeNull(); expect(s.state).toBe('stopping');
    const cmds = await pg`SELECT op FROM host_commands WHERE sandbox_id=${id}`;
    expect(cmds.map((r: any) => r.op)).toEqual(['sandbox.delete']);
    const [a] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE action='sandbox.delete' AND resource_id=${id}`;
    expect(a.n, 'the audit row is durable before the answer').toBe(1);
    const after = await orgPoolUsage(db, org);
    expect(after.cpu, 'the deleted sandbox still counts against the org pool').toBe(before.cpu - 1);
    expect(after.ramMb).toBe(before.ramMb - 512);
    const [open] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
    expect(open.finalized_at, 'the settlement ran before the answer').toBeNull();
    expect(deleteSettlementsRunning()).toBe(1);
  } finally { await lock.release(); }
  expect(await drainDeleteSettlements(5_000)).toBe(0);
  const [w] = await pg`SELECT w.finalized_at, w.billed_through, w.life_cpu_secs, s.deleted_at
    FROM sandbox_billing_watermark w JOIN sandboxes s ON s.id=w.sandbox_id WHERE w.sandbox_id=${id}`;
  expect(w.finalized_at, 'the settlement never finished after the answer').not.toBeNull();
  // Billed to deleted_at (fixed by the tombstone), not to when the settlement ran.
  expect(new Date(w.billed_through).getTime()).toBe(new Date(w.deleted_at).getTime());
  expect(Number(w.life_cpu_secs)).toBeGreaterThanOrEqual(60);
}, 15_000);

dbTest('setting OFF: DELETE still waits for its settlement, as before', async () => {
  const id = await runningBox();
  const lock = await holdWatermark(id);
  let answer!: Promise<Response>;
  try {
    answer = Promise.resolve(app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' }));
    expect(await settled(answer, 1_000), 'DELETE answered before its settlement with the setting off').toBe(false);
  } finally { await lock.release(); }
  const res = await answer;
  expect(res.status, await res.clone().text()).toBe(200);
  const [w] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  expect(w.finalized_at, 'answered before the settlement finished').not.toBeNull();
  const [a] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE action='sandbox.delete' AND resource_id=${id}`;
  expect(a.n).toBe(1);
  expect(deleteSettlementsRunning()).toBe(0);
}, 15_000);

dbTest('setting ON: an unheld DELETE settles right behind its answer, once', async () => {
  __setConfigValueForTest(K.DELETE_SETTLE_AFTER_ANSWER, true);
  const id = await runningBox();
  const res = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await drainDeleteSettlements(5_000)).toBe(0);
  const [w] = await pg`SELECT finalized_at, life_sample_count FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  expect(w.finalized_at).not.toBeNull();
  expect(Number(w.life_sample_count)).toBe(1);
  const [o] = await pg`SELECT count(*)::int AS n FROM billing_settlement_outbox WHERE sandbox_id=${id} AND kind='flush'`;
  expect(o.n).toBeGreaterThanOrEqual(1);
  // A second DELETE is a 404 and settles nothing again.
  const again = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
  expect(again.status).toBe(404);
  expect(await drainDeleteSettlements(5_000)).toBe(0);
  const [w2] = await pg`SELECT life_sample_count FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  expect(Number(w2.life_sample_count)).toBe(1);
}, 15_000);

dbTest('setting ON with the after-answer bound full: DELETE waits for its settlement, as with the setting off', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { deleteSettleAfterAnswer: true } });
  const pool = requestPoolMax();
  publishRequestPoolMax(2);   // the bound is 1
  let freeSlot!: () => void;
  settleAfterAnswer(new Promise<void>((r) => { freeSlot = r; }));
  const id = await runningBox();
  const lock = await holdWatermark(id);
  let answer!: Promise<Response>;
  try {
    answer = Promise.resolve(app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' }));
    expect(await settled(answer, 1_000), 'DELETE answered before its settlement with no room after the answer').toBe(false);
  } finally { await lock.release(); freeSlot(); publishRequestPoolMax(pool); }
  const res = await answer;
  expect(res.status, await res.clone().text()).toBe(200);
  const [w] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  expect(w.finalized_at, 'answered before the settlement finished').not.toBeNull();
  const [a] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE action='sandbox.delete' AND resource_id=${id}`;
  expect(a.n).toBe(1);
  expect(await drainDeleteSettlements(5_000)).toBe(0);
}, 15_000);
