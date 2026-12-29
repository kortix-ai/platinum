// flags.create_gate_batch through POST /v1/sandboxes (gateBatch.ts).
//
// Real Postgres, the real create route, the prod create path on (the early
// host reservation, the collapsed spawn transaction, the skipped spawn lock, so
// every create admits through sandbox_spawn_admit_pool) and the burst-spread
// pick, as a burst create takes on prod. The fleet is two hosts in a pool of
// this file's own, granted to its org.
//
// What must hold with the setting on: creates sent at once go out with their
// admissions and reservations batched (fewer transactions than creates), and
// every limit those gates enforce is exactly what it is one create at a time:
// the org's in-flight cap admits exactly the cap, the hosts' capacity reserves
// exactly what fits, and no admission or allocation is left behind.
import { beforeAll, afterAll, afterEach, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { K, setConfig } from '../config';
import * as wake from '../commandWake';
import { __resetBucketsForTest } from '../rateLimit';
import { flushAudit } from '../audit';
import { admitBatchCounters } from '../spawnInflightGate';
import { reservationBatchCounters, reservationSetwiseCounters } from '../scheduler';
import * as pipeline from '../db/pipeline';
import { db } from '../db/client';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sandboxesRoute } from './sandboxes';

const pg = intPg();
const POOL = `gatebatch-${process.pid}`;
let org = '', tpl = '', seq = 0;
const fleet: string[] = [];
const templateName = `gate-batch-${process.pid}`;
const keys = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED, K.CREATE_GATE_BATCH, K.CREATE_ADMIT_SETWISE, K.CREATE_RESERVE_SETWISE, K.RESERVE_PICK_ONCE];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, scopes: undefined, apiKeyId: 'key-gate-batch' }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = () => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: templateName, name: `gate-batch-${process.pid}-${++seq}`, cpu: 1, ram_mb: 512, disk_gb: 2,
    wait: false, pool: POOL, pool_fallback: 'none' }),
});
/** The org's settings: the spread pick on (a burst create's path), the batch per `batch`, and its in-flight cap. */
const setting = (batch: boolean | null, inflight = 1000, extra: Record<string, unknown> = {}) => setConfig(K.ORG_OVERRIDES, {
  ...(saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {}),
  [org]: { tier: 'enterprise', inflight, pools: [POOL], schedBurstSpread: true, spawnIpBurst: 200, spawnBurst: 300,
    ...(batch === null ? {} : { createGateBatch: batch }), ...extra },
}, 'gate-batch-test');

async function reset() {
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ANY(${fleet})`;
  await pg`UPDATE hosts SET cpu_total = 1000, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ANY(${fleet})`;
}

/** Every committed sandbox's resources, against what the hosts' counters say is allocated. */
async function ledger() {
  const [s] = await pg`SELECT count(*)::int AS n, COALESCE(sum(cpu), 0)::int AS cpu FROM sandboxes WHERE org_id = ${org} AND deleted_at IS NULL`;
  const [h] = await pg`SELECT COALESCE(sum(cpu_allocated), 0)::int AS cpu FROM hosts WHERE id = ANY(${fleet})`;
  const [a] = await pg`SELECT count(*)::int AS n FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  return { sandboxes: s.n, sandboxCpu: s.cpu, allocatedCpu: h.cpu, admissions: a.n };
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  tpl = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${org}, name = ${templateName}, manifest_s3_key = ${`templates/${tpl}/manifest.json`} WHERE id = ${tpl}`;
  for (let i = 0; i < 2; i++) {
    const id = await makeHost(pg, { state: 'ready', region: 'fr-par' });
    fleet.push(id);
    await pg`UPDATE hosts SET pool = ${POOL}, cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
      proxy_reachable = true, last_heartbeat = now(),
      metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, netPolicyV: 0 })} WHERE id = ${id}`;
  }
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  for (const key of [K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED]) {
    await setConfig(key, key !== K.BILLING_ENFORCED, 'gate-batch-test');
  }
  await setConfig(K.CREATE_GATE_BATCH, false, 'gate-batch-test');
  await setConfig(K.CREATE_ADMIT_SETWISE, false, 'gate-batch-test');
  await setConfig(K.CREATE_RESERVE_SETWISE, false, 'gate-batch-test');
  await setConfig(K.RESERVE_PICK_ONCE, false, 'gate-batch-test');
});
afterEach(async () => {
  __resetBucketsForTest();
  if (DB_READY) {
    await reset();
    await setConfig(K.CREATE_ADMIT_SETWISE, false, 'gate-batch-test');
    await setConfig(K.CREATE_RESERVE_SETWISE, false, 'gate-batch-test');
    await setConfig(K.RESERVE_PICK_ONCE, false, 'gate-batch-test');
  }
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await reset();
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ANY(${fleet})`;
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'gate-batch-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

