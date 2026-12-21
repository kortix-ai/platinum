// THE SPAWN PATH MUST NEVER ASK THE REQUEST POOL FOR A SECOND CONNECTION WHILE
// HOLDING ONE.
//
// POST /v1/sandboxes runs its whole admission inside one transaction and takes
// `pg_advisory_xact_lock(hashtext('sbx-spawn:<org>:<region>'))` at the top of it.
// On the no-capacity path schedule() then called reconcileHostCapacity(), which
// deliberately ran on the GLOBAL pool ("committed reads"). That is a second
// checkout from the same pool while the first is reserved for an open
// transaction — the exact deadlock class policyApplyGate.ts was written for, and
// which it gates for applyNetworkPolicy and pushEffectivePolicy while leaving
// the spawn path open.
//
// The topology is total, not partial. Every concurrent same-org spawn contends
// for ONE advisory lock, so with a pool of N the steady state is 1 holder + N-1
// waiters: the holder cannot finish without a connection, and no waiter can
// release one because it is blocked inside a statement. Measured before the fix
// on a pool of 8: twelve concurrent same-org creates, zero completions, the
// whole pool consumed. postgres.js cannot break it either — max_lifetime is
// skipped on a reserved connection and no statement is running on the holder.
//
// Both cases below use the REAL db pool, the REAL advisory lock and the REAL
// schedule(), against a fleet of zero placeable hosts so the no-capacity branch
// is the one taken.

import { expect, beforeAll, afterAll, test } from 'bun:test';
import type postgres from 'postgres';
import { intPg, DB_READY } from './test/integration';
import { db } from './db/client';
import {
  withSpawnSlot, spawnAdmissionCap, spawnAdmissionCounters, SpawnBusyError,
  __resetSpawnAdmissionForTest,
} from './spawnAdmission';
import { schedule, newCapacityReconcileDeferral, reconcileHostCapacity } from './scheduler';

// dbTest() does not forward a per-case timeout, and this file's whole subject is
// a hang: without one, the failure is bun's opaque 5 s kill instead of the
// assertion that names the wedge. Same skip-when-no-database behaviour.
const dbTest = (name: string, fn: () => void | Promise<void>, ms: number) =>
  test.skipIf(!DB_READY)(name, fn, ms);

// The size of the request pool as db/client.ts builds it. Read the same env the
// client reads rather than importing a clamped internal, so this file runs
// unchanged against a tree that does not export it.
const poolMax = parseInt(process.env.PT_DB_POOL_MAX ?? '8');

let pg: ReturnType<typeof postgres> | null = null;

// Nothing this test places can succeed: a secret_policy_v no real host carries
// means tryAllocateOnAnyHost matches nothing, whatever rows the database holds.
const UNPLACEABLE_POLICY_V = 9_000_001;
const REQ = { cpu: 1, ramMb: 512, diskGb: 5, gpus: 0, gpuType: null, minSecretPolicyV: UNPLACEABLE_POLICY_V };

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => { await pg?.end(); });

/**
 * One spawn transaction, shaped exactly like POST /v1/sandboxes:
 * per-org advisory lock, then schedule() on the no-capacity path.
 */
async function spawnTx(orgId: string, region: string): Promise<'placed' | 'no_capacity'> {
  const deferral = newCapacityReconcileDeferral();
  const out = await db.transaction(async (tx: any) => {
    await tx.execute(
      (await import('drizzle-orm')).sql`select pg_advisory_xact_lock(hashtext(${`sbx-spawn:${orgId}:${region}`}))`,
    );
    const placement = await schedule({ ...REQ, region: null, deferCapacityReconcile: deferral }, tx);
    return placement ? 'placed' as const : 'no_capacity' as const;
  });
  // The handler's post-commit half: the deferred recompute runs OUT HERE, with
  // the advisory lock released and no pooled connection held.
  if (out === 'no_capacity' && deferral.wanted) await reconcileHostCapacity(null).catch(() => {});
  return out;
}

