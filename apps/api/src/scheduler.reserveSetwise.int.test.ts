// flags.create_reserve_setwise: one host's batch of burst reservations applies as ONE statement
// (scheduler.ts reservationSetwise / reservationSetwiseStatement) and answers exactly what the
// per-reservation applies of reservationBatchStatements answer.
//
// Real Postgres. Each trial builds a host at a random capacity edge (counters near and past the
// room, a CPU and a RAM ratio, a pool RAM ratio, a GPU host, a gate that fails) and a batch of
// one burst create's reservations (its size, its org's RAM factor, host facts asked or not), runs
// the batch per reservation and then set-wise from the same starting row, and compares every
// reservation's answer, the host's counters and the host_recent_reservations rows.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { __setConfigValueForTest, K } from './config';
import { db } from './db/client';
import * as pipeline from './db/pipeline';
import { sql } from 'drizzle-orm';
import { burstReservationFor, newBurstSpread, reservationBatchCounters, reservationBatchStatements, reservationSetwise, reservationSetwiseCounters, reservationSetwiseStatement, reserveHost, type Reservation } from './scheduler';

const POOL = `rsw-${process.pid}`;
const POLICY_V = 7_000_000 + (process.pid % 100_000) * 10;
const dialect = new PgDialect();

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';

/** A deterministic PRNG, so a failing trial can be named and run again. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
const pickOf = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

type HostState = {
  cpuTotal: number; cpuAlloc: number; ramTotal: number; ramAlloc: number; diskTotal: number; diskAlloc: number;
  gpuTotal: number; pool: string; policyV: number;
};

async function setHost(h: HostState) {
  await pg!`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`;
  await pg!`UPDATE hosts
               SET state = 'ready', pool = ${h.pool}, cpu_total = ${h.cpuTotal}, cpu_allocated = ${h.cpuAlloc},
                   ram_total_mb = ${h.ramTotal}, ram_allocated_mb = ${h.ramAlloc},
                   disk_total_gb = ${h.diskTotal}, disk_allocated_gb = ${h.diskAlloc},
                   gpu_total = ${h.gpuTotal}, gpu_allocated = 0, secret_policy_v = ${h.policyV},
                   last_heartbeat = now()
             WHERE id = ${HOST}`;
}

async function hostAfter() {
  const [h] = await pg!`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id = ${HOST}`;
  const rec = await pg!`SELECT cpu, ram_mb, disk_gb, gpus FROM host_recent_reservations WHERE host_id = ${HOST} ORDER BY cpu, ram_mb, disk_gb`;
  return { cpu: Number(h.cpu_allocated), ram: Number(h.ram_allocated_mb), disk: Number(h.disk_allocated_gb),
           recent: rec.map((r: any) => [Number(r.cpu), Number(r.ram_mb), Number(r.disk_gb), Number(r.gpus)]) };
}

/** Run a batch's statements as the batcher does (one transaction) and answer each reservation's row. */
async function runPerRow(items: Reservation[]) {
  const { statements, applyAt } = reservationBatchStatements(items, true);
  const rows = await pipeline.pipelinedTransaction(db, (t: any) => t.send(statements, { commit: true })) as any[][];
  return applyAt.map((at) => rows[at]?.[0] ?? null);
}
async function runSetwise(items: Reservation[]) {
  const sw = reservationSetwise(items, true);
  expect(sw).not.toBeNull();
  const rows = await pipeline.pipelinedTransaction(db, (t: any) => t.send(sw!.statements, { commit: true })) as any[][];
  return sw!.answers(rows[1] ?? []).map((r) => r ?? null);
}

/** One pick, then the given statements, in one transaction; the rows of each statement after the pick. */
async function runAfterPick(pick: any, statements: any[]) {
  const rows = await pipeline.pipelinedTransaction(db, (t: any) => t.send([pick, ...statements], { commit: true })) as any[][];
  return rows.slice(1);
}

