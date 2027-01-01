// flags.delete_pool_share (per org deletePoolShare, deletePoolShare.ts): an org's DELETE transactions hold at most half
// of the process's request pool at once; the next of its deletes waits in the process, in order. Another org's deletes
// are never held.
//
// Each delete's transaction is kept open by a row lock on its sandbox's billing watermark taken from another connection
// (the settlement behind its COMMIT reads that row FOR UPDATE), so a delete holds its connection until the lock goes.
// With the request pool published as 8 each kind's share is 2: of 5 deletes sent at once only 2 reach their transaction
// (2 tombstones) until the locks go; then all 5 finish, each once, as without the setting.
//
// Run: cd apps/api && DATABASE_URL=postgres://…/platinum_test bun test ./src/api/sandboxes.delete-pool-share.int.test.ts
import { beforeAll, afterAll, afterEach, expect } from 'bun:test';
import postgres from 'postgres';
import { Hono } from 'hono';
import { url } from '../db/client';
import { sandboxesRoute } from './sandboxes';
import { hostsRoute } from './hosts';
import { dbTest, DB_READY, intPg, isDisposableTestDatabaseUrl } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { flushAudit } from '../audit';
import { __setConfigValueForTest, K, loadConfig } from '../config';
import { drainDeleteSettlements } from '../deleteSettlement';
import { publishRequestPoolMax, requestPoolMax } from '../db/poolSize';
import { __resetDeletePoolShare, deletePoolShareNow, deletePoolShareStats } from '../deletePoolShare';
import { requestScope } from '../db/backgroundStatements';

