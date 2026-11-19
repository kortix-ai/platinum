// placement.reserve_before_spawn_tx: WHERE the capacity reservation runs decides
// how long the host row stays locked.
//
// schedule() reserves with one statement, SELECT .. FOR UPDATE + UPDATE hosts.
// Inside the create transaction that row lock lasts until COMMIT, so every
// create placed on the same host waits for the one ahead of it to finish its
// writes and commit. Prod 2026-10-28 ([create-timing], 30 min): schedule p50
// 519 ms / p90 3.7 s on the one-host fast pool, where a whole CI burst lands on
// one row; 74-114 ms p50 on the general hosts.
//
// reserveHost() run BEFORE the transaction is the same statement on its own,
// so its lock ends when it returns, and placeReserved() draws only the vsock cid
// inside the transaction. These cases use the REAL pool, the REAL statements and
// a real held transaction (pg_sleep standing in for the create's writes + commit).

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { schedule, reserveHost, placeReserved, releaseCapacity } from './scheduler';
import { db } from './db/client';

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';
const POOL = `rsv-${process.pid}`;
const POLICY_V = 3_000_000 + (process.pid % 100_000) * 10;
const BOX = { cpu: 1, ramMb: 512, diskGb: 1 };
const REQ = { ...BOX, minSecretPolicyV: POLICY_V, pool: POOL, poolFallback: 'none' as const };
const N = 6;
const HOLD_MS = 200;

const allocatedCpu = async () =>
  Number((await pg!`SELECT cpu_allocated FROM hosts WHERE id = ${HOST}`)[0].cpu_allocated);
const resetAlloc = () =>
  pg!`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ${HOST}`;
const hold = (tx: any) => tx.execute(sql`select pg_sleep(${HOLD_MS / 1000})`);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  const md = { cpu_used_pct: 5, load1: 1, diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 } };
  await pg`UPDATE hosts
              SET state = 'ready', pool = ${POOL},
                  cpu_total = 64, cpu_allocated = 0, ram_total_mb = 65536, ram_allocated_mb = 0,
                  disk_total_gb = 2000, disk_allocated_gb = 0, gpu_total = 0, gpu_allocated = 0,
                  proxy_reachable = true, secret_policy_v = ${POLICY_V},
                  family = '', last_heartbeat = now(), metadata = ${pg.json(md)}::jsonb
            WHERE id = ${HOST}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

describe('where the create reserves host capacity', () => {
  dbTest('inside the transaction, same-host creates wait for each other on the host row', async () => {
    await resetAlloc();
    const t0 = performance.now();
    const placed = await Promise.all(Array.from({ length: N }, () =>
      db.transaction(async (tx: any) => { const p = await schedule(REQ, tx); await hold(tx); return p; })));
    const ms = performance.now() - t0;
    expect(placed.every((p) => p?.hostId === HOST)).toBe(true);
    // Each holds the row until its COMMIT: the six run one after another.
    expect(ms).toBeGreaterThanOrEqual((N - 1) * HOLD_MS);
    expect(await allocatedCpu()).toBe(N * BOX.cpu);
  }, 20_000);

  dbTest('reserved before the transaction, they do not, and every reservation still counts', async () => {
    await resetAlloc();
    const t0 = performance.now();
    const placed = await Promise.all(Array.from({ length: N }, async () => {
      const r = await reserveHost(REQ);
      return db.transaction(async (tx: any) => { const p = r ? await placeReserved(r, tx) : null; await hold(tx); return p; });
    }));
    const ms = performance.now() - t0;
    expect(placed.every((p) => p?.hostId === HOST && Number.isInteger(p.vsockCid))).toBe(true);
    // The six holds overlap; serialized they would take >= 1,000 ms.
    expect(ms).toBeLessThan((N / 2) * HOLD_MS);
    expect(await allocatedCpu()).toBe(N * BOX.cpu);
  }, 20_000);

  dbTest('a reservation the create does not commit is returned exactly', async () => {
    await resetAlloc();
    const r = await reserveHost(REQ);
    expect(r?.id).toBe(HOST);
    expect(await allocatedCpu()).toBe(BOX.cpu);
    await releaseCapacity(r!.id, BOX.cpu, BOX.ramMb, BOX.diskGb, 0);
    expect(await allocatedCpu()).toBe(0);
  });
});
