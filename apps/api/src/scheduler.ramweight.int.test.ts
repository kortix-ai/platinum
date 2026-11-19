// The placement lottery must weight the resource that actually RUNS OUT.
//
// It used to square the CPU-idle term and multiply by free-RAM%:
//     power(100 - cpu_used_pct, 2) * free_ram_pct * random()
// CPU-idle² spans 1…10,000 while free-RAM% spans 0…100, so CPU outweighed RAM by
// two orders of magnitude — and CPU is not what saturates.
//
// Prod, 2026-07-28: .119 held 48 GiB LESS free RAM than .121 yet won ~64% of the
// lottery (575,320 vs 414,096) purely for reading 2.7% cpu_used_pct against
// 24.8%. Big shapes concentrated there (6c/12288m: 86 → .119 vs 45 → .121), its
// RAM ratcheted up, it crossed the 0.8 reserve, dropped out of candidacy, and
// every create funnelled onto the other host until it hit the line too — 71
// no_capacity events in 4 hours, a 39% refusal rate, with 107-118 GB of physical
// RAM free fleet-wide the whole time. Nothing was full; the lottery packed the
// wrong host.
//
// These are STATISTICAL assertions over many placements, because random() is a
// deliberate term (it stops bursts herding while cpu_used_pct is 5s stale). They
// are written with wide margins so they fail on a broken weighting, not on luck.
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { schedule } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

/** A ready host with an explicit RAM commitment and reported CPU load. An
 *  optional `ioPressurePct` sets the PSI io_pressure_pct the host reports; omitted
 *  leaves the field absent (the fail-open case — treated as 0). */
async function host(o: { ramAllocMb: number; cpuUsedPct: number; cpuAlloc?: number; ioPressurePct?: number }): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  // jsonb_strip_nulls drops any key whose value is NULL, so an undefined
  // ioPressurePct leaves the field genuinely ABSENT (the fail-open case) while a
  // provided value is stored — no conditional SQL fragment needed.
  await pg!`UPDATE hosts
               SET cpu_total = 240, ram_total_mb = 386303, disk_total_gb = 6000,
                   cpu_allocated = ${o.cpuAlloc ?? 0},
                   ram_allocated_mb = ${o.ramAllocMb},
                   disk_allocated_gb = 0,
                   last_heartbeat = now(),
                   metadata = jsonb_strip_nulls(jsonb_build_object(
                     'cpu_used_pct', ${o.cpuUsedPct}::float,
                     'io_pressure_pct', ${o.ioPressurePct ?? null}::float,
                     'diskUsage', jsonb_build_object(
                       'fsTotalBytes', 7450000000000::float,
                       'fsAvailBytes', 4000000000000::float)))
             WHERE id = ${id}`;
  return id;
}

/** Isolate each case: schedule() considers the WHOLE fleet, so hosts left by an
 *  earlier test would compete in the next one's lottery. */
async function reset() {
  for (const id of hostIds.splice(0)) await pg!`DELETE FROM hosts WHERE id = ${id}`;
  await pg!`UPDATE hosts SET state = 'lost' WHERE state NOT IN ('lost','gone')`;
}

// A bun test timeout does NOT cancel the async body: the draws keep running and
// keep reserving against whatever hosts exist, which is how a timed-out case once
// leaked placements into the NEXT case ("Expected 0 Received 19"). Every draw
// loop checks `aborted` and registers itself in `running`, so afterEach can stop
// and drain it before the next case builds its fixture.
let aborted = false;
let running: Promise<unknown> | null = null;
const DRAW_CONCURRENCY = 12;

/** Place n sandboxes-worth of 4 GiB requests, counting winners per host.
 *  Draws run DRAW_CONCURRENCY at a time: each one is several round trips, and
 *  against a remote CI database 700 sequential draws exceeded the test timeout.
 *  Every draw is reserved and then undone, so concurrent draws only perturb a
 *  host by a few draws' worth of RAM (<0.02% of its total), far below the
 *  margins the assertions are sized for. */
function lottery(n: number): Promise<Record<string, number>> {
  const won: Record<string, number> = {};
  let next = 0;
  const worker = async () => {
    while (!aborted && next < n) {
      next++;
      const p = await schedule({ cpu: 2, ramMb: 4096, diskGb: 20, gpus: 0 });
      if (p) {
        won[p.hostId] = (won[p.hostId] ?? 0) + 1;
        // schedule() reserves; undo it so each draw sees the same fixture state.
        await pg!`UPDATE hosts SET cpu_allocated = cpu_allocated - 2,
                    ram_allocated_mb = ram_allocated_mb - 4096,
                    disk_allocated_gb = disk_allocated_gb - 20 WHERE id = ${p.hostId}`;
      }
    }
  };
  const run = Promise.all(Array.from({ length: Math.min(DRAW_CONCURRENCY, n) }, worker)).then(() => won);
  running = run;
  return run;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`UPDATE hosts SET state = 'lost' WHERE state NOT IN ('lost','gone')`;
});
afterEach(async () => {
  if (!pg) return;
  aborted = true;
  try { await running?.catch(() => {}); } finally { aborted = false; running = null; }
  for (const id of hostIds.splice(0)) await pg`DELETE FROM hosts WHERE id = ${id}`;
});
afterAll(async () => {
  if (!pg) return;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg.end();
});