let pg: ReturnType<typeof intPg>, org = '', org2 = '', host = '', tpl = '';
let asOrg = '';
let saved: any[] = [];
const ids: string[] = [];
const keys = [K.BILLING_ENFORCED, K.BILLING_WRITE_MODE, K.COMPACT_READ_FROM, K.BILLING_RESUME_AT];
const app = new Hono();
// As server.ts serves every request (scopeServe): inside requestScope, where the share applies.
app.use('*', (_c, next) => requestScope.run(true, () => next()));
app.use('*', async (c: any, next) => { c.set('auth', { role: 'org', orgId: c.req.header('x-test-org') || org, apiKeyId: null, userId: null, scopes: ['*'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
// The host's side: its reports, inside requestScope as server.ts serves them.
const hostApp = new Hono();
hostApp.use('*', (_c, next) => requestScope.run(true, () => next()));
hostApp.use('*', async (c: any, next) => { c.set('auth', { role: 'host', hostId: host, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
hostApp.route('/h', hostsRoute);
hostApp.onError((e, c) => c.json({ error: String(e) }, 500));

beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('the delete pool share proof requires disposable PostgreSQL');
  pg = intPg(); org = await makeOrg(pg); org2 = await makeOrg(pg); host = await makeHost(pg, { state: 'ready' }); tpl = await makeTemplate(pg);
  saved = await pg`SELECT * FROM app_config WHERE key=ANY(${keys})`;
  for (const [key, value] of [[K.BILLING_ENFORCED, false], [K.BILLING_WRITE_MODE, 'accumulators'],
    [K.COMPACT_READ_FROM, new Date(0).toISOString()], [K.BILLING_RESUME_AT, '']] as const) {
    await pg`INSERT INTO app_config(key,value,updated_by) VALUES(${key},${pg.json(value)},'delete-pool-share')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  }
  await loadConfig();
});
afterEach(async () => {
  __setConfigValueForTest(K.DELETE_POOL_SHARE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  await slotsBack(); await slotsBack('report');
  __resetDeletePoolShare();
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
  await cleanupOrg(pg, org); await cleanupOrg(pg, org2); await pg.end();
});

async function runningBox(of = org): Promise<string> {
  const id = await makeSandbox(pg, { orgId: of, templateId: tpl, hostId: host }, { state: 'running' }); ids.push(id);
  await pg`UPDATE sandbox_billing_watermark SET billed_through=now()-interval '60 seconds',
    storage_billed_through=now()-interval '60 seconds' WHERE sandbox_id=${id}`;
  return id;
}

/** Hold every watermark row lock of `boxes` from another connection until release(). */
async function holdWatermarks(boxes: string[]) {
  const blocker = postgres(url, { max: 1, onnotice() {} });
  let release!: () => void, taken!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { taken = r; });
  const tx = blocker.begin(async (t) => {
    await t`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${boxes}) FOR UPDATE`;
    taken(); await held;
  });
  await ready;
  return { release: async () => { release(); await tx; await blocker.end({ timeout: 2 }); } };
}

/** The slots come back when each transaction has settled, a moment after its answer: wait for them. */
async function slotsBack(kind: 'delete' | 'report' = 'delete') {
  const t0 = Date.now();
  while ((deletePoolShareNow(kind).held || deletePoolShareNow(kind).waiting) && Date.now() - t0 < 3_000) await Bun.sleep(20);
  return deletePoolShareNow(kind);
}

const tombstoned = async (boxes: string[]) =>
  (await pg`SELECT count(*)::int AS n FROM sandboxes WHERE id = ANY(${boxes}) AND deleted_at IS NOT NULL`)[0].n as number;

async function burst(n: number, orgs: string[] = [org]) {
  const owners = Array.from({ length: n }, (_, i) => orgs[i % orgs.length]!);
  const boxes = await Promise.all(owners.map((o) => runningBox(o)));
  const lock = await holdWatermarks(boxes);
  const answers = boxes.map((id, i) => Promise.resolve(app.request(`/v1/sandboxes/${id}`, { method: 'DELETE', headers: { 'x-test-org': owners[i]! } })));
  await Bun.sleep(1_200);
  const during = { tombstoned: await tombstoned(boxes), gate: deletePoolShareNow() };
  await lock.release();
  const statuses = await Promise.all(answers.map(async (a) => (await a).status));
  return { boxes, during, statuses, after: await tombstoned(boxes) };
}

dbTest('setting ON: of 5 deletes sent at once with a share of 2, only 2 hold a transaction; the rest wait in order, then all finish', async () => {
  const pool = requestPoolMax();
  publishRequestPoolMax(8);
  try {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { createGateBatch: true, deletePoolShare: true } });
    const r = await burst(5);
    expect(r.during).toEqual({ tombstoned: 2, gate: { held: 2, waiting: 3, cap: 2 } });
    expect(r.statuses).toEqual([200, 200, 200, 200, 200]);
    expect(r.after).toBe(5);
    expect(deletePoolShareStats.delete.waited).toBe(3);
    expect(await slotsBack()).toEqual({ held: 0, waiting: 0, cap: 2 });
    const cmds = await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ANY(${r.boxes}) AND op = 'sandbox.delete'`;
    expect(cmds[0].n).toBe(5);
  } finally { publishRequestPoolMax(pool); }
}, 20_000);

dbTest('setting OFF, or an org without createGateBatch: all 5 deletes hold their transactions at once, as before', async () => {
  const pool = requestPoolMax();
  publishRequestPoolMax(8);
  try {
    for (const overrides of [undefined, { [org]: { deletePoolShare: true } }]) {
      __setConfigValueForTest(K.DELETE_POOL_SHARE, true);
      __setConfigValueForTest(K.ORG_OVERRIDES, overrides);
      __resetDeletePoolShare();
      // With the flag on and no createGateBatch for the org, or with the org's override absent and the org not batching.
      const r = await burst(5);
      expect(r.during.tombstoned).toBe(5);
      expect(r.during.gate.held + r.during.gate.waiting).toBe(0);
      expect(r.statuses).toEqual([200, 200, 200, 200, 200]);
    }
  } finally { publishRequestPoolMax(pool); }
}, 30_000);

dbTest('two orgs with the setting share the one half: 6 deletes of both at once, 2 hold a transaction', async () => {
  const pool = requestPoolMax();
  publishRequestPoolMax(8);
  try {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { createGateBatch: true, deletePoolShare: true }, [org2]: { createGateBatch: true, deletePoolShare: true } });
    const r = await burst(6, [org, org2]);
    expect(r.during).toEqual({ tombstoned: 2, gate: { held: 2, waiting: 4, cap: 2 } });
    expect(r.statuses).toEqual([200, 200, 200, 200, 200, 200]);
    expect(r.after).toBe(6);
  } finally { publishRequestPoolMax(pool); }
}, 20_000);

dbTest('with delete_settle_after_answer: a delete answers at its commit, and keeps its slot until its settlement drains', async () => {
  const pool = requestPoolMax();
  publishRequestPoolMax(8);
  try {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { createGateBatch: true, deletePoolShare: true, deleteSettleAfterAnswer: true } });
    const boxes = await Promise.all(Array.from({ length: 4 }, () => runningBox()));
    const lock = await holdWatermarks(boxes);
    const answers = boxes.map((id) => Promise.resolve(app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' })));
    await Bun.sleep(1_200);
    const answered = (await Promise.all(answers.map((a) => Promise.race([a.then(() => 1), Bun.sleep(50).then(() => 0)])))).reduce((x, y) => x + y, 0);
    expect({ answered, tombstoned: await tombstoned(boxes), gate: deletePoolShareNow() }).toEqual({ answered: 2, tombstoned: 2, gate: { held: 2, waiting: 2, cap: 2 } });
    await lock.release();
    expect((await Promise.all(answers.map(async (a) => (await a).status)))).toEqual([200, 200, 200, 200]);
    expect(await drainDeleteSettlements(5_000)).toBe(0);
    expect(await slotsBack()).toEqual({ held: 0, waiting: 0, cap: 2 });
  } finally { publishRequestPoolMax(pool); }
}, 20_000);

dbTest('a transaction holding a slot gives it back when its body throws', async () => {
  const { pipelinedTransaction } = await import('../db/pipeline');
  const { acquireDeleteSlot } = await import('../deletePoolShare');
  const { db } = await import('../db/client');
  const pool = requestPoolMax();
  publishRequestPoolMax(4);
  try {
    const err = await requestScope.run(true, () => pipelinedTransaction(db, async () => { throw new Error('the body failed (test)'); }, { slot: acquireDeleteSlot }))
      .then(() => null, (e) => String(e?.message ?? e));
    expect(err).toContain('the body failed');
    expect(await slotsBack()).toEqual({ held: 0, waiting: 0, cap: 1 });
  } finally { publishRequestPoolMax(pool); }
});

dbTest('the host\'s reports of those deletes hold the same slots while they wait for the host\'s row; each gives its room back once', async () => {
  const pool = requestPoolMax();
  publishRequestPoolMax(8);
  try {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { createGateBatch: true, deletePoolShare: true } });
    const boxes = await Promise.all(Array.from({ length: 5 }, () => runningBox()));
    for (const id of boxes) {
      const r = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
      expect(r.status, await r.clone().text()).toBe(200);
    }
    expect((await slotsBack()).held).toBe(0);
    const cmds = await pg`SELECT id, sandbox_id FROM host_commands WHERE sandbox_id = ANY(${boxes}) AND op = 'sandbox.delete'`;
    expect(cmds.length).toBe(5);
    await pg`UPDATE hosts SET cpu_allocated = 100, ram_allocated_mb = 100000, disk_allocated_gb = 1000 WHERE id = ${host}`;
    // Another session holds the host's row: every report waits for it to give its room back.
    const blocker = postgres(url, { max: 1, onnotice() {} });
    let release!: () => void, taken!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const ready = new Promise<void>((r) => { taken = r; });
    const tx = blocker.begin(async (t) => { await t`SELECT id FROM hosts WHERE id = ${host} FOR UPDATE`; taken(); await held; });
    await ready;
    const reports = cmds.map((c: any) => Promise.resolve(hostApp.request(`/h/${host}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: c.id, status: 'done', result: {}, sandboxStateUpdate: { sandboxId: c.sandbox_id, state: 'deleted' } }),
    })));
    await Bun.sleep(1_200);
    const during = { report: deletePoolShareNow('report'), delete: deletePoolShareNow('delete') };
    release(); await tx; await blocker.end({ timeout: 2 });
    const statuses = await Promise.all(reports.map(async (r) => (await r).status));
    expect(during).toEqual({ report: { held: 2, waiting: 3, cap: 2 }, delete: { held: 0, waiting: 0, cap: 2 } });
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    const [h] = await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`;
    expect(h.cpu).toBe(95);
    expect(await slotsBack('report')).toEqual({ held: 0, waiting: 0, cap: 2 });
  } finally { publishRequestPoolMax(pool); }
}, 20_000);