const T = 90_000;
const delta = (a: { batches: number; items: number }, b: { batches: number; items: number }) => ({ batches: b.batches - a.batches, items: b.items - a.items });

/**
 * `n` creates sent at once while another connection holds the org's admission
 * lock and both hosts' rows: the first batches of each gate block on the server,
 * every later gate queues behind them in its batcher, and all go out once the
 * locks are let go. Batching is then certain, not a matter of how fast this
 * machine runs the requests.
 */
async function burstBehindLocks(n: number): Promise<Response[]> {
  const held = await pg.reserve();
  try {
    await held`BEGIN`;
    await held`SELECT pg_advisory_xact_lock(hashtext(${`sbx-admit:${org}`}))`;
    await held`SELECT id FROM hosts WHERE id = ANY(${fleet}) ORDER BY id FOR NO KEY UPDATE`;
    const sent = Promise.all(Array.from({ length: n }, () => create()));
    await Bun.sleep(1_000);
    await held`COMMIT`;
    return await sent;
  } finally {
    await held`ROLLBACK`.catch(() => {});
    held.release();
  }
}

dbTest('setting off: 16 creates at once, every gate its own statement, nothing batched', async () => {
  await setting(null);
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const [a0, r0] = [admitBatchCounters(), reservationBatchCounters()];
    const rs = await Promise.all(Array.from({ length: 16 }, () => create()));
    for (const r of rs) expect(r.status, await r.clone().text()).toBe(201);
    expect(delta(a0, admitBatchCounters())).toEqual({ batches: 0, items: 0 });
    expect(delta(r0, reservationBatchCounters())).toEqual({ batches: 0, items: 0 });
    expect(await ledger()).toEqual({ sandboxes: 16, sandboxCpu: 16, allocatedCpu: 16, admissions: 0 });
  } finally { signal.mockRestore(); }
}, T);

dbTest('setting on: 24 creates at once go out in fewer admission and reservation transactions than creates, all placed, nothing left over', async () => {
  await setting(true);
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const [a0, r0] = [admitBatchCounters(), reservationBatchCounters()];
    const rs = await burstBehindLocks(24);
    for (const r of rs) expect(r.status, await r.clone().text()).toBe(201);
    const adm = delta(a0, admitBatchCounters()), resv = delta(r0, reservationBatchCounters());
    // Every admission and every spread reservation went through a batcher...
    expect(adm.items).toBe(24);
    expect(resv.items).toBe(24);
    // ...and those queued behind the two in flight per key went out together:
    // the org's 24 admissions in 3 transactions (2 blocked, then the rest). A
    // reservation queues only once its rank read is back, and a read can wait
    // on a pooled connection behind a blocked admission, so fewer of them meet
    // in the queue; still fewer transactions than reservations.
    expect(adm.items).toBe(24);
    expect(adm.batches, JSON.stringify(adm)).toBeLessThanOrEqual(6);
    expect(resv.batches, JSON.stringify(resv)).toBeLessThan(resv.items);
    expect(await ledger()).toEqual({ sandboxes: 24, sandboxCpu: 24, allocatedCpu: 24, admissions: 0 });
    // The spread still spreads: neither host took the whole burst.
    const rows = await pg`SELECT host_id, count(*)::int AS n FROM sandboxes WHERE org_id = ${org} GROUP BY host_id`;
    expect(rows.length).toBe(2);
  } finally { signal.mockRestore(); }
}, T);

