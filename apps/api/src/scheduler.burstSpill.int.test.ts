// placement.pool_burst_spill_boots: a burst on a dedicated pool spills to
// general instead of stacking every boot on the pool's one host.
//
// Prod 2026-11-03: VULCAN's CI bursts of 13-25 creates landed on the one-host
// fast pool (16 cores); guest ready rose to ~1.4 s and its create exec was
// 1.84 s p50 there against 0.47-0.51 s on general hosts. These cases use the
// real placement statement against a fast-pool host and a general host that no
// other test's request can reach (a unique pool and secret-policy version).

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { K, setConfig } from './config';
import { reserveHost, cpuAllocRatio, __resetRecentBootsForTest } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
let FAST = '', GEN = '';
const POOL = `burst-${process.pid}`;
const POLICY_V = 4_000_000 + (process.pid % 100_000) * 10;
const BOX = { cpu: 1, ramMb: 512, diskGb: 1 };
const KEYS = [K.POOL_BURST_SPILL_BOOTS, K.POOL_BURST_SPILL_MAX_ALLOC_PCT];
let before: Array<{ key: string; value: unknown }> = [];

const burst = async (n: number, poolFallback: 'any' | 'none' = 'any') => {
  const placed: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = await reserveHost({ ...BOX, minSecretPolicyV: POLICY_V, pool: POOL, poolFallback });
    placed.push(r?.id === FAST ? 'fast' : r?.id === GEN ? 'general' : String(r?.id ?? 'none'));
  }
  return placed;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  before = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(KEYS as unknown as string[])}` as any;
  const md = { cpu_used_pct: 5, load1: 1, diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 } };
  FAST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  GEN = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  for (const [id, pool] of [[FAST, POOL], [GEN, 'general']] as const) {
    await pg`UPDATE hosts SET state = 'ready', pool = ${pool},
                    cpu_total = 64, ram_total_mb = 65536, disk_total_gb = 2000, gpu_total = 0, gpu_allocated = 0,
                    proxy_reachable = true, secret_policy_v = ${POLICY_V},
                    family = '', last_heartbeat = now(), metadata = ${pg.json(md)}::jsonb
              WHERE id = ${id}`;
  }
});

beforeEach(async () => {
  if (!pg) return;
  __resetRecentBootsForTest();
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id IN ${pg([FAST, GEN])}`;
  await setConfig(K.POOL_BURST_SPILL_BOOTS, 4, 'burstSpill.int');
  await setConfig(K.POOL_BURST_SPILL_MAX_ALLOC_PCT, 70, 'burstSpill.int');
});

afterAll(async () => {
  if (!pg) return;
  for (const k of KEYS) {
    const b = before.find((r) => r.key === k);
    if (b) await pg`UPDATE app_config SET value = ${pg.json(b.value as any)} WHERE key = ${k}`;
    else await pg`DELETE FROM app_config WHERE key = ${k}`;
  }
  await pg`DELETE FROM hosts WHERE id IN ${pg([FAST, GEN])}`.catch(() => {});
  await pg.end();
});

describe('a burst on a dedicated pool', () => {
  dbTest('the boots past the busy line go to a general host with room', async () => {
    expect(await burst(6)).toEqual(['fast', 'fast', 'fast', 'fast', 'general', 'general']);
  });

  dbTest('a general host over the headroom line is not used: the burst stays on the pool', async () => {
    const full = Math.ceil(64 * cpuAllocRatio() * 0.75);
    await pg!`UPDATE hosts SET cpu_allocated = ${full} WHERE id = ${GEN}`;
    expect(await burst(6)).toEqual(['fast', 'fast', 'fast', 'fast', 'fast', 'fast']);
  });

  dbTest('off (0): every boot goes to the pool, as before', async () => {
    await setConfig(K.POOL_BURST_SPILL_BOOTS, 0, 'burstSpill.int');
    expect(await burst(6)).toEqual(['fast', 'fast', 'fast', 'fast', 'fast', 'fast']);
  });

  dbTest("a request that refuses general (pool_fallback 'none') never spills", async () => {
    expect(await burst(6, 'none')).toEqual(['fast', 'fast', 'fast', 'fast', 'fast', 'fast']);
  });

  dbTest('the busy line counts only the last boot window: after it the pool is used again', async () => {
    expect(await burst(5)).toEqual(['fast', 'fast', 'fast', 'fast', 'general']);
    await Bun.sleep(1600);
    expect(await burst(1)).toEqual(['fast']);
  });
});
