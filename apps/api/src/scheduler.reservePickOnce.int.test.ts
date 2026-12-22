// placement.reserve_pick_once: a batch of one host's burst reservations picks the host once.
//
// A burst create reserves the host its rank read chose with a pick pinned to that host
// (scheduler.ts reserveSpread), and with flags.create_gate_batch the reservations of one
// host that queue behind two in flight go out as one transaction (reservationBatcher).
// Today every reservation of that batch sends its own pick: 16 copies of the ranking
// statement, each parsed, planned and run with the host row locked, so a host's batches,
// which run one after another on that lock, take 22-25 ms of server time prepared and
// 59-63 ms on a connection that has not prepared them (local PG16, prod-shaped metadata).
// With the flag a pick that repeats the one sent before it is left out; each apply still
// re-checks every capacity term against the allocations ahead of it.
//
// Real Postgres, the real reserveHost and batcher. Batching is made certain, not a matter
// of timing: another connection holds the host row while the reservations queue, so the
// first two go out alone and wait on the server, and every later one queues behind them.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeHostCommand } from './test/factories';
import { __setConfigValueForTest, cfgBool, K } from './config';
import { cpuAllocRatio, newBurstSpread, reservationBatchCounters, reservationBatchStatements, reserveHost, type Reservation } from './scheduler';
import * as pipeline from './db/pipeline';
import { waitForWork } from './commandWake';

const FLAG = 'placement.reserve_pick_once';
const POOL = `rpo-${process.pid}`;
const POLICY_V = 5_000_000 + (process.pid % 100_000) * 10;
const BOX = { cpu: 1, ramMb: 512, diskGb: 1 };
const dialect = new PgDialect();

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';

/** A burst create's reservation request: the spread pick, batched. */
const burstReq = (extra: Record<string, unknown> = {}) => ({
  ...BOX, minSecretPolicyV: POLICY_V, pool: POOL, poolFallback: 'none' as const,
  burstSpread: newBurstSpread(), gateBatch: true, ...extra,
});

