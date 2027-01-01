// PER-ORG RAM OVERCOMMIT against real Postgres and the real exported placement
// functions (scheduler.ts ramOvercommitOf; org setting ramOvercommit).
//
// Every host here has 8,192 MB raw at the global ratio 0.8: 6,553.6 MB sellable,
// room for ONE 5,000 MB box. With factor 2 the line is 13,107.2 MB: room for
// two, never three. What must hold:
//  - factor 1 (absent) places exactly as today: one box;
//  - factor 2 places two, through schedule() (in and out of a transaction),
//    reserveHost() and the burst-spread pick, and a burst at once never books
//    past the scaled line (the candidate WHERE and the atomic re-check agree);
//  - the booking is the full ram_mb (ram_allocated_mb 10,000 for two boxes), so
//    every other org sees no room on the overfilled host (the capacity recompute
//    is held in api/sandboxes.orgRamOvercommit.int.test.ts, with live rows);
//  - the measured memory gates refuse the host whatever the factor.
//
// Fleet isolation as in scheduler.poolRamRatio.int.test.ts: a fresh
// secret_policy_v sentinel per case, so only that case's hosts are candidates.
import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { newBurstSpread, newCapacityReconcileDeferral, placementExclusions, reserveHost, schedule, settleBurstSpread } from './scheduler';
import { K, resetConfig, setConfig } from './config';
import { db } from './db/client';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
const RAM = 8192;
const GLOBAL = 0.8;
const BOX = 5000;
let policyV = 4_000_000 + (process.pid % 100_000) * 10;
const freshFleet = () => ++policyV;

async function host(md: Record<string, unknown> = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: 'fr-par' });
  hostIds.push(id);
  const metadata = {
    cpu_used_pct: 5, load1: 1, mem_used_pct: 40,
    diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 }, ...md,
  };
  await pg!`UPDATE hosts
               SET state = 'ready', pool = 'general',
                   cpu_total = 64, cpu_allocated = 0,
                   ram_total_mb = ${RAM}, ram_allocated_mb = 0,
                   disk_total_gb = 2000, disk_allocated_gb = 0,
                   gpu_total = 0, gpu_allocated = 0,
                   proxy_reachable = true, secret_policy_v = ${policyV},
                   family = '', last_heartbeat = now(),
                   metadata = ${pg!.json(metadata as any)}::jsonb
             WHERE id = ${id}`;
  return id;
}

const ramOf = async (id: string) => Number((await pg!`SELECT ram_allocated_mb FROM hosts WHERE id = ${id}`)[0].ram_allocated_mb);
const req = (ramOvercommit?: number) => ({
  cpu: 1, ramMb: BOX, diskGb: 10, minSecretPolicyV: policyV, deferCapacityReconcile: newCapacityReconcileDeferral(),
  ...(ramOvercommit === undefined ? {} : { ramOvercommit }),
});
// Each placement in its own transaction, as the create's schedule() runs. A
// refusal outside one runs the inline capacity recompute, which books every
// host from its live sandbox rows; these hosts have none, so it would zero
// them and the retry would place again. (api/sandboxes.orgRamOvercommit.int
// .test.ts places through the route, with live rows and the early reservation.)
const place = (r: any) => db.transaction(async (tx: any) => (await schedule(r, tx))?.hostId ?? null);
const reserve = (r: any) => db.transaction(async (tx: any) => (await reserveHost(r, tx))?.id ?? null);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(12);
  // Pin the global so the arithmetic is exact whatever the DB carried.
  await setConfig(K.RAM_ALLOC_RATIO, GLOBAL, 'scheduler.orgRamOvercommit.int');
});
afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.RAM_ALLOC_RATIO, 'scheduler.orgRamOvercommit.int').catch(() => {});
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  await pg.end();
});

