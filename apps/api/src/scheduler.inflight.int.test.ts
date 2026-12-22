// Placement must see the DISK QUEUE it is aiming work at, not just CPU and RAM.
//
// THE PATHOLOGY. Every term the lottery weighed is released the instant a
// sandbox STOPS — reconcileHostCapacity excludes 'stopped' from cpu/ram
// allocated, correctly, because the CH process is gone. A stopped sandbox's
// rootfs.ext4 is NOT gone: it stays on the XFS as a reflink child, and clones
// landing on that host still queue behind the same disk. So a host that
// accumulated stopped boxes got monotonically MORE attractive while getting no
// cheaper to clone onto. Prod, measured 2026-08-14: ams-3 holds 507 on-disk
// rootfs (502 stopped, 5 running) against ams-2's 187 and ams-1's 97, and it is
// the FREEST host in the lottery — free-RAM% 86.7 vs 56.3 / 63.6. Those are the
// fixtures below.
//
// WHAT IT COST. In the 03:00-03:10 burst of 2026-08-13, ams-3 took 38 of the 89
// creates host_commands recorded and its mean create ran 188.1 s against
// 94.7 / 116.4 s elsewhere. The funnel TIGHTENED as it ran: from 03:02:00 on,
// ams-3 took 23 of the last 27 creates while its in-flight create depth peaked at
// 21 against 16 and 17 on the others. The RAM feedback loop worked exactly as
// designed and aimed every remaining create at the one host that could not
// absorb them, because RAM was not the resource running out.
//
// WHY IN-FLIGHT DEPTH AND NOT A REFLINK-CHILDREN COUNT. A create's own work is
// cheap and identical everywhere. Queue-free (same-host create depth ≤ 2, 72 h)
// p50 was 3.28 / 3.86 / 3.43 s on ams-1/2/3; for the ONE template that dominated
// the burst it was 3.22 / 3.33 / 3.35 s on hosts holding 40 / 94 / 318 on-disk
// reflink children OF THAT TEMPLATE. An 8× spread in extent-tree children buys a
// 4% spread in clone cost, so a children term would be a number with no
// measurement under it — and it never drains, so it could only ever end in
// starvation. What costs is the QUEUE: same 72 h, by in-flight create depth at
// pick, p50 went 3.34 → 19.28 → 104.02 → 253.56 → 490.46 s (depths 0-1 / 2-3 /
// 4-7 / 8-15 / 16+, n = 466/53/49/55/28) — ~19-22 s per unit of depth past the
// knee (104.02/5.5, 253.56/11.5).
//
// Real Postgres, real schedule(). Fleet-isolated by a sentinel secret_policy_v
// that no real host carries, and every fixture is deleted after.