dbTest('setting on: the in-flight cap admits exactly the cap of 20 creates sent at once, and the refused leave no reservation', async () => {
  await setting(true, 7);
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const a0 = admitBatchCounters();
    const rs = await burstBehindLocks(20);
    const codes = rs.map((r) => r.status);
    expect(codes.filter((c) => c === 201).length, JSON.stringify(codes)).toBe(7);
    expect(codes.filter((c) => c === 429).length, JSON.stringify(codes)).toBe(13);
    // The queued admissions went out together: the cap held inside the batch.
    const adm = delta(a0, admitBatchCounters());
    expect(adm.items).toBe(20);
    expect(adm.batches, JSON.stringify(adm)).toBeLessThanOrEqual(6);
    expect(await ledger()).toEqual({ sandboxes: 7, sandboxCpu: 7, allocatedCpu: 7, admissions: 0 });
  } finally { signal.mockRestore(); }
}, T);

dbTest('setting on: hosts with room for 10 take exactly 10 of 16 creates sent at once', async () => {
  await setting(true);
  // 5 vCPU per host at the default 1x CPU ratio: 10 one-vCPU creates fit in all.
  await pg`UPDATE hosts SET cpu_total = 5 WHERE id = ANY(${fleet})`;
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r0 = reservationBatchCounters();
    const rs = await burstBehindLocks(16);
    const codes = rs.map((r) => r.status);
    expect(codes.filter((c) => c === 201).length, JSON.stringify(codes)).toBe(10);
    // Each host's queued reservations went out together and its room was re-checked inside the batch.
    const resv = delta(r0, reservationBatchCounters());
    expect(resv.batches, JSON.stringify(resv)).toBeLessThan(resv.items);
    expect(await ledger()).toEqual({ sandboxes: 10, sandboxCpu: 10, allocatedCpu: 10, admissions: 0 });
    const [h] = await pg`SELECT max(cpu_allocated)::int AS most FROM hosts WHERE id = ANY(${fleet})`;
    expect(h.most).toBe(5);
  } finally { signal.mockRestore(); }
}, T);

// A FAILED BATCH. The batch transaction is made to fail the two ways that matter:
// the server refusing a statement (nothing committed: each gate runs again on its
// own), and the connection lost after the COMMIT ran (it committed: running the
// gates again would count or reserve them twice). `kind` says which batch to fail:
// the first multi-gate one whose rows are admissions, or reservations.
function failBatch(kind: 'admission' | 'reservation', how: 'refused' | 'lost' | 'dropped') {
  const real = pipeline.pipelinedTransaction;
  let armed = true;
  const isKind = (rows: any) => Array.isArray(rows) && rows.length > 2 && rows[0]?.[0] !== undefined
    && (kind === 'admission' ? 'admitted' in rows[0][0] : 'pick' in rows[0][0]);
  return spyOn(pipeline, 'pipelinedTransaction').mockImplementation((async (db: any, run: any, opts: any) => {
    if (armed && (how === 'refused' || how === 'dropped')) {
      // Run it inside a transaction that is rolled back, to learn what it is, then refuse it as the server would.
      let rows: any;
      try {
        await real(db, async (tx: any) => {
          const send = tx.send;
          tx.send = async (qs: any, o: any) => { rows = await send(qs, { ...o, commit: false }); throw new Error('rollback probe'); };
          return run(tx);
        }, opts);
      } catch { /* rolled back */ }
      if (isKind(rows)) {
        armed = false;
        if (how === 'dropped') throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
        throw Object.assign(new Error('deadlock detected'), { name: 'PostgresError', code: '40P01' });
      }
      return real(db, run, opts);
    }
    const out = await real(db, run, opts);
    if (armed && how === 'lost' && isKind(out)) {
      armed = false;
      throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
    }
    return out;
  }) as any);
}