describe('a host with sellable room for one box', () => {
  dbTest('without a factor: one placement, the second is refused (today)', async () => {
    freshFleet();
    const h = await host();
    expect(await place(req())).toBe(h);
    expect(await place(req())).toBeNull();
    expect(await ramOf(h)).toBe(BOX);
  });

  dbTest('factor 1 is the same as none', async () => {
    freshFleet();
    const h = await host();
    expect(await place(req(1))).toBe(h);
    expect(await place(req(1))).toBeNull();
    expect(await ramOf(h)).toBe(BOX);
  });

  dbTest('factor 2: two placements, booked at the full ram_mb, and a third is refused', async () => {
    freshFleet();
    const h = await host();
    expect(await place(req(2))).toBe(h);
    expect(await place(req(2))).toBe(h);
    expect(await place(req(2))).toBeNull();
    // Accounting is unchanged: two whole boxes, past the 6,553.6 MB line.
    expect(await ramOf(h)).toBe(2 * BOX);
  });

  dbTest('an org without the factor sees no room on the host one with it filled', async () => {
    freshFleet();
    const h = await host();
    expect(await place(req(2))).toBe(h);
    // 5,000 booked: 1,553.6 left under the line, so a factor-1 create of 5,000 does not fit...
    expect(await place(req())).toBeNull();
    // ...while the factor-2 org's still does.
    expect(await place(req(2))).toBe(h);
    expect(await place({ ...req(), ramMb: 512 })).toBeNull();   // 10,000 booked: nothing under the line
    expect(await ramOf(h)).toBe(2 * BOX);
  });

  dbTest('the early reservation (reserveHost) and one transaction placing all three alike', async () => {
    freshFleet();
    const h = await host();
    const inTx = await db.transaction(async (tx: any) => [await schedule(req(2), tx), await schedule(req(2), tx), await schedule(req(2), tx)]);
    expect(inTx.map((p) => p?.hostId ?? null)).toEqual([h, h, null]);
    freshFleet();
    const h2 = await host();
    expect(await reserve(req(2))).toBe(h2);
    expect(await reserve(req(2))).toBe(h2);
    expect(await reserve(req(2))).toBeNull();
    expect(await ramOf(h2)).toBe(2 * BOX);
  });

  dbTest('the burst-spread pick honours the factor (its read and its pinned reservation)', async () => {
    freshFleet();
    const h = await host();
    const spreads = [newBurstSpread(), newBurstSpread(), newBurstSpread()];
    const got = [];
    for (const s of spreads) got.push(await reserve({ ...req(2), burstSpread: s }));
    for (const s of spreads) settleBurstSpread(s, null);
    expect(got).toEqual([h, h, null]);
    expect(await ramOf(h)).toBe(2 * BOX);
    // ...and without the factor it places one, as today.
    freshFleet();
    const h2 = await host();
    const s1 = newBurstSpread(); const s2 = newBurstSpread();
    expect(await reserve({ ...req(), burstSpread: s1 })).toBe(h2);
    expect(await reserve({ ...req(), burstSpread: s2 })).toBeNull();
    settleBurstSpread(s1, null); settleBurstSpread(s2, null);
  });

  dbTest('twelve at once never book past the scaled line: the candidate read and the re-check agree', async () => {
    freshFleet();
    const h = await host();
    const placed = await Promise.all(Array.from({ length: 12 }, () => reserve(req(2))));
    expect(placed.filter((p) => p === h).length).toBe(2);
    expect(await ramOf(h)).toBe(2 * BOX);
    freshFleet();
    const h2 = await host();
    const spreads = Array.from({ length: 12 }, () => newBurstSpread());
    const placed2 = await Promise.all(spreads.map((s) => reserve({ ...req(2), burstSpread: s })));
    for (const s of spreads) settleBurstSpread(s, null);
    expect(placed2.filter((p) => p === h2).length).toBe(2);
    expect(await ramOf(h2)).toBe(2 * BOX);
  });

  dbTest('the measured memory gates refuse the host whatever the factor', async () => {
    for (const md of [{ mem_used_pct: 95 }, { vm_slice_mem_pct: 99 }]) {
      freshFleet();
      const h = await host(md);
      expect(await place(req(2))).toBeNull();
      expect(await reserve(req(2))).toBeNull();
      expect(await place(req())).toBeNull();
      expect(await ramOf(h)).toBe(0);
    }
  });

  dbTest('the refusal diagnosis names the scaled line for the factor\'s create', async () => {
    freshFleet();
    const h = await host();
    await pg!`UPDATE hosts SET ram_allocated_mb = ${2 * BOX} WHERE id = ${h}`;
    const of = async (ramOvercommit?: number) =>
      (await placementExclusions(null, db, { cpu: 1, ramMb: BOX, diskGb: 10, ramOvercommit })).find((e) => e.host_id === h);
    expect((await of())?.ram_limit_mb).toBeCloseTo(RAM * GLOBAL, 6);
    expect((await of(2))?.ram_limit_mb).toBeCloseTo(RAM * GLOBAL * 2, 6);
    expect((await of(2))?.reason).toBe('ram_allocation_limit');
  });
});