dbTest('THE PROD CASE: the RAM-freer host wins, even though it is busier on CPU', async () => {
  await reset();
  // Mirrors 2026-07-28. A: idle CPU but heavily committed RAM (the old winner).
  //                      B: busy CPU, far more free RAM (the host we should pick).
  // The EXACT prod state at 13:50 on 2026-07-28, so this discriminates:
  //   old weight: A (97.3² × 60.77 = 575,320) BEATS B (75.2² × 73.23 = 414,096)
  //   new weight: B wins — it is the host with RAM left, which is what runs out.
  const A = await host({ ramAllocMb: 151_552, cpuUsedPct: 2.7 });
  const B = await host({ ramAllocMb: 103_424, cpuUsedPct: 24.8 });
  // Weight ratio here is ~1.32:1 in B's favour (p(B)≈0.57), so this is asserted
  // over enough draws that noise cannot flip it.
  //
  // n was 150 on the strength of "the gap is ~21 wins with sd≈6" — but sd≈6 is
  // the sd of ONE COUNT, and the assertion is on the DIFFERENCE. Every draw B
  // wins is one A loses, so the gap moves by two: sd(gap) = 2*sqrt(n*p*q) ≈ 12,
  // putting a tie only 1.7 sd away. That is a ~4% failure rate, and it duly
  // failed CI on 2026-08-08 at exactly 75/75 — blocking an unrelated PR, which
  // is how a flaky test does its real damage.
  //
  // Same arithmetic done right: gap = 0.14n, sd(gap) = 2*sqrt(0.245n) ≈ 0.99*sqrt(n),
  // so n=700 puts a tie 3.7 sd away (~1 in 10,000) and still runs in ~1.5s.
  const won = await lottery(700);
  expect((won[B] ?? 0)).toBeGreaterThan(won[A] ?? 0);
}, 60_000);

dbTest('CPU still breaks ties when RAM is equal', async () => {
  await reset();
  // Same RAM ⇒ the linear CPU-idle term decides, so a thrashing host loses.
  const busy = await host({ ramAllocMb: 150_000, cpuUsedPct: 80 });
  const idle = await host({ ramAllocMb: 150_000, cpuUsedPct: 5 });
  const won = await lottery(60);
  expect((won[idle] ?? 0)).toBeGreaterThan(won[busy] ?? 0);
});

dbTest('I/O-idle de-rating: an I/O-stalled host loses to an idle peer at equal RAM and CPU', async () => {
  await reset();
  // The 2026-10-14 create-pickup case. A host byte-moving on disk reads a LOW
  // cpu_used_pct, so the cpu-idle term alone would FAVOUR it even though it is not
  // sitting in a long-poll and a create placed there misses its post-commit wake.
  // Equal RAM + equal CPU here, so the io_pressure penalty is the ONLY discriminator:
  // the stalled host (io 80 ⇒ ×0.2) must lose decisively to the idle peer
  // (io 0 ⇒ ×1.0). Weight ratio 5:1, p(idle) ≈ 0.83.
  const stalled = await host({ ramAllocMb: 150_000, cpuUsedPct: 10, ioPressurePct: 80 });
  const idle    = await host({ ramAllocMb: 150_000, cpuUsedPct: 10, ioPressurePct: 0 });
  // gap mean = 0.66n, sd(gap) ≈ 2·√(n·0.83·0.17); n=150 ⇒ gap ≈ 99, ~11 sd from a tie.
  const won = await lottery(150);
  expect((won[idle] ?? 0)).toBeGreaterThan(won[stalled] ?? 0);
});

dbTest('I/O penalty FAILS OPEN: a host that omits io_pressure_pct keeps full weight', async () => {
  await reset();
  // One host reports io 0 explicitly; the other omits the field entirely. COALESCE
  // treats both as 0, so neither dominates — a metadata gap (old agent, dropped
  // field) can never cost a host the lottery or, in the limit, empty the fleet.
  const reports = await host({ ramAllocMb: 150_000, cpuUsedPct: 10, ioPressurePct: 0 });
  const omits   = await host({ ramAllocMb: 150_000, cpuUsedPct: 10 });
  const won = await lottery(200);
  // Neither runs away: each lands well inside a wide band around 50% (±20pts).
  expect((won[reports] ?? 0)).toBeGreaterThan(200 * 0.3);
  expect((won[omits]   ?? 0)).toBeGreaterThan(200 * 0.3);
});

dbTest('a host past the RAM reserve is not selected at all', async () => {
  await reset();
  // 0.8 × 386303 = 309042. Over that line the host must be invisible to
  // placement — this is the exclusion that made the fleet funnel onto one host.
  const over = await host({ ramAllocMb: 330_000, cpuUsedPct: 1 });
  const ok = await host({ ramAllocMb: 120_000, cpuUsedPct: 50 });
  const won = await lottery(25);
  expect(won[over] ?? 0).toBe(0);
  expect(won[ok] ?? 0).toBe(25);
});