dbTest('setting on: an admission batch the server refused runs again gate by gate, and the cap still holds exactly', async () => {
  await setting(true, 7);
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  const fail = failBatch('admission', 'refused');
  try {
    const a0 = admitBatchCounters();
    const rs = await burstBehindLocks(20);
    const codes = rs.map((r) => r.status);
    expect(admitBatchCounters().failures - a0.failures).toBe(1);
    expect(codes.filter((c) => c === 201).length, JSON.stringify(codes)).toBe(7);
    expect(codes.filter((c) => c === 429).length, JSON.stringify(codes)).toBe(13);
    expect(await ledger()).toEqual({ sandboxes: 7, sandboxCpu: 7, allocatedCpu: 7, admissions: 0 });
  } finally { fail.mockRestore(); signal.mockRestore(); }
}, T);

dbTest('setting on: an admission batch whose COMMIT answer was lost is settled under the org lock: the cap still holds exactly, no admission left', async () => {
  await setting(true, 7);
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  const fail = failBatch('admission', 'lost');
  try {
    const a0 = admitBatchCounters();
    const rs = await burstBehindLocks(20);
    const codes = rs.map((r) => r.status);
    expect(admitBatchCounters().failures - a0.failures).toBe(1);
    // Run again blindly, the batch's gates would have counted its own committed rows and been
    // refused (429), those rows counting against the org until they expired; failed open, all of
    // them would have skipped the cap. Settled under the org lock, the batch's admitted ids stand
    // and the rest run again on their own.
    expect(codes.filter((c) => c === 201).length, JSON.stringify(codes)).toBe(7);
    expect(codes.filter((c) => c === 429).length, JSON.stringify(codes)).toBe(13);
    expect(await ledger()).toEqual({ sandboxes: 7, sandboxCpu: 7, allocatedCpu: 7, admissions: 0 });
  } finally { fail.mockRestore(); signal.mockRestore(); }
}, T);

dbTest('setting on: an admission batch whose connection dropped before it ran is settled the same way: none committed, each runs again', async () => {
  await setting(true, 7);
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  const fail = failBatch('admission', 'dropped');
  try {
    const a0 = admitBatchCounters();
    const rs = await burstBehindLocks(20);
    const codes = rs.map((r) => r.status);
    expect(admitBatchCounters().failures - a0.failures).toBe(1);
    expect(codes.filter((c) => c === 201).length, JSON.stringify(codes)).toBe(7);
    expect(codes.filter((c) => c === 429).length, JSON.stringify(codes)).toBe(13);
    expect(await ledger()).toEqual({ sandboxes: 7, sandboxCpu: 7, allocatedCpu: 7, admissions: 0 });
  } finally { fail.mockRestore(); signal.mockRestore(); }
}, T);

dbTest('setting on: a reservation batch whose COMMIT answer was lost is not run again: its creates fail, each reserved once', async () => {
  await setting(true);
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  const fail = failBatch('reservation', 'lost');
  try {
    const r0 = reservationBatchCounters();
    const rs = await burstBehindLocks(16);
    const codes = rs.map((r) => r.status);
    expect(reservationBatchCounters().failures - r0.failures).toBe(1);
    const failed = codes.filter((c) => c >= 500).length;
    expect(failed, JSON.stringify(codes)).toBeGreaterThan(0);
    expect(codes.filter((c) => c === 201).length + failed, JSON.stringify(codes)).toBe(16);
    // The lost batch did commit: its allocations stay (the reconciler's recompute reclaims
    // them), once each. Run again, they would have been reserved a second time.
    const l = await ledger();
    expect(l.allocatedCpu - l.sandboxCpu).toBe(failed);
    expect(l.admissions).toBe(0);
  } finally { fail.mockRestore(); signal.mockRestore(); }
}, T);


// flags.create_admit_setwise: the org's queued admissions go out as ONE statement
// (sandbox_spawn_admit_pool_batch), not a transaction of one statement each. Every
// limit holds exactly as it does one create at a time, and its failures are judged
// as the transaction's were.

