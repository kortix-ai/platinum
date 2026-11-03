// DEDICATED-POOL SPILL (placement.dedicated_spill_cpu_pct) against real Postgres
// and the real schedule():
//   1. spill off (0, the default): a fast-pool create lands on the fast host
//      however busy it is: today's behaviour;
//   2. spill on: a fast-pool create with fallback 'any' skips a fast host whose
//      fresh heartbeat says it is at or above the line, and lands on general;
//   3. a strict create (fallback 'none') still lands on the busy fast host;
//   4. a reading older than 30 s never excludes a host;
//   5. general full: the create comes back to the busy fast host instead of
//      failing, so no create that places today is refused.
//
// Fleet isolation as in scheduler.pools.int.test.ts: a fresh secret_policy_v
// sentinel per case, pool names carrying the pid.

import { expect, beforeAll, afterAll, afterEach, describe, test } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, cleanupOrg } from './test/factories';
import { schedule, spillTiers } from './scheduler';
import { K, resetConfig, setConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
let ORG = '';

const FAST = `fast-spill-${process.pid}`;
let policyV = 3_000_000 + (process.pid % 100_000) * 10;
const freshFleet = () => ++policyV;
const BOX = { cpu: 2, ramMb: 4096, diskGb: 10 };
const WHO = 'scheduler.dedicatedSpill.int';

/** A ready host in `pool`; `cpu` is its heartbeat cpu_used_pct, `ageS` the heartbeat's age. */
async function host(opts: { pool?: string; full?: boolean; cpu?: number; ageS?: number } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: 'fr-par' });
  hostIds.push(id);
  const at = new Date(Date.now() - (opts.ageS ?? 1) * 1000).toISOString();
  const md: any = {
    load1: 1,
    diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 },
    cpu_used_pct: opts.cpu ?? 5, cpu_used_at: at,
  };
  await pg!`UPDATE hosts
               SET state = 'ready', pool = ${opts.pool ?? 'general'},
                   cpu_total = 64, cpu_allocated = 0,
                   ram_total_mb = ${opts.full ? 1024 : 65536}, ram_allocated_mb = 0,
                   disk_total_gb = 2000, disk_allocated_gb = 0,
                   gpu_total = 0, gpu_allocated = 0,
                   proxy_reachable = true, secret_policy_v = ${policyV},
                   family = '', last_heartbeat = now(),
                   metadata = ${pg!.json(md)}::jsonb
             WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  ORG = await makeOrg(pg);
});
afterEach(async () => {
  if (DB_READY) await resetConfig(K.DEDICATED_SPILL_CPU_PCT, WHO).catch(() => {});
});
afterAll(async () => {
  if (!pg) return;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

describe('spillTiers', () => {
  test('a dedicated pool that may fall back: below the line first, then general, then the pool again', () => {
    expect(spillTiers(['fast', 'general'], 85)).toEqual([
      { pool: 'fast', maxCpuUsedPct: 85 },
      { pool: 'general', maxCpuUsedPct: null },
      { pool: 'fast', maxCpuUsedPct: null },
    ]);
  });
  test('unchanged when off, strict, or general-only', () => {
    const plain = [{ pool: 'fast', maxCpuUsedPct: null }, { pool: 'general', maxCpuUsedPct: null }];
    expect(spillTiers(['fast', 'general'], 0)).toEqual(plain);
    expect(spillTiers(['fast'], 85)).toEqual([{ pool: 'fast', maxCpuUsedPct: null }]);
    expect(spillTiers(['general'], 85)).toEqual([{ pool: 'general', maxCpuUsedPct: null }]);
  });
});

describe('schedule() with placement.dedicated_spill_cpu_pct', () => {
  dbTest('off (default): a busy fast host still takes its pool\'s create', async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    await host();
    const fast = await host({ pool: FAST, cpu: 70 });
    const p = await schedule({ ...REQ, pool: FAST });
    expect(p?.hostId).toBe(fast);
  });

  dbTest("on: a fallback-'any' create skips the busy fast host and lands on general", async () => {
    await setConfig(K.DEDICATED_SPILL_CPU_PCT, 50, WHO);
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    const general = await host();
    await host({ pool: FAST, cpu: 72.5 });
    const p = await schedule({ ...REQ, pool: FAST, poolFallback: 'any' });
    expect(p?.hostId).toBe(general);
    expect(p?.pool).toBe('general');
  });

  dbTest('on: a fast host below the line keeps the create', async () => {
    await setConfig(K.DEDICATED_SPILL_CPU_PCT, 50, WHO);
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    await host();
    const fast = await host({ pool: FAST, cpu: 30 });
    const p = await schedule({ ...REQ, pool: FAST });
    expect(p?.hostId).toBe(fast);
  });

  dbTest("on: a strict (fallback 'none') create still lands on the busy fast host", async () => {
    await setConfig(K.DEDICATED_SPILL_CPU_PCT, 50, WHO);
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    await host();
    const fast = await host({ pool: FAST, cpu: 70 });
    const p = await schedule({ ...REQ, pool: FAST, poolFallback: 'none' });
    expect(p?.hostId).toBe(fast);
  });

  dbTest('on: a reading older than 30 s never excludes the fast host', async () => {
    await setConfig(K.DEDICATED_SPILL_CPU_PCT, 50, WHO);
    // Missing or malformed readings are hostHealthGate's to decide (it refuses a
    // missing one); a stale reading reaches this gate and must pass it.
    for (const opts of [{ cpu: 70, ageS: 120 }, { cpu: 70, ageS: 31 }]) {
      const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
      await host();
      const fast = await host({ pool: FAST, ...opts });
      const p = await schedule({ ...REQ, pool: FAST });
      expect({ opts, host: p?.hostId }).toEqual({ opts, host: fast });
    }
  });

  dbTest('on: general full, the create comes back to the busy fast host instead of failing', async () => {
    await setConfig(K.DEDICATED_SPILL_CPU_PCT, 50, WHO);
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    await host({ full: true });
    const fast = await host({ pool: FAST, cpu: 70 });
    const p = await schedule({ ...REQ, pool: FAST });
    expect(p?.hostId).toBe(fast);
    expect(p?.pool).toBe(FAST);
  });
});