const norm = (r: any) => (r == null ? null : { ...r, facts_secret_policy_v: r.facts_secret_policy_v == null ? null : Number(r.facts_secret_policy_v) });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  const md = { cpu_used_pct: 5, load1: 1, s3Configured: true, netPolicyV: 3, cpuBurstV: 1, diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 } };
  await pg`UPDATE hosts SET proxy_reachable = true, family = '', metadata = ${pg.json(md)}::jsonb WHERE id = ${HOST}`;
  __setConfigValueForTest(K.RESERVE_PICK_ONCE, true);
});
afterEach(() => {
  __setConfigValueForTest(K.CPU_ALLOC_RATIO, undefined);
  __setConfigValueForTest(K.CPU_ALLOC_RATIO_BY_POOL, undefined);
  __setConfigValueForTest(K.RAM_ALLOC_RATIO, undefined);
  __setConfigValueForTest(K.RAM_ALLOC_RATIO_BY_POOL, undefined);
  __setConfigValueForTest(K.CREATE_RESERVE_SETWISE, undefined);
});
afterAll(async () => {
  __setConfigValueForTest(K.RESERVE_PICK_ONCE, undefined);
  if (!pg) return;
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

const burstReq = (shape: { cpu: number; ramMb: number; diskGb: number }, extra: Record<string, unknown> = {}) => ({
  ...shape, minSecretPolicyV: POLICY_V, pool: POOL, poolFallback: 'none' as const,
  burstSpread: newBurstSpread(), gateBatch: true, reserveSetwise: true, ...extra,
});

describe('a set-wise batch answers what its per-reservation applies answer', () => {
  dbTest('random host edges, sizes, factors, ratios and gates: same reservations, refusals, counters and recent rows', async () => {
    const r = rng(20261228);
    let trials = 0, admittedSome = 0, refusedSome = 0, mixed = 0;
    for (let t = 0; t < 160; t++) {
      const shape = { cpu: pickOf(r, [1, 2, 4]), ramMb: pickOf(r, [512, 1024, 4096]), diskGb: pickOf(r, [1, 2, 20]) };
      const n = 2 + Math.floor(r() * 15);
      const cpuTotal = pickOf(r, [4, 8, 32, 64]);
      const ramTotal = pickOf(r, [8192, 16384, 65536]);
      const diskTotal = pickOf(r, [40, 100, 4000]);
      const h: HostState = {
        cpuTotal, ramTotal, diskTotal,
        // Allocations from empty to past the room (a host the reconciler has not caught up with).
        cpuAlloc: Math.floor(r() * cpuTotal * 1.6), ramAlloc: Math.floor(r() * ramTotal * 1.4), diskAlloc: Math.floor(r() * diskTotal * 1.1),
        gpuTotal: r() < 0.15 ? 1 : 0,
        pool: r() < 0.08 ? `${POOL}-other` : POOL,
        policyV: r() < 0.08 ? POLICY_V - 1 : POLICY_V,
      };
      __setConfigValueForTest(K.CPU_ALLOC_RATIO, pickOf(r, [1, 1.5, 2]));
      __setConfigValueForTest(K.CPU_ALLOC_RATIO_BY_POOL, t % 4 === 0 ? { [POOL]: 0.5 } : undefined);
      __setConfigValueForTest(K.RAM_ALLOC_RATIO, pickOf(r, [1, 1.3]));
      __setConfigValueForTest(K.RAM_ALLOC_RATIO_BY_POOL, r() < 0.3 ? { [POOL]: 1.2 } : undefined);
      const extra: Record<string, unknown> = {};
      if (r() < 0.3) extra.ramOvercommit = pickOf(r, [1.5, 2]);
      if (r() < 0.5) extra.returnHostFacts = true;
      const items = Array.from({ length: n }, () => burstReservationFor(burstReq(shape, extra) as any, HOST, POOL));

      await setHost(h);
      const perRow = (await runPerRow(items)).map(norm);
      const perRowHost = await hostAfter();
      await setHost(h);
      const setwise = (await runSetwise(items)).map(norm);
      const setwiseHost = await hostAfter();

      expect([t, setwise]).toEqual([t, perRow]);
      expect([t, setwiseHost]).toEqual([t, perRowHost]);
      trials++;
      const got = perRow.filter((x) => x !== null).length;
      if (got > 0) admittedSome++;
      if (got < n) refusedSome++;
      if (got > 0 && got < n) mixed++;
    }
    // The trials reached every outcome: all admitted, all refused, and room running out inside the batch.
    expect(trials).toBe(160);
    expect(admittedSome).toBeGreaterThan(20);
    expect(refusedSome).toBeGreaterThan(20);
    expect(mixed).toBeGreaterThan(10);
  }, 120_000);

  dbTest('the statement itself on batches of mixed sizes and RAM factors: the walk goes on past a refusal, each item its own factor', async () => {
    // A burst's batch is one shape and one factor (the pick names both, reservationSetwise). The statement does not
    // rely on that: here each reservation has its own size and factor behind ONE pick, against the same applies.
    const r = rng(4242);
    let skippedPast = 0;
    for (let t = 0; t < 120; t++) {
      const n = 2 + Math.floor(r() * 12);
      const cpuTotal = pickOf(r, [4, 8, 16]);
      const ramTotal = pickOf(r, [4096, 8192, 16384]);
      const diskTotal = pickOf(r, [20, 60, 200]);
      const h: HostState = {
        cpuTotal, ramTotal, diskTotal,
        cpuAlloc: Math.floor(r() * cpuTotal * 1.2), ramAlloc: Math.floor(r() * ramTotal * 1.2), diskAlloc: Math.floor(r() * diskTotal),
        gpuTotal: r() < 0.15 ? 1 : 0, pool: POOL, policyV: POLICY_V,
      };
      __setConfigValueForTest(K.CPU_ALLOC_RATIO, pickOf(r, [1, 1.5]));
      __setConfigValueForTest(K.RAM_ALLOC_RATIO, pickOf(r, [1, 1.3]));
      const facts = r() < 0.5;
      const items = Array.from({ length: n }, () => burstReservationFor(burstReq(
        { cpu: pickOf(r, [0, 1, 2, 4, 8]), ramMb: pickOf(r, [256, 1024, 4096]), diskGb: pickOf(r, [0, 1, 10, 40]) },
        { ...(r() < 0.4 ? { ramOvercommit: pickOf(r, [1.5, 2]) } : {}), ...(facts ? { returnHostFacts: true } : {}) },
      ) as any, HOST, POOL));
      const pick = burstReservationFor(burstReq({ cpu: 0, ramMb: 0, diskGb: 0 }) as any, HOST, POOL).pick;

      await setHost(h);
      const perRow = (await runAfterPick(pick, items.map((x) => x.apply))).map((rows) => norm(rows?.[0] ?? null));
      const perRowHost = await hostAfter();
      await setHost(h);
      const [rows] = await runAfterPick(pick, [reservationSetwiseStatement(items.map((x) => x.setwise!))]);
      const byOrd = new Map((rows ?? []).map(({ ord, ...rest }: any) => [Number(ord), rest]));
      const setwise = items.map((_, i) => norm(byOrd.get(i + 1) ?? null));
      const setwiseHost = await hostAfter();

      expect([t, setwise]).toEqual([t, perRow]);
      expect([t, setwiseHost]).toEqual([t, perRowHost]);
      // A reservation admitted after one refused: the walk did not stop at the first that did not fit.
      const firstRefused = perRow.indexOf(null);
      if (firstRefused >= 0 && perRow.slice(firstRefused).some((x) => x !== null)) skippedPast++;
    }
    expect(skippedPast).toBeGreaterThan(10);
  }, 120_000);

  dbTest('a host the pick locked whose gates the reservations fail: every apply and the set-wise statement refuse, nothing written', async () => {
    const h: HostState = { cpuTotal: 64, cpuAlloc: 0, ramTotal: 65536, ramAlloc: 0, diskTotal: 4000, diskAlloc: 0, gpuTotal: 0, pool: POOL, policyV: POLICY_V };
    const shape = { cpu: 1, ramMb: 512, diskGb: 1 };
    // The pick qualifies the host; the reservations ask a newer secret policy than it has.
    const pick = burstReservationFor(burstReq(shape) as any, HOST, POOL).pick;
    const items = Array.from({ length: 4 }, () => burstReservationFor(burstReq(shape, { minSecretPolicyV: POLICY_V + 1 }) as any, HOST, POOL));
    await setHost(h);
    const perRow = await runAfterPick(pick, items.map((x) => x.apply));
    expect(perRow.map((rows) => rows?.[0] ?? null)).toEqual([null, null, null, null]);
    expect(await hostAfter()).toEqual({ cpu: 0, ram: 0, disk: 0, recent: [] });
    await setHost(h);
    const [rows] = await runAfterPick(pick, [reservationSetwiseStatement(items.map((x) => x.setwise!))]);
    expect(rows ?? []).toEqual([]);
    expect(await hostAfter()).toEqual({ cpu: 0, ram: 0, disk: 0, recent: [] });
  }, 30_000);

  dbTest('two batches of one host at once, set-wise or per reservation: the same totals, and never past the room', async () => {
    const shape = { cpu: 2, ramMb: 1024, diskGb: 2 };
    const h: HostState = { cpuTotal: 32, cpuAlloc: 4, ramTotal: 65536, ramAlloc: 0, diskTotal: 4000, diskAlloc: 0, gpuTotal: 0, pool: POOL, policyV: POLICY_V };
    __setConfigValueForTest(K.CPU_ALLOC_RATIO, 1);
    const mk = () => Array.from({ length: 10 }, () => burstReservationFor(burstReq(shape) as any, HOST, POOL));
    await setHost(h);
    const a = await Promise.all([runPerRow(mk()), runPerRow(mk())]);
    const perRowHost = await hostAfter();
    await setHost(h);
    const b = await Promise.all([runSetwise(mk()), runSetwise(mk())]);
    const setwiseHost = await hostAfter();
    const count = (xs: any[][]) => xs.flat().filter((x) => x !== null).length;
    expect(count(b)).toBe(count(a));
    expect(count(a)).toBe(14);      // (32 - 4) / 2
    expect(setwiseHost).toEqual(perRowHost);
    expect(setwiseHost.cpu).toBe(32);
  }, 60_000);

  dbTest('a pool with a CPU ratio of its own stops a set-wise batch at its line, as it stops the applies one by one', async () => {
    const shape = { cpu: 4, ramMb: 1024, diskGb: 2 };
    const h: HostState = { cpuTotal: 80, cpuAlloc: 24, ramTotal: 262144, ramAlloc: 0, diskTotal: 4000, diskAlloc: 0, gpuTotal: 0, pool: POOL, policyV: POLICY_V };
    __setConfigValueForTest(K.CPU_ALLOC_RATIO, 1);
    const before = burstReservationFor(burstReq(shape) as any, HOST, POOL);
    __setConfigValueForTest(K.CPU_ALLOC_RATIO_BY_POOL, { [POOL]: 0.4 });
    const mk = () => Array.from({ length: 5 }, () => burstReservationFor(burstReq(shape) as any, HOST, POOL));
    for (const run of [runPerRow, runSetwise]) {
      await setHost(h);
      expect((await run(mk())).map((x) => x !== null)).toEqual([true, true, false, false, false]);
      expect((await hostAfter()).cpu).toBe(32);   // 80 x 0.4, not 80 x 1
    }
    // Reservations built on either side of a ratio change never share one statement.
    expect(before.setwise!.key).not.toBe(mk()[0]!.setwise!.key);
  }, 30_000);

  dbTest('a host that is no candidate (cordoned): every reservation of either form is refused and nothing is written', async () => {
    const shape = { cpu: 1, ramMb: 512, diskGb: 1 };
    const h: HostState = { cpuTotal: 64, cpuAlloc: 0, ramTotal: 65536, ramAlloc: 0, diskTotal: 4000, diskAlloc: 0, gpuTotal: 0, pool: POOL, policyV: POLICY_V };
    const items = Array.from({ length: 5 }, () => burstReservationFor(burstReq(shape) as any, HOST, POOL));
    await setHost(h);
    await pg!`UPDATE hosts SET state = 'cordoned' WHERE id = ${HOST}`;
    expect(await runPerRow(items)).toEqual([null, null, null, null, null]);
    await setHost(h);
    await pg!`UPDATE hosts SET state = 'cordoned' WHERE id = ${HOST}`;
    expect(await runSetwise(items)).toEqual([null, null, null, null, null]);
    expect(await hostAfter()).toEqual({ cpu: 0, ram: 0, disk: 0, recent: [] });
  }, 30_000);
});

describe('which batches go set-wise', () => {
  const shape = { cpu: 1, ramMb: 512, diskGb: 1 };
  dbTest('only a batch whose every reservation opted in, of one shape, one RAM factor, asking no GPU, with pick-once', async () => {
    const yes = () => burstReservationFor(burstReq(shape) as any, HOST, POOL);
    expect(reservationSetwise([yes(), yes(), yes()], true)).not.toBeNull();
    expect(reservationSetwise([yes(), yes()], false)).toBeNull();                 // pick-once off
    expect(reservationSetwise([yes()], true)).toBeNull();                         // a lone reservation
    const optedOut = burstReservationFor(burstReq(shape, { reserveSetwise: false }) as any, HOST, POOL);
    expect(optedOut.setwise).toBeUndefined();
    expect(reservationSetwise([yes(), optedOut, yes()], true)).toBeNull();        // an org that did not opt in
    const bigger = burstReservationFor(burstReq({ ...shape, cpu: 2 }) as any, HOST, POOL);
    expect(reservationSetwise([yes(), bigger], true)).toBeNull();                 // another shape: another pick
    const factor = burstReservationFor(burstReq(shape, { ramOvercommit: 1.5 }) as any, HOST, POOL);
    expect(reservationSetwise([yes(), factor], true)).toBeNull();                 // another RAM factor
    const gpu = burstReservationFor(burstReq(shape, { gpus: 1, gpuType: null }) as any, HOST, POOL);
    expect(gpu.setwise).toBeUndefined();                                          // a GPU create never
  });

  dbTest('end to end: reserveHost with reserveSetwise sends its host\'s batches set-wise, and they succeed', async () => {
    const h: HostState = { cpuTotal: 64, cpuAlloc: 0, ramTotal: 262144, ramAlloc: 0, diskTotal: 4000, diskAlloc: 0, gpuTotal: 0, pool: POOL, policyV: POLICY_V };
    await setHost(h);
    const isSetwise = (s: any) => dialect.sqlToQuery(s).sql.includes('WITH RECURSIVE h AS MATERIALIZED');
    const real = pipeline.pipelinedTransaction;
    let setwiseSent = 0;
    const setwise0 = reservationSetwiseCounters().batches;
    const failures0 = reservationBatchCounters().failures;
    const spy = spyOn(pipeline, 'pipelinedTransaction').mockImplementation(((d: any, run: any, opts: any) => real(d, async (tx: any) => {
      const send = tx.send;
      tx.send = async (qs: any[], o: any) => { setwiseSent += qs.filter(isSetwise).length; return send(qs, o); };
      return run(tx);
    }, opts)) as any);
    const held = await pg!.reserve();
    try {
      await held`BEGIN`;
      await held`SELECT id FROM hosts WHERE id = ${HOST} FOR NO KEY UPDATE`;
      const sent = Promise.allSettled(Array.from({ length: 12 }, () => reserveHost(burstReq(shape) as any)));
      await Bun.sleep(800);
      await held`COMMIT`;
      const out = await sent;
      expect(out.map((x) => (x.status === 'fulfilled' ? x.value?.id : 'error'))).toEqual(Array(12).fill(HOST));
    } finally { held.release(); spy.mockRestore(); }
    expect(setwiseSent).toBeGreaterThan(0);
    // Sent AND answered set-wise: a statement that failed would rerun each reservation alone and still place all 12.
    expect(reservationSetwiseCounters().batches).toBeGreaterThan(setwise0);
    expect(reservationBatchCounters().failures).toBe(failures0);
    expect((await hostAfter()).cpu).toBe(12);
  }, 30_000);
});

describe('a set-wise batch that fails', () => {
  const shape = { cpu: 1, ramMb: 512, diskGb: 1 };
  dbTest('the server refuses the statement: the batch rolls back, each reservation runs alone, each is placed once', async () => {
    const h: HostState = { cpuTotal: 64, cpuAlloc: 0, ramTotal: 262144, ramAlloc: 0, diskTotal: 4000, diskAlloc: 0, gpuTotal: 0, pool: POOL, policyV: POLICY_V };
    await setHost(h);
    const isSetwise = (s: any) => dialect.sqlToQuery(s).sql.includes('WITH RECURSIVE h AS MATERIALIZED');
    const real = pipeline.pipelinedTransaction;
    let broken = 0;
    // Every set-wise statement is swapped for one the server refuses (22012), as a statement error mid-batch would be.
    const spy = spyOn(pipeline, 'pipelinedTransaction').mockImplementation(((d: any, run: any, opts: any) => real(d, async (tx: any) => {
      const send = tx.send;
      tx.send = async (qs: any[], o: any) => send(qs.map((q) => (isSetwise(q) ? (broken++, sql`SELECT 1/0`) : q)), o);
      return run(tx);
    }, opts)) as any);
    const failures0 = reservationBatchCounters().failures;
    const setwise0 = reservationSetwiseCounters().batches;
    const held = await pg!.reserve();
    try {
      await held`BEGIN`;
      await held`SELECT id FROM hosts WHERE id = ${HOST} FOR NO KEY UPDATE`;
      const sent = Promise.allSettled(Array.from({ length: 12 }, () => reserveHost(burstReq(shape) as any)));
      await Bun.sleep(800);
      await held`COMMIT`;
      const out = await sent;
      expect(out.map((x) => (x.status === 'fulfilled' ? x.value?.id : 'error'))).toEqual(Array(12).fill(HOST));
    } finally { held.release(); spy.mockRestore(); }
    expect(broken).toBeGreaterThan(0);
    expect(reservationBatchCounters().failures).toBeGreaterThan(failures0);
    expect(reservationSetwiseCounters().batches).toBe(setwise0);   // a failed batch is not counted as set-wise
    const after = await hostAfter();
    expect(after.cpu).toBe(12);                                    // nothing counted twice
    expect(after.recent.length).toBe(12);
  }, 30_000);
});