/** While `fn` runs: admission batch transactions sent (pipelinedTransaction calls whose rows are admissions;
 *  settleLostBatch's first row is its lock, not an admission) and set-wise admission statements sent. */
async function admissionTransactions<T>(fn: () => Promise<T>): Promise<{ out: T; transactions: number; setwise: number }> {
  const real = pipeline.pipelinedTransaction;
  const realExecute = db.execute.bind(db);
  const dialect = new PgDialect();
  let transactions = 0, setwise = 0;
  const spy = spyOn(pipeline, 'pipelinedTransaction').mockImplementation((async (d: any, run: any, opts: any) => {
    const out = await real(d, run, opts);
    if (Array.isArray(out) && out.length >= 2 && out[0]?.[0] && 'admitted' in out[0][0]) transactions++;
    return out;
  }) as any);
  const exec = spyOn(db, 'execute').mockImplementation((async (q: any) => {
    try { if (dialect.sqlToQuery(q).sql.includes('sandbox_spawn_admit_pool_batch')) setwise++; } catch { /* not a drizzle sql */ }
    return realExecute(q);
  }) as any);
  try { const out = await fn(); return { out, transactions, setwise }; } finally { spy.mockRestore(); exec.mockRestore(); }
}

dbTest('set-wise on: 24 creates at once admit in batches with no admission transaction, all placed, nothing left over', async () => {
  await setting(true);
  await setConfig(K.CREATE_ADMIT_SETWISE, true, 'gate-batch-test');
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const a0 = admitBatchCounters();
    const { out: rs, transactions, setwise } = await admissionTransactions(() => burstBehindLocks(24));
    for (const r of rs) expect(r.status, await r.clone().text()).toBe(201);
    const adm = delta(a0, admitBatchCounters());
    expect(adm.items).toBe(24);
    expect(adm.batches, JSON.stringify(adm)).toBeLessThan(24);
    // Every batch of more than one admission was the one statement: no batch transaction.
    expect(transactions).toBe(0);
    expect(setwise).toBeGreaterThanOrEqual(1);
    expect(admitBatchCounters().failures - a0.failures).toBe(0);
    expect(await ledger()).toEqual({ sandboxes: 24, sandboxCpu: 24, allocatedCpu: 24, admissions: 0 });
  } finally { signal.mockRestore(); }
}, T);

dbTest('set-wise on: the in-flight cap admits exactly the cap of 20 creates sent at once', async () => {
  await setting(true, 7);
  await setConfig(K.CREATE_ADMIT_SETWISE, true, 'gate-batch-test');
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const a0 = admitBatchCounters();
    const { out: rs, transactions, setwise } = await admissionTransactions(() => burstBehindLocks(20));
    const codes = rs.map((r) => r.status);
    expect(codes.filter((c) => c === 201).length, JSON.stringify(codes)).toBe(7);
    expect(codes.filter((c) => c === 429).length, JSON.stringify(codes)).toBe(13);
    const adm = delta(a0, admitBatchCounters());
    expect(adm.items).toBe(20);
    expect(adm.batches, JSON.stringify(adm)).toBeLessThanOrEqual(6);
    expect(transactions).toBe(0);
    expect(setwise).toBeGreaterThanOrEqual(1);
    expect(admitBatchCounters().failures - a0.failures).toBe(0);
    expect(await ledger()).toEqual({ sandboxes: 7, sandboxCpu: 7, allocatedCpu: 7, admissions: 0 });
  } finally { signal.mockRestore(); }
}, T);