const allocatedCpu = async () => Number((await pg!`SELECT cpu_allocated FROM hosts WHERE id = ${HOST}`)[0].cpu_allocated);
const resetHost = async (cpuTotal = 64) => {
  await pg!`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`;
  await pg!`UPDATE hosts SET cpu_total = ${cpuTotal}, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, last_heartbeat = now() WHERE id = ${HOST}`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  const md = { cpu_used_pct: 5, load1: 1, s3Configured: true, diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 } };
  await pg`UPDATE hosts
              SET state = 'ready', pool = ${POOL},
                  cpu_total = 64, cpu_allocated = 0, ram_total_mb = 262144, ram_allocated_mb = 0,
                  disk_total_gb = 4000, disk_allocated_gb = 0, gpu_total = 0, gpu_allocated = 0,
                  proxy_reachable = true, secret_policy_v = ${POLICY_V},
                  family = '', last_heartbeat = now(), metadata = ${pg.json(md)}::jsonb
            WHERE id = ${HOST}`;
});
afterEach(() => {
  __setConfigValueForTest(FLAG, undefined);
  __setConfigValueForTest(K.PREFER_POLLING_HOSTS, undefined);
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

const isPick = (s: SQL) => dialect.sqlToQuery(s).sql.includes(`set_config('pt.reserve_pick'`);
const isApply = (s: SQL) => dialect.sqlToQuery(s).sql.includes(`current_setting('pt.reserve_pick'`);

type Tx = { picks: number; applies: number; reserved: number };

/** Every reservation transaction sent while `fn` runs: its picks, its applies and how many of them reserved. */
async function watchReservations<T>(fn: () => Promise<T>): Promise<{ out: T; txs: Tx[] }> {
  const real = pipeline.pipelinedTransaction;
  const txs: Tx[] = [];
  const spy = spyOn(pipeline, 'pipelinedTransaction').mockImplementation(((d: any, run: any, opts: any) => real(d, async (tx: any) => {
    const send = tx.send;
    tx.send = async (qs: SQL[], o: any) => {
      const at = qs.map((s, i) => (isApply(s) ? i : -1)).filter((i) => i >= 0);
      const t = at.length ? { picks: qs.filter(isPick).length, applies: at.length, reserved: 0 } : null;
      if (t) txs.push(t);
      const rows = await send(qs, o);
      if (t) t.reserved = at.filter((i) => rows[i]?.[0]).length;
      return rows;
    };
    return run(tx);
  }, opts)) as any);
  try { return { out: await fn(), txs }; } finally { spy.mockRestore(); }
}

/**
 * `n` burst reservations of HOST sent while another connection holds its row: they batch, certainly.
 * `beforeCommit` runs in that connection's transaction once they have queued.
 */
async function burstBehindRowLock(n: number, req: (i: number) => Record<string, unknown>, beforeCommit?: (held: any) => Promise<unknown>) {
  const held = await pg!.reserve();
  let open = false;
  try {
    await held`BEGIN`;
    open = true;
    await held`SELECT id FROM hosts WHERE id = ${HOST} FOR NO KEY UPDATE`;
    const sent = Promise.allSettled(Array.from({ length: n }, (_, i) => reserveHost(burstReq(req(i)) as any)));
    await Bun.sleep(800);
    await beforeCommit?.(held);
    await held`COMMIT`;
    open = false;
    return await sent;
  } finally {
    if (open) await held`ROLLBACK`.catch(() => {});
    held.release();
  }
}

const ids = (rs: PromiseSettledResult<any>[]) => rs.map((r) => (r.status === 'fulfilled' ? r.value?.id ?? null : `error ${r.reason?.code ?? r.reason}`));
const batched = (txs: Tx[]) => txs.filter((t) => t.applies > 1);

describe('a batch of one host\'s burst reservations', () => {
  dbTest('flag off (today): every reservation of a batch sends its own pick', async () => {
    await resetHost();
    __setConfigValueForTest(FLAG, false);
    const { out, txs } = await watchReservations(() => burstBehindRowLock(18, () => ({})));
    expect(ids(out)).toEqual(Array(18).fill(HOST));
    const multi = batched(txs);
    expect(multi.length).toBeGreaterThan(0);
    for (const t of multi) expect(t.picks).toBe(t.applies);
    expect(await allocatedCpu()).toBe(18 * BOX.cpu);
  }, 30_000);

  // The discriminating case: creates of different templates, built while different hosts
  // were polling, still send one pick per batch (their picks are pinned and rank nothing).
  dbTest('flag on: one pick per batch whatever each create\'s template or the polling hosts, and every reservation counts', async () => {
    await resetHost();
    __setConfigValueForTest(FLAG, true);
    __setConfigValueForTest(K.PREFER_POLLING_HOSTS, true);
    const stop = new AbortController();
    void waitForWork(`host_rpo_poll_${process.pid}`, 30_000, stop.signal).catch(() => {});
    try {
      const r0 = reservationBatchCounters();
      const { out, txs } = await watchReservations(() => burstBehindRowLock(34, (i) => ({
        preferTemplateDir: `org_rpo__tpl-${i % 3}`, preferTemplateId: `tpl_rpo_${i % 3}`, preferSnapshotName: `snap-rpo-${i % 2}`,
      })));
      expect(ids(out)).toEqual(Array(34).fill(HOST));
      const multi = batched(txs);
      expect(multi.length).toBeGreaterThan(0);
      for (const t of multi) expect(t.picks, JSON.stringify(multi)).toBe(1);
      const r1 = reservationBatchCounters();
      expect(r1.items - r0.items).toBe(34);
      expect(await allocatedCpu()).toBe(34 * BOX.cpu);
      const [{ n }] = await pg!`SELECT count(*)::int AS n FROM host_recent_reservations WHERE host_id = ${HOST}`;
      expect(n).toBe(34);
    } finally { stop.abort(); }
  }, 30_000);

  dbTest('flag on: a host with room for 10 takes exactly 10 of 18, the applies past its room reserve nothing', async () => {
    const room = 10;
    const cpuTotal = Math.ceil(room / cpuAllocRatio());
    await resetHost(cpuTotal);
    const fits = Math.floor(cpuTotal * cpuAllocRatio());
    __setConfigValueForTest(FLAG, true);
    try {
      const { out, txs } = await watchReservations(() => burstBehindRowLock(18, () => ({})));
      const placed = ids(out).filter((x) => x === HOST).length;
      expect(ids(out).filter((x) => x !== HOST && x !== null)).toEqual([]);
      expect(placed).toBe(fits);
      expect(await allocatedCpu()).toBe(fits * BOX.cpu);
      for (const t of batched(txs)) expect(t.picks).toBe(1);
    } finally { await resetHost(); }
  }, 30_000);

  // The batch's one pick names no host (the host was cordoned while the reservations queued, after
  // their rank reads chose it): pt.reserve_pick stays '' and every apply behind it reserves nothing.
  dbTest('flag on: a host cordoned while its batch queued takes none of it, and the batch still sends one pick', async () => {
    await resetHost();
    __setConfigValueForTest(FLAG, true);
    try {
      const { out, txs } = await watchReservations(() => burstBehindRowLock(18, () => ({}), (held) =>
        held`UPDATE hosts SET metadata = metadata || '{"cordoned": "true"}'::jsonb WHERE id = ${HOST}`));
      const multi = batched(txs);
      expect(multi.length).toBeGreaterThan(0);
      for (const t of multi) { expect(t.picks).toBe(1); expect(t.reserved).toBe(0); }
      // The two that went out alone were already waiting on the row when the cordon committed, and a
      // locking read re-checks the metadata gates as of its own snapshot (placementMetadata): they may
      // land, as they do without the flag. Nothing else does.
      const lone = txs.filter((t) => t.applies === 1).reduce((s, t) => s + t.reserved, 0);
      const placed = ids(out).filter((x) => x === HOST).length;
      expect(ids(out).filter((x) => x !== HOST && x !== null)).toEqual([]);
      expect(placed).toBe(lone);
      expect(placed).toBeLessThanOrEqual(2);
      expect(await allocatedCpu()).toBe(placed * BOX.cpu);
      const [{ n }] = await pg!`SELECT count(*)::int AS n FROM host_recent_reservations WHERE host_id = ${HOST}`;
      expect(n).toBe(placed);
    } finally {
      await pg!`UPDATE hosts SET metadata = metadata - 'cordoned' WHERE id = ${HOST}`;
    }
  }, 30_000);

  dbTest('flag on: requests that differ each send their pick, and each reserves its own size', async () => {
    await resetHost();
    __setConfigValueForTest(FLAG, true);
    // Every request differs from every other (its secret-policy floor, a WHERE term), whatever order they queue in.
    const { out, txs } = await watchReservations(() => burstBehindRowLock(18, (i) => ({ cpu: 1 + (i % 2), minSecretPolicyV: POLICY_V - i })));
    expect(ids(out)).toEqual(Array(18).fill(HOST));
    expect(batched(txs).length).toBeGreaterThan(0);
    for (const t of batched(txs)) expect(t.picks).toBe(t.applies);
    expect(await allocatedCpu()).toBe(9 * 1 + 9 * 2);
  }, 30_000);

  // A create's open spawn transaction holds FOR KEY SHARE on its host's row (its sandbox and
  // host command reference it). The reservation's pick locks FOR NO KEY UPDATE, which does not
  // conflict with it; leaving repeated picks out takes no new lock.
  dbTest('flag on: with a create open on the host, a batched burst all reserves, no deadlock and no wait for the create', async () => {
    await resetHost();
    __setConfigValueForTest(FLAG, true);
    const c = await pg!.reserve();
    await c`BEGIN`;
    await makeHostCommand(c as any, { hostId: HOST });
    try {
      const t0 = performance.now();
      const { out, txs } = await watchReservations(() => burstBehindRowLock(34, () => ({})));
      expect(ids(out)).toEqual(Array(34).fill(HOST));
      expect(performance.now() - t0).toBeLessThan(5_000);
      expect(batched(txs).length).toBeGreaterThan(0);
      for (const t of batched(txs)) expect(t.picks).toBe(1);
      expect(await allocatedCpu()).toBe(34 * BOX.cpu);
    } finally {
      await c`ROLLBACK`.catch(() => {});
      c.release();
    }
  }, 30_000);
});

describe('reservationBatchStatements', () => {
  test('placement.reserve_pick_once is off by default', () => {
    __setConfigValueForTest(FLAG, undefined);
    expect(cfgBool(K.RESERVE_PICK_ONCE)).toBe(false);
  });

  const r = (shape: string, n: number): Reservation => {
    const pick = sql`SELECT set_config('pt.reserve_pick', ${shape}, true), ${n}::int AS n`;
    const apply = sql`SELECT ${n}::int AS apply`;
    return { pick, apply, statements: [pick, apply] };
  };
  const text = (s: SQL) => JSON.stringify(dialect.sqlToQuery(s));

  test('off: every pick, each before its apply', () => {
    const items = [r('a', 1), r('a', 1), r('b', 1)];
    const { statements, applyAt } = reservationBatchStatements(items, false);
    expect(statements.map(text)).toEqual(items.flatMap((x) => x.statements).map(text));
    expect(applyAt).toEqual([1, 3, 5]);
  });

  test('on: a pick that is the same statement as the pick sent last is left out; a different one in between is not', () => {
    const items = [r('a', 1), r('a', 1), r('b', 1), r('b', 1), r('a', 1), r('a', 2)];
    const { statements, applyAt } = reservationBatchStatements(items, true);
    const want = [items[0]!.pick, items[0]!.apply, items[1]!.apply, items[2]!.pick, items[2]!.apply, items[3]!.apply,
      items[4]!.pick, items[4]!.apply, items[5]!.pick, items[5]!.apply];
    expect(statements.map(text)).toEqual(want.map(text));
    expect(applyAt).toEqual([1, 2, 4, 5, 7, 9]);
  });
});