import { expect, beforeAll, afterAll, describe, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { inOrder } from './db/pipeline';
import {
  newBurstSpread, ramAllocRatio, reserveHost, reserveHostStatements, schedule, settleBurstSpread, uncommittedSpawns,
  SPAWN_NOTE_MAX_MS,
} from './scheduler';

// WHERE the key sits is a decision, and no behavioural test below can see it:
// on 08-13 every host held the burst's template, so the locality keys never
// discriminated and a depth key placed above them would pass every case here
// while quietly trading warm-snapshot forks (sub-second) and materialized rootfs
// for a queue one command shorter. That trade needs its own measurement —
// template.materialize runs p50 0.1 s but p99 1489 s — and is not made. Pinned
// by position, since position is the whole content of the decision.
test('the depth key ranks BELOW locality and ABOVE the resource lottery', () => {
  const SRC = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');
  const order = SRC.slice(SRC.indexOf('      ORDER BY'), SRC.indexOf('      LIMIT 1'));
  const snapshot = order.indexOf('${snapshotRank(preferSnapshotName)} DESC,');
  // The rootfs presence is read once per host in placementMetadata; the ORDER BY ranks by its boolean.
  const rootfs = order.indexOf('${templateLocalityRank(!!preferTemplateDir');
  expect(SRC.slice(SRC.indexOf('function templateLocalityRank('), SRC.indexOf('function allocationStatement('))).toContain('u.tpl_local');
  const lateral = SRC.slice(SRC.indexOf('function placementMetadata('), SRC.indexOf('function allocationStatement('));
  expect(lateral).toContain("p->>'name' = ${preferTemplateDir}");
  const depth = order.indexOf('${hostInFlightDepth()} ASC,');
  const lottery = order.indexOf('ram_total_mb * ${ramAllocRatioSql()}');
  for (const [i, what] of [[snapshot, 'snapshot locality'], [rootfs, 'rootfs locality'],
    [depth, 'in-flight depth key'], [lottery, 'RAM/CPU lottery']] as [number, string][]) {
    expect(i, `ORDER BY must still contain the ${what}`).toBeGreaterThan(-1);
  }
  expect(depth).toBeGreaterThan(snapshot);
  expect(depth).toBeGreaterThan(rootfs);
  expect(depth).toBeLessThan(lottery);
});

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

// Only hosts built here carry a secret_policy_v this high, so passing
// `minSecretPolicyV: policyV` selects exactly this test's fleet even though the
// dev DB holds real host rows. It STEPS per case: the gate is `>=`, so bumping it
// leaves the previous case's fleet behind without deleting anything.
let policyV = 2_000_000;
const freshFleet = () => ++policyV;

// Prod host shape, 2026-08-14: cpu_total 240 and ram_total_mb 386303 on all three.
const RAM_TOTAL = 386303;
const REQ = { cpu: 2, ramMb: 4096, diskGb: 20, gpus: 0, gpuType: null };

/** A ready host with prod's committed RAM and reported CPU. */
async function host(o: { ramAllocMb: number; cpuUsedPct: number }): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts
               SET state = 'ready', family = '', proxy_reachable = true,
                   cpu_total = 240, cpu_allocated = 0,
                   ram_total_mb = ${RAM_TOTAL}, ram_allocated_mb = ${o.ramAllocMb},
                   disk_total_gb = 6000, disk_allocated_gb = 0,
                   gpu_total = 0, gpu_allocated = 0,
                   secret_policy_v = ${policyV},
                   last_heartbeat = now(),
                   metadata = ${pg!.json({
                     cpu_used_pct: o.cpuUsedPct,
                     load1: 1,
                     // 7.45 TB total / 4 TB free — the prod disks. Under the 90%
                     // live refuse and roomy enough for the thin-provision guard.
                     diskUsage: { fsTotalBytes: 7_450_000_000_000, fsAvailBytes: 4_000_000_000_000 },
                   })}::jsonb
             WHERE id = ${id}`;
  return id;
}

/** The three prod hosts as they stand today: ams-3 is the freest by RAM. */
const ams1 = () => host({ ramAllocMb: 112_640, cpuUsedPct: 4.2 });
const ams2 = () => host({ ramAllocMb: 135_168, cpuUsedPct: 4.1 });
const ams3 = () => host({ ramAllocMb: 40_960, cpuUsedPct: 6.5 });
const fleet = async () => [await ams1(), await ams2(), await ams3()] as const;

let cmdSeq = 0;
/** Put `n` non-terminal commands on a host — the queue a new clone would join. */
async function queue(hostId: string, n: number, op = 'sandbox.create', status = 'pending') {
  for (let i = 0; i < n; i++) {
    await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at)
              VALUES (${`hcmd_t_${process.pid}_${cmdSeq++}`}, ${hostId}, ${op},
                      ${pg!.json({})}::jsonb, ${status}, now())`;
  }
}

/** n placements, each undone so every draw sees the identical fixture. */
async function lottery(n: number): Promise<Record<string, number>> {
  const won: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    const p = await schedule({ ...REQ, minSecretPolicyV: policyV });
    if (!p) continue;
    won[p.hostId] = (won[p.hostId] ?? 0) + 1;
    await pg!`UPDATE hosts SET cpu_allocated = cpu_allocated - ${REQ.cpu},
                ram_allocated_mb = ram_allocated_mb - ${REQ.ramMb},
                disk_allocated_gb = disk_allocated_gb - ${REQ.diskGb} WHERE id = ${p.hostId}`;
  }
  return won;
}