dbTest('set-wise on: the org pool admits exactly what fits of 12 two-vCPU creates sent at once, the rest refused for cpu', async () => {
  await setting(true, 1000, { maxTotalCpu: 9 });
  await setConfig(K.CREATE_ADMIT_SETWISE, true, 'gate-batch-test');
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  const two = () => app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: templateName, name: `gate-batch-${process.pid}-${++seq}`, cpu: 2, ram_mb: 512, disk_gb: 2,
      wait: false, pool: POOL, pool_fallback: 'none' }),
  });
  const held = await pg.reserve();
  try {
    await held`BEGIN`;
    await held`SELECT pg_advisory_xact_lock(hashtext(${`sbx-admit:${org}`}))`;
    const a0 = admitBatchCounters();
    const { out: rs, setwise } = await admissionTransactions(async () => {
      const sent = Promise.all(Array.from({ length: 12 }, () => two()));
      await Bun.sleep(1_000);
      await held`COMMIT`;
      return sent;
    });
    // The refusals below were judged inside a set-wise statement, not by a fallback.
    expect(setwise).toBeGreaterThanOrEqual(1);
    expect(admitBatchCounters().failures - a0.failures).toBe(0);
    const bodies = await Promise.all(rs.map(async (r) => ({ status: r.status, body: await r.json().catch(() => null) as any })));
    // 9 vCPU of pool: four 2-vCPU creates (8), the fifth would make 10.
    expect(bodies.filter((b) => b.status === 201).length, JSON.stringify(bodies.map((b) => b.status))).toBe(4);
    const refused = bodies.filter((b) => b.status !== 201);
    expect(refused.length).toBe(8);
    for (const b of refused) expect([b.status, JSON.stringify(b.body)]).toEqual([429, expect.stringContaining('cpu')]);
    expect(await ledger()).toEqual({ sandboxes: 4, sandboxCpu: 8, allocatedCpu: 8, admissions: 0 });
  } finally {
    await held`ROLLBACK`.catch(() => {});
    held.release();
    signal.mockRestore();
  }
}, T);

/** Fail the first set-wise admission statement: refused by the server (nothing ran), its answer lost after it committed, or its connection dropped before it ran. */
function failSetwise(how: 'refused' | 'lost' | 'dropped') {
  const real = db.execute.bind(db);
  const dialect = new PgDialect();
  let armed = true;
  return spyOn(db, 'execute').mockImplementation((async (q: any) => {
    const text = (() => { try { return dialect.sqlToQuery(q).sql; } catch { return ''; } })();
    if (!armed || !text.includes('sandbox_spawn_admit_pool_batch')) return real(q);
    armed = false;
    if (how === 'refused') throw Object.assign(new Error('deadlock detected'), { name: 'PostgresError', code: '40P01' });
    if (how === 'dropped') throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
    await real(q);
    throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
  }) as any);
}

for (const how of ['refused', 'lost', 'dropped'] as const) {
  dbTest(`set-wise on: a set-wise admission ${how === 'refused' ? 'the server refused' : how === 'lost' ? 'whose answer was lost after it committed' : 'whose connection dropped before it ran'} still admits exactly the cap, no admission left`, async () => {
    await setting(true, 7);
    await setConfig(K.CREATE_ADMIT_SETWISE, true, 'gate-batch-test');
    const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
    const fail = failSetwise(how);
    try {
      const a0 = admitBatchCounters();
      const rs = await burstBehindLocks(20);
      const codes = rs.map((r) => r.status);
      expect(admitBatchCounters().failures - a0.failures).toBe(1);
      expect(codes.filter((c) => c === 201).length, JSON.stringify(codes)).toBe(7);
      expect(codes.filter((c) => c === 429).length, JSON.stringify(codes)).toBe(13);
      expect(await ledger()).toEqual({ sandboxes: 7, sandboxCpu: 7, allocatedCpu: 7, admissions: 0 });
    } finally { fail.mockRestore(); signal.mockRestore(); }
  }, T);
}

// RESERVATION SET-WISE (flags.create_reserve_setwise, scheduler.ts reservationSetwise): a host's batch of
// reservations is one statement after its one pick (placement.reserve_pick_once), only for an org that batches
// its gates and opted in. scheduler.reserveSetwise.int.test.ts proves the statement answers what the applies do.
const swDelta = (a: { batches: number; items: number }) => delta(a, reservationSetwiseCounters());