dbTest(
  'concurrent same-org spawns on the no-capacity path do not wedge the request pool',
  async () => {
    // One-and-a-half pools of contenders: enough that every connection is held
    // by a transaction on the same lock, which is the wedge condition.
    const CONCURRENCY = Math.max(12, poolMax + 4);
    const org = `org_wsd_deadlock_${Date.now()}`;

    const t0 = Date.now();
    const settled = await Promise.race([
      Promise.allSettled(Array.from({ length: CONCURRENCY }, () => spawnTx(org, 'any'))),
      // Generous: one spawn on the no-capacity path is two scheduler queries and
      // a recompute — single-digit ms. Anything near this bound is a wedge, not
      // slowness. Kept well under bun's own test timeout so the failure is this
      // assertion and not an opaque runner kill.
      new Promise<'TIMEOUT'>((r) => setTimeout(() => r('TIMEOUT'), 20_000)),
    ]);
    const elapsed = Date.now() - t0;

    expect(
      settled,
      `${CONCURRENCY} concurrent same-org spawns never completed in ${elapsed} ms — ` +
      `the pool (max=${poolMax}) is wedged: one transaction holds the advisory lock and waits ` +
      'for a connection that the other holders of the same lock will never release.',
    ).not.toBe('TIMEOUT');

    const results = settled as PromiseSettledResult<'placed' | 'no_capacity'>[];
    // Every one of them must reach a real answer. "no_capacity" is the correct
    // answer here; what must not happen is hanging, and what must not happen
    // silently is a rejection nobody can read.
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(
      rejected.map((r) => String((r as PromiseRejectedResult).reason?.message ?? r)).slice(0, 3),
    ).toEqual([]);
    expect(results.every((r) => r.status === 'fulfilled' && r.value === 'no_capacity')).toBe(true);
    console.log(`[f2] ${CONCURRENCY} concurrent same-org spawns settled in ${elapsed} ms (pool max=${poolMax})`);
  },
  30_000,
);

dbTest(
  'spawn transactions can never own the whole request pool',
  async () => {
    // THE OTHER HALF, and it survives the deadlock fix on its own. Every
    // concurrent same-org spawn contends for one advisory lock INSIDE its
    // transaction, so each one sits on a reserved connection while blocked in a
    // statement. Nothing is deadlocked — they are all making progress, one at a
    // time — and the pool is still gone: with a pool of 8, nine of them leave
    // nothing for the dashboard, for a host heartbeat, or for the deferred
    // recompute a spawning request itself issues. spawnAdmission.ts caps the
    // number that may be in a transaction at once, strictly below the pool.
    __resetSpawnAdmissionForTest();
    const org = `org_wsd_starve_${Date.now()}`;
    const { sql: sqlExpr } = await import('drizzle-orm');

    // Two pools' worth of contenders, all on the same lock.
    const contenders = Array.from({ length: poolMax * 2 }, () =>
      withSpawnSlot(() => spawnTx(org, 'any')).catch((e) => e),
    );

    // Probe repeatedly across the whole storm rather than once: a single sample
    // could land in a gap between transactions and report health that was not
    // there. Every sample must be served.
    const started = Date.now();
    let worstMs = 0;
    while (Date.now() - started < 1_500) {
      const t = Date.now();
      const served = await Promise.race([
        db.execute(sqlExpr`select 1 as ok`).then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 5_000)),
      ]);
      const took = Date.now() - t;
      if (took > worstMs) worstMs = took;
      expect(
        served,
        `an unrelated query was starved for 5 s while ${poolMax * 2} spawn transactions ran ` +
        `(pool max=${poolMax}, spawn cap=${spawnAdmissionCap()})`,
      ).toBe(true);
    }

    const settled = await Promise.all(contenders);
    const counters = spawnAdmissionCounters();
    console.log(`[f2] spawn cap=${counters.cap} pool=${poolMax} peak=${counters.peak} ` +
      `shed=${counters.shed} worst unrelated query=${worstMs} ms`);

    // The cap must actually be a cap: never at or above the pool, and never
    // exceeded.
    expect(spawnAdmissionCap()).toBeLessThan(poolMax);
    expect(counters.peak).toBeLessThanOrEqual(spawnAdmissionCap());
    // Whatever was not admitted was REFUSED, in a way a caller can read — never
    // parked for ever.
    for (const r of settled) {
      if (r instanceof Error) expect(r).toBeInstanceOf(SpawnBusyError);
      else expect(r).toBe('no_capacity');
    }
  },
  30_000,
);