/**
 * A real burst: n creates arrive faster than any of them finishes. Capacity
 * STAYS taken and each placement leaves a pending command behind, exactly as the
 * create transaction does — schedule() and enqueueHostCommand run in the same tx
 * (api/sandboxes.ts), so the Nth create sees the N-1 ahead of it.
 */
async function burst(n: number): Promise<Record<string, number>> {
  const won: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    const p = await schedule({ ...REQ, minSecretPolicyV: policyV });
    if (!p) continue;
    won[p.hostId] = (won[p.hostId] ?? 0) + 1;
    await queue(p.hostId, 1);
  }
  return won;
}

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  for (const id of hostIds) await pg`DELETE FROM host_commands WHERE host_id = ${id}`;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg.end();
});

// Each test here draws placements against a real Postgres (up to ~500 of them,
// each a query), not a unit's few milliseconds. On CI they took 1.6-3.5 s each,
// and the 500-draw one passed bun's default 5 s: the Dev deploy of 83cde7bbe
// failed on it (2026-11-19, "ADVERSARIAL: never starved ... timed out after
// 5000ms") and main went red. A minute each, as the other DB-heavy int files get.
const PLACEMENT_TEST_MS = 60_000;

describe('in-flight disk-queue depth in placement', () => {
  dbTest('THE 08-13 FUNNEL: the freest host is already the deepest and must stop winning', async () => {
    freshFleet();
    // 03:02:00 on 2026-08-13 as host_commands recorded it: ams-3 carrying 21
    // in-flight creates, ams-1 and ams-2 drained to 1 apiece. Of the 27 creates
    // the burst had left, ams-3 took 23. RAM still says ams-3 is the best host in
    // the fleet by a wide margin (86.7²×93.5 = 702,830 against 387,507 and
    // 303,974), and it has to lose anyway: depth is what the customer waits on —
    // 490 s p50 at depth 16+ against 3.34 s at depth 0-1.
    const [a1, a2, a3] = await fleet();
    await queue(a3, 21); await queue(a1, 1); await queue(a2, 1);
    const won = await lottery(200);
    expect(won[a3] ?? 0).toBe(0);
    // ...and the work it sheds must SPLIT, not pile onto whichever host is next
    // freest. Swapping which host gets buried is not a fix. a1 and a2 are level
    // at depth 1, so the RAM lottery decides between them and both must be busy.
    expect(won[a1] ?? 0).toBeGreaterThan(0.2 * 200);
    expect(won[a2] ?? 0).toBeGreaterThan(0.2 * 200);
  }, PLACEMENT_TEST_MS);

  dbTest('THE BURST: 101 creates spread evenly instead of piling on the freest host', async () => {
    freshFleet();
    // 101 creates, nothing completing — the 03:00-03:10 arrival pattern. Before
    // this key the only feedback was ram_allocated moving 4 GiB per create, which
    // merely walks the three hosts toward equal free-RAM%: from
    // 112,640 / 135,168 / 40,960 MB that hands ams-3 the largest share by
    // construction (it owns 193 GB of the 414 GB the burst commits). Measured
    // against real Postgres over 8 runs of this exact fixture, worst host's
    // share was 47.1 with no depth term and 43.6 with depth as a DIVISOR — a
    // divisor's steady state is depth ∝ weight, so it cuts the variance of the
    // split and leaves its mean where it was. As an ORDER BY key it is 34.0,
    // against an optimum of ceil(101/3) = 34.
    const [a1, a2, a3] = await fleet();
    const won = await burst(101);
    expect((won[a1] ?? 0) + (won[a2] ?? 0) + (won[a3] ?? 0)).toBe(101);
    // 36 is below every no-term run (min 46) and every divisor run (min 43), and
    // above the 34 a perfect split gives, so it discriminates without demanding
    // luck.
    expect(Math.max(won[a1] ?? 0, won[a2] ?? 0, won[a3] ?? 0)).toBeLessThan(36);
    expect(Math.min(won[a1] ?? 0, won[a2] ?? 0, won[a3] ?? 0)).toBeGreaterThan(30);
  }, PLACEMENT_TEST_MS);

  dbTest('ADVERSARIAL: never starved — a deep host wins the moment the fleet is level', async () => {
    freshFleet();
    // The pathology a placement term like this can introduce is a host that is
    // pushed out and does not come back without an operator. Pinned three ways.
    const [a1, a2, a3] = await fleet();

    // 1. Level at a depth deeper than anything prod has recorded (peak 21): the
    //    key is a no-op and ams-3, freest on RAM, wins outright as it always did.
    for (const h of [a1, a2, a3]) await queue(h, 30);
    const level = await lottery(200);
    expect(level[a3] ?? 0).toBeGreaterThan(level[a1] ?? 0);
    expect(level[a3] ?? 0).toBeGreaterThan(level[a2] ?? 0);

    // 2. Deep in absolute terms but SHALLOWEST in the fleet: it takes everything.
    //    Being loaded is never itself disqualifying — only being the worst
    //    available choice is, and when every host is loaded there is still a best
    //    one and the fleet must keep placing.
    freshFleet();
    const [b1, b2, b3] = await fleet();
    await queue(b3, 30); await queue(b1, 60); await queue(b2, 60);
    const relative = await lottery(50);
    expect(relative[b3] ?? 0).toBe(50);

    // 3. Recovery needs nothing but the queue draining, which happens on its own
    //    as commands terminalize. No operator, no cordon to clear, no cooldown.
    freshFleet();
    const [c1, c2, c3] = await fleet();
    await queue(c3, 30);
    expect((await lottery(50))[c3] ?? 0).toBe(0);
    await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE host_id = ${c3}`;
    // Back to its full RAM-weighted share the very next draw — not a reduced one,
    // not after a cooldown. It is the freest host, so it wins the majority.
    const after = await lottery(200);
    expect(after[c3] ?? 0).toBeGreaterThan(after[c1] ?? 0);
    expect(after[c3] ?? 0).toBeGreaterThan(after[c2] ?? 0);
  }, PLACEMENT_TEST_MS);

  dbTest('PENDING counts, not just in_progress — or the term is blind for the whole burst', async () => {
    freshFleet();
    // Dispatch latency (created_at → picked_at) was 0.37-0.39 s on every host in
    // every bucket of the 08-13 burst. A term counting only in_progress would
    // miss every command inside that window — which is the window a burst lives
    // in, since it is the CP's own enqueue that has to be visible to the CP's
    // next placement. All 21 below are 'pending'; nothing has been picked.
    const [a1, a2, a3] = await fleet();
    await queue(a3, 21, 'sandbox.create', 'pending');
    const won = await lottery(200);
    expect(won[a3] ?? 0).toBe(0);
    expect((won[a1] ?? 0) + (won[a2] ?? 0)).toBe(200);
  }, PLACEMENT_TEST_MS);

  dbTest('a host deep in BACKUPS is deprioritised too — five gates, one XFS', async () => {
    freshFleet();
    // cloneGate(4,3), backupPauseGate(1), archiveGate(2), heavyOpsGate(2,1) and
    // buildGate(2) each bound their own class and all issue cp --reflink against
    // the SAME filesystem; nothing bounds the total. Measured 2026-08-14: holding
    // same-host create depth ≤ 1 and varying the depth of everything ELSE, create
    // p50 went 3.21 s (0 others) → 4.76 (1-2) → 64.74 (3-5). The ops overlapping
    // slow (>60 s) creates were backup 990, warm_chunks 180, stop 137, archive 54,
    // materialize 44. A create-only count would have read ams-3 as idle while its
    // disk was pinned.
    const [a1, a2, a3] = await fleet();
    await queue(a3, 21, 'sandbox.backup', 'in_progress');
    const won = await lottery(200);
    expect(won[a3] ?? 0).toBe(0);
  }, PLACEMENT_TEST_MS);

  dbTest('STABLE: a terminalized queue is not a queue', async () => {
    freshFleet();
    // The counted set has to be the NON-TERMINAL one. A host that has served
    // 5,000 commands and finished them all is idle, and counting history instead
    // of depth would permanently bury the busiest host in the fleet — the exact
    // never-drains failure that ruled out a reflink-children count.
    const [a1, a2, a3] = await fleet();
    await queue(a3, 40, 'sandbox.create', 'done');
    await queue(a3, 40, 'sandbox.create', 'failed');
    const won = await lottery(200);
    expect(won[a3] ?? 0).toBeGreaterThan(won[a1] ?? 0);
    expect(won[a3] ?? 0).toBeGreaterThan(won[a2] ?? 0);
  }, PLACEMENT_TEST_MS);

  // THE SIMULTANEOUS BURST (org setting schedBurstSpread). With
  // placement.reserve_before_spawn_tx each create reserves its host by an
  // autocommitted UPDATE and its host_commands row appears only when its spawn
  // transaction commits, so a burst that arrives within one transaction's time
  // reads depth 0 everywhere (Dev 2026-12-04: 19 of 20 creates at once on one
  // host). Here nothing is ever queued and the creates are sent together, as
  // concurrent requests send them: every read leaves before any answer returns.
  // Only the burst-spread pick's own count of its uncommitted placements can
  // split them.
  dbTest('THE SIMULTANEOUS BURST: 30 creates sent at once, none committed, split 10/10/10', async () => {
    freshFleet();
    const [a1, a2, a3] = await fleet();
    const spreads = Array.from({ length: 30 }, () => newBurstSpread());
    try {
      const picks = await Promise.all(spreads.map((s) => reserveHost({ ...REQ, minSecretPolicyV: policyV, burstSpread: s })));
      const won: Record<string, number> = {};
      for (const p of picks) if (p) won[p.id] = (won[p.id] ?? 0) + 1;
      expect([won[a1] ?? 0, won[a2] ?? 0, won[a3] ?? 0]).toEqual([10, 10, 10]);
    } finally {
      for (const s of spreads) settleBurstSpread(s, null);
    }
  }, PLACEMENT_TEST_MS);

  dbTest('THE SIMULTANEOUS BURST: a host that fills up between the read and the reservation loses nothing', async () => {
    freshFleet();
    // ams-3 has room for exactly 2 more creates under the RAM ratio. Every read
    // of the burst sees it open; the picks past its room lose at the atomic
    // re-check and land on the next best host. All 12 are placed.
    const [a1, a2, a3] = await fleet();
    await pg!`UPDATE hosts SET ram_allocated_mb = ${Math.floor(RAM_TOTAL * ramAllocRatio()) - 2 * REQ.ramMb} WHERE id = ${a3}`;
    const spreads = Array.from({ length: 12 }, () => newBurstSpread());
    try {
      const picks = await Promise.all(spreads.map((s) => reserveHost({ ...REQ, minSecretPolicyV: policyV, burstSpread: s })));
      const won: Record<string, number> = {};
      for (const p of picks) if (p) won[p.id] = (won[p.id] ?? 0) + 1;
      expect(picks.every(Boolean)).toBe(true);
      expect(won[a3] ?? 0).toBe(2);
      expect((won[a1] ?? 0) + (won[a2] ?? 0)).toBe(10);
      // Only the placements that happened are counted.
      expect(uncommittedSpawns(0).get(a3)).toBe(2);
    } finally {
      for (const s of spreads) settleBurstSpread(s, null);
    }
  }, PLACEMENT_TEST_MS);

  // OFF IS MAIN. A create of an org without the setting takes allocationStatement's
  // path, and with the same seeded random() it makes that statement's pick, whatever
  // notes another org's creates have left.
  //
  // EVERY DRAW OF BOTH SIDES IN ONE TRANSACTION ON ONE CONNECTION, each in a
  // savepoint rolled back after it. A seeded random() is only comparable inside
  // one backend: when each draw took its own transaction, the two sides of a seed
  // ran on whichever pooled connection was free, and CI (run 47519870204) saw
  // 7 of 40 seeds apart, every 4th seed, the rotation of two transactions per seed
  // over the pool, while the two sides sent the same statement byte for byte. In
  // one transaction they share the backend, its seeded generator, its prepared
  // plans and the fleet's tuples, which are locked first so nothing else moves
  // them. The plan is pinned too (re-planned on every draw, sequential scan), so
  // a statistics change between two draws cannot reorder the candidates.
  dbTest('OFF IS MAIN: with the setting off, seeded draws pick exactly what allocationStatement picks', async () => {
    freshFleet();
    const [a1, a2, a3] = await fleet();
    // Another org's spread placements are outstanding: the off path must not see them.
    const other = newBurstSpread();
    await reserveHost({ ...REQ, minSecretPolicyV: policyV, burstSpread: other });
    const req = { ...REQ, minSecretPolicyV: policyV };
    const off: Array<string | null> = []; const main: Array<string | null> = [];
    const backends = new Set<number>();
    class Done {}
    await db.transaction(async (tx) => {
      for (const set of ['plan_cache_mode = force_custom_plan', 'enable_indexscan = off', 'enable_bitmapscan = off', 'enable_indexonlyscan = off']) {
        await tx.execute(sql.raw(`SET LOCAL ${set}`));
      }
      await tx.execute(sql`SELECT id FROM hosts WHERE id IN (${a1}, ${a2}, ${a3}) FOR UPDATE`);
      const draw = async (seed: number, run: () => Promise<string | null>) => {
        await tx.execute(sql`SAVEPOINT off_is_main`);
        try {
          const [b] = await tx.execute(sql`SELECT pg_backend_pid() AS pid, setseed(${seed})`) as any[];
          backends.add(Number(b.pid));
          return await run();
        } finally {
          await tx.execute(sql`ROLLBACK TO SAVEPOINT off_is_main`);
        }
      };
      for (let i = 0; i < 40; i++) {
        const seed = (i + 1) / 41;
        off.push(await draw(seed, async () => (await reserveHost({ ...req, burstSpread: null }, tx))?.id ?? null));
        main.push(await draw(seed, async () => {
          const [, rows] = await Promise.all(inOrder(tx, reserveHostStatements(req)[0]!.reservation.statements)) as [unknown, any[]];
          return rows[0]?.id ?? null;
        }));
      }
      throw new Done();
    }).catch((e) => { if (!(e instanceof Done)) throw e; });
    settleBurstSpread(other, null);
    expect(backends.size, `draws ran on backends ${[...backends].join(', ')}`).toBe(1);
    expect(off).toEqual(main);
    // A live lottery, not one host every time: the seeds reach every host.
    expect(new Set(off)).toEqual(new Set([a1, a2, a3]));
  }, PLACEMENT_TEST_MS);

  dbTest('a note that no create settles lapses', async () => {
    freshFleet();
    const [, , a3] = await fleet();
    const s = newBurstSpread();
    const r = await reserveHost({ ...REQ, minSecretPolicyV: policyV, preferHostIds: [a3], burstSpread: s });
    expect(r?.id).toBe(a3);
    expect(uncommittedSpawns(0).get(a3)).toBe(1);
    expect(uncommittedSpawns(0, performance.now() + SPAWN_NOTE_MAX_MS).get(a3)).toBeUndefined();
  }, PLACEMENT_TEST_MS);

  dbTest('STABLE: with the fleet level the pre-existing lottery is untouched', async () => {
    freshFleet();
    // The key must not reorder anything on its own. With the same queue on every
    // host it is constant across candidates, so the outcome is the pre-existing
    // one: the RAM-freest host wins even though it reads busiest on CPU, and
    // every host still gets traffic (scheduler.ramweight.int.test.ts pins the
    // weighting itself).
    const [a1, a2, a3] = await fleet();
    for (const h of [a1, a2, a3]) await queue(h, 7);
    const won = await lottery(300);
    expect(won[a3] ?? 0).toBeGreaterThan(won[a1] ?? 0);
    expect(won[a1] ?? 0).toBeGreaterThan(0);
    expect(won[a2] ?? 0).toBeGreaterThan(0);
  }, PLACEMENT_TEST_MS);
});