dbTest('reservation set-wise on: 24 creates at once, each host\'s queued reservations apply set-wise, all placed, nothing left over', async () => {
  await setting(true);
  await setConfig(K.RESERVE_PICK_ONCE, true, 'gate-batch-test');
  await setConfig(K.CREATE_RESERVE_SETWISE, true, 'gate-batch-test');
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const [r0, s0] = [reservationBatchCounters(), reservationSetwiseCounters()];
    const rs = await burstBehindLocks(24);
    for (const r of rs) expect(r.status, await r.clone().text()).toBe(201);
    const resv = delta(r0, reservationBatchCounters()), sw = swDelta(s0);
    expect(resv.items).toBe(24);
    expect(sw.batches, JSON.stringify({ resv, sw })).toBeGreaterThan(0);
    expect(reservationBatchCounters().failures).toBe(r0.failures);
    expect(await ledger()).toEqual({ sandboxes: 24, sandboxCpu: 24, allocatedCpu: 24, admissions: 0 });
    const recent = await pg`SELECT count(*)::int AS n, COALESCE(sum(cpu), 0)::int AS cpu FROM host_recent_reservations WHERE host_id = ANY(${fleet})`;
    expect(recent[0]).toEqual({ n: 24, cpu: 24 });
  } finally { signal.mockRestore(); }
}, T);

dbTest('reservation set-wise flag on: an org that opted out, or does not batch its gates, never applies set-wise', async () => {
  await setConfig(K.RESERVE_PICK_ONCE, true, 'gate-batch-test');
  await setConfig(K.CREATE_RESERVE_SETWISE, true, 'gate-batch-test');
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    // Batching its gates, opted out by its own override: its reservations batch, none set-wise.
    await setting(true, 1000, { createReserveSetwise: false });
    let [r0, s0] = [reservationBatchCounters(), reservationSetwiseCounters()];
    for (const r of await burstBehindLocks(16)) expect(r.status, await r.clone().text()).toBe(201);
    const resv = delta(r0, reservationBatchCounters());
    expect(resv.batches, JSON.stringify(resv)).toBeLessThan(resv.items);
    expect(swDelta(s0)).toEqual({ batches: 0, items: 0 });
    expect(await ledger()).toEqual({ sandboxes: 16, sandboxCpu: 16, allocatedCpu: 16, admissions: 0 });
    await reset();
    // Not batching its gates (the flag's only reach): nothing batched, nothing set-wise.
    await setting(false);
    [r0, s0] = [reservationBatchCounters(), reservationSetwiseCounters()];
    for (const r of await burstBehindLocks(16)) expect(r.status, await r.clone().text()).toBe(201);
    expect(delta(r0, reservationBatchCounters())).toEqual({ batches: 0, items: 0 });
    expect(swDelta(s0)).toEqual({ batches: 0, items: 0 });
    expect(await ledger()).toEqual({ sandboxes: 16, sandboxCpu: 16, allocatedCpu: 16, admissions: 0 });
  } finally { signal.mockRestore(); }
}, T);

// Last: a fleet of 10 vCPU leaves the create supply the org pool is read from smaller for a while.
dbTest('reservation set-wise on: hosts with room for 10 take exactly 10 of 16 creates sent at once', async () => {
  await setting(true);
  await setConfig(K.RESERVE_PICK_ONCE, true, 'gate-batch-test');
  await setConfig(K.CREATE_RESERVE_SETWISE, true, 'gate-batch-test');
  await pg`UPDATE hosts SET cpu_total = 5 WHERE id = ANY(${fleet})`;
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const s0 = reservationSetwiseCounters();
    const rs = await burstBehindLocks(16);
    const codes = rs.map((r) => r.status);
    expect(codes.filter((c) => c === 201).length, JSON.stringify(codes)).toBe(10);
    expect(swDelta(s0).batches).toBeGreaterThan(0);
    expect(await ledger()).toEqual({ sandboxes: 10, sandboxCpu: 10, allocatedCpu: 10, admissions: 0 });
    const [h] = await pg`SELECT max(cpu_allocated)::int AS most FROM hosts WHERE id = ANY(${fleet})`;
    expect(h.most).toBe(5);
  } finally { signal.mockRestore(); }
}, T);
