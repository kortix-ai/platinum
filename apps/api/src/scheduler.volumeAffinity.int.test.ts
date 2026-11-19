// A create's volume locality yields at the preferred host's raw RAM.
//
// Prod 2026-10-31: every create of one org mounted the same drive volume, so
// every one preferred the host that last mounted it, and that key outranks the
// free-RAM lottery. It packed .122 to 473 of 490 GiB allocatable (ratio 1.3)
// while its peers sat at 30-57%. A stopped box there with a private mount can
// restart only on that host, and its restarts answered 118 503s in two minutes.
//
// Real Postgres, real schedule(). The fleet is isolated the way
// scheduler.cordon.int.test.ts does it: only this file's hosts carry its
// secret_policy_v. The preferred host is made the lottery's clear loser (busy
// CPU, high I/O pressure, less free RAM), so "it won" means the locality key
// put it first and "it lost" means the key let go.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { schedule } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
let policyV = 2_000_000;
const freshFleet = () => ++policyV;

const RAW_MB = 65_536;
const BOX = { cpu: 2, ramMb: 8_192, diskGb: 10 };

/** A ready host of RAW_MB raw RAM. `loser` makes it lose the free-RAM lottery to a plain peer by 500x or more. */
async function host(opts: { allocatedMb?: number; loser?: boolean } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  const md: any = {
    // Under the 85% CPU refuse line, so still eligible; the lottery weighs it ~1/500 of a plain peer or less.
    cpu_used_pct: opts.loser ? 80 : 0,
    io_pressure_pct: opts.loser ? 99 : 0,
    mem_used_pct: 20,
    load1: 1,
    diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 },
  };
  await pg!`UPDATE hosts
               SET state = 'ready', cpu_total = 64, cpu_allocated = 0,
                   ram_total_mb = ${RAW_MB}, ram_allocated_mb = ${opts.allocatedMb ?? 0},
                   disk_total_gb = 2000, disk_allocated_gb = 0, gpu_total = 0, gpu_allocated = 0,
                   proxy_reachable = true, secret_policy_v = ${policyV}, family = '',
                   last_heartbeat = now(), metadata = ${pg!.json(md)}::jsonb
             WHERE id = ${id}`;
  return id;
}

const setAllocated = (id: string, mb: number) =>
  pg!`UPDATE hosts SET ram_allocated_mb = ${mb}, cpu_allocated = 0, disk_allocated_gb = 0 WHERE id = ${id}`;

/** Where `n` identical creates land, each from the same starting allocation. */
async function placements(req: Record<string, unknown>, reset: Array<[string, number]>, n = 6): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    for (const [id, mb] of reset) await setAllocated(id, mb);
    const p = await schedule(req as any);
    out.push(p?.hostId ?? 'none');
  }
  return out;
}

/**
 * A placement the LOTTERY decides (no preference applies): the peer should win
 * nearly every draw, but a draw is random() and the in-flight-depth key ranks
 * above it, so one stray draw can land on the loser (CI, 2026-11-01: 1 of 6 on
 * the dev host roll for db823491f). The bug these tests catch, a preference that
 * still applies, wins all 6 draws deterministically, so "the peer wins at least
 * 4 of 6" still fails it every time and no longer fails on one stray draw.
 */
function lotteryPicks(out: string[], winner: string): void {
  expect(out.filter((h) => h === winner).length).toBeGreaterThanOrEqual(out.length - 2);
}

// Prod's overcommit (overcommit.ram_alloc_ratio 1.3 since 2026-10-11). At the
// default 0.8 a host past raw RAM is not eligible at all, and every case below
// would pass for that reason instead of the one it names.
const RATIO = 1.3;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  const { setConfig, K } = await import('./config');
  await setConfig(K.RAM_ALLOC_RATIO, RATIO, 'scheduler.volumeAffinity.int.test');
});
afterAll(async () => {
  if (!pg) return;
  const { resetConfig, K } = await import('./config');
  await resetConfig(K.RAM_ALLOC_RATIO, 'scheduler.volumeAffinity.int.test');
  await resetConfig(K.VOLUME_AFFINITY_RAM_LINE_PCT, 'scheduler.volumeAffinity.int.test');
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg.end();
});

describe('volume locality and the raw RAM line', () => {
  dbTest('under raw RAM the preferred host wins every draw, though the lottery would never pick it', async () => {
    freshFleet();
    const home = await host({ allocatedMb: 40_000, loser: true });
    const peer = await host();
    const req = { ...BOX, minSecretPolicyV: policyV, preferHostIds: [home], preferYieldsAtRamLine: true };
    // 40,000 + 8,192 <= 65,536.
    expect(await placements(req, [[home, 40_000], [peer, 0]])).toEqual(Array(6).fill(home));
  });

  dbTest('past raw RAM it yields: the lottery places the create on the freer peer', async () => {
    freshFleet();
    // 60,000 + 8,192 > 65,536 raw, but well inside the 1.3 ratio (85,196): still
    // eligible, which the last case below proves at this same allocation.
    const home = await host({ allocatedMb: 60_000, loser: true });
    const peer = await host();
    const req = { ...BOX, minSecretPolicyV: policyV, preferHostIds: [home], preferYieldsAtRamLine: true };
    lotteryPicks(await placements(req, [[home, 60_000], [peer, 0]]), peer);
  });

  dbTest('a preference that is a home, not locality (preferYieldsAtRamLine unset), still holds past raw RAM', async () => {
    freshFleet();
    const home = await host({ allocatedMb: 60_000, loser: true });
    const peer = await host();
    const req = { ...BOX, minSecretPolicyV: policyV, preferHostIds: [home] };
    expect(await placements(req, [[home, 60_000], [peer, 0]])).toEqual(Array(6).fill(home));
  });

  dbTest('placement.volume_affinity_ram_line_pct moves the line live: 150 restores locality up to the ratio, 0 turns it off', async () => {
    const { setConfig, K } = await import('./config');
    freshFleet();
    const home = await host({ allocatedMb: 60_000, loser: true });
    const peer = await host();
    const req = { ...BOX, minSecretPolicyV: policyV, preferHostIds: [home], preferYieldsAtRamLine: true };
    try {
      await setConfig(K.VOLUME_AFFINITY_RAM_LINE_PCT, 150, 'scheduler.volumeAffinity.int.test');
      expect(await placements(req, [[home, 60_000], [peer, 0]])).toEqual(Array(6).fill(home));
      await setConfig(K.VOLUME_AFFINITY_RAM_LINE_PCT, 0, 'scheduler.volumeAffinity.int.test');
      // 40,000 + 8,192 is under raw RAM, yet with the line at 0 locality never applies.
      lotteryPicks(await placements(req, [[home, 40_000], [peer, 0]]), peer);
    } finally {
      await setConfig(K.VOLUME_AFFINITY_RAM_LINE_PCT, 100, 'scheduler.volumeAffinity.int.test');
    }
  });

  dbTest('the yield never strands a create: with only the preferred host eligible, it still lands there', async () => {
    freshFleet();
    const home = await host({ allocatedMb: 60_000, loser: true });
    const req = { ...BOX, minSecretPolicyV: policyV, preferHostIds: [home], preferYieldsAtRamLine: true };
    expect(await placements(req, [[home, 60_000]], 3)).toEqual(Array(3).fill(home));
  });
});
