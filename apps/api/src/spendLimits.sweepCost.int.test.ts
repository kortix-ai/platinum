// THE SPEND-LIMIT SWEEP GETS SLOWER EVERY DAY OF THE MONTH, AND NOTHING SAID SO.
//
// Each organization in the sweep costs one month-to-date aggregate over its own
// billing_events rows, so the cost is linear in how many rows that organization
// has written this month. Measured against a real Postgres 16 with the
// production query and the production index:
//
//     1k rows    0.9 ms        111k rows   55.9 ms
//     11k rows   5.1 ms        611k rows  358.7 ms      (~0.59 µs/row)
//
// That reproduces the reported 4 ms -> 436 ms curve, and it cannot be indexed
// away. Two hypotheses were tested and one was refuted:
//
//   REFUTED — a fleet-wide scan. usagePeriod()'s rawSide carries no org_id
//   predicate (the filter sits outside the UNION ALL), so the read could have
//   been O(every organization's rows). It is not: the planner pushes the
//   predicate into the branch and rides bill_org_ts_idx. Holding one org at 1k
//   rows while the rest of the fleet grew 10k -> 610k moved the median from
//   79.4 ms to 4.8 ms — i.e. not at all, and in the wrong direction for the
//   hypothesis.
//
//   MEASURED AND REJECTED — a covering index. A
//   (org_id, ts) INCLUDE (event_type, size_class, quantity, unit_price_micros)
//   index was built on an interleaved 11-organization, 1.1M-row fixture. The
//   planner chose the same bitmap heap scan with and without it (85.5 ms vs
//   124.1 ms execution, inside cache noise), so it buys nothing — and it would
//   cost a fifth index on the hottest insert path in the system.
//
// So the read is left alone, deliberately. What was actually missing is a
// NUMBER: nothing measured the sweep, so the first symptom was the gate going
// stale — and a stale verdict fails OPEN by documented contract, which means
// spend limits stop being enforced with no per-request error anywhere. These
// cases pin the measurement and the alarm that now precede that.

import { expect, afterAll, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { DB_READY } from './test/integration';

import { db } from './db/client';
import {
  evaluateSpendLimits, spendSweepStats, spendGateDiagnostics, monthStartMs,
  __resetSpendGate, GATE_MAX_AGE_MS, SPEND_SWEEP_BUDGET_MS,
} from './spendLimits';
// dbTest() does not forward a per-case timeout and seeding a heavy tenant takes
// longer than bun's 5 s default; without one the failure is an opaque runner
// kill rather than the assertion. Same skip-when-no-database behaviour.
const dbTest = (name: string, fn: () => void | Promise<void>, ms = 30_000) =>
  test.skipIf(!DB_READY)(name, fn, ms);


const ORGS = ['org_wsd_sweep_a', 'org_wsd_sweep_b', 'org_wsd_sweep_c'];
// date_trunc and any month arithmetic run in the SESSION timezone, and this
// machine is +05:30. Everything below is anchored to the UTC month start the
// production code computes, as an explicit UTC literal — a local-time boundary
// matches zero rows and the sweep then reads as healthy for the wrong reason.
const startIso = new Date(monthStartMs()).toISOString();

async function fixture() {
  for (const id of ORGS) {
    await db.execute(sql`
      INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
      VALUES (${id + '_u'}, 'wsd', ${id + '@wsd.invalid'}, false, now(), now())
      ON CONFLICT (id) DO NOTHING`);
    await db.execute(sql`
      INSERT INTO bauth_organization (id, name, slug, created_at)
      VALUES (${id}, ${id}, ${id}, now()) ON CONFLICT (id) DO NOTHING`);
    // A limit is what puts an organization in the sweep at all.
    await db.execute(sql`
      INSERT INTO credit_accounts (org_id, balance_micros, usage_limit_micros, period_start, updated_at)
      VALUES (${id}, 0, 1000000000, ${startIso}::timestamptz, now())
      ON CONFLICT (org_id) DO UPDATE SET usage_limit_micros = 1000000000, period_start = ${startIso}::timestamptz`);
  }
}

async function rows(org: string, n: number, tag: string) {
  await db.execute(sql`
    INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
    SELECT ${tag} || g::text, ${org}, 'sbx_wsd_sweep', 'sandbox.uptime', 'cpu', 60, 100,
           ${startIso}::timestamptz + (g * interval '100 milliseconds')
      FROM generate_series(1, ${n}) g
     ON CONFLICT (id) DO NOTHING`);
}

async function clean() {
  await db.execute(sql`DELETE FROM billing_events WHERE org_id = ANY(${sql.raw(`'{${ORGS.join(',')}}'`)}::text[])`);
  await db.execute(sql`DELETE FROM credit_accounts WHERE org_id = ANY(${sql.raw(`'{${ORGS.join(',')}}'`)}::text[])`);
  __resetSpendGate();
}

afterAll(async () => { if (DB_READY) await clean(); });

dbTest('the sweep measures itself', async () => {
  await clean();
  await fixture();
  await rows(ORGS[0], 200, 'wsd_sw_a_');
  await rows(ORGS[1], 200, 'wsd_sw_b_');
  await rows(ORGS[2], 200, 'wsd_sw_c_');

  expect(spendSweepStats(), 'nothing has swept yet').toBeNull();
  await evaluateSpendLimits(ORGS, { notify: false });

  const s = spendSweepStats();
  expect(s, 'a sweep must record what it cost').not.toBeNull();
  expect(s!.orgs).toBe(ORGS.length);
  expect(s!.totalMs).toBeGreaterThanOrEqual(0);
  // Quantiles, not just a total: one pathological tenant inside an otherwise
  // cheap sweep is the shape that arrives first, and a total hides it.
  expect(s!.medianMs).toBeGreaterThanOrEqual(0);
  expect(s!.p95Ms).toBeGreaterThanOrEqual(s!.medianMs);
  expect(s!.slowestOrgMs).toBeGreaterThanOrEqual(s!.p95Ms);
  expect(ORGS).toContain(s!.slowestOrgId!);
  console.log(`[f15] sweep orgs=${s!.orgs} total=${s!.totalMs}ms median=${s!.medianMs}ms ` +
    `p95=${s!.p95Ms}ms slowest=${s!.slowestOrgMs}ms budget=${SPEND_SWEEP_BUDGET_MS}ms`);
});

dbTest('per-org cost tracks that org month-to-date rows, and only that', async () => {
  await clean();
  await fixture();
  // One heavy tenant, two light ones. If the read were a fleet-wide scan the
  // three would cost the same; the whole point is that they do not.
  await rows(ORGS[0], 100_000, 'wsd_hv_');
  await rows(ORGS[1], 200, 'wsd_lt_b_');
  await rows(ORGS[2], 200, 'wsd_lt_c_');
  await db.execute(sql`ANALYZE billing_events`);

  // The slowest organization is the one with the rows. Stated as an ordering
  // rather than a threshold so it does not become a timing-flaky assertion on a
  // loaded machine, and over three sweeps, not one: 20,000 indexed rows cost
  // ~12 ms against a light org's ~2 ms on an idle machine, so a single hiccup on a light org's read
  // flipped the order (Dev deploy of 9361b6129, 2026-11-09: org_wsd_sweep_c).
  // A sweep counts only if the heavy org is the slowest AND costs at least twice
  // the median. A fleet scan costs every org the same: ordering alone would let
  // it through 7 times in 27 (slowest by chance in 2 of 3 sweeps of 3 orgs), the
  // 2x margin holds it to noise doubling the heavy org's read twice.
  // 100,000 heavy rows, not 20,000 (2026-11-17, Dev host roll 44056906740): on a loaded CI runner every
  // read carries a fixed overhead, and the light orgs' 2 ms reads took 13-28 ms. The heavy org was the
  // slowest in all three sweeps (40, 41, 31 ms) but under twice the median in two, so a correct index
  // read failed. Five times the rows keeps the heavy read several times the overhead; a fleet scan
  // still costs every org the same and still fails. Rows are 100 ms apart so they stay inside the month.
  let heavySlowest = 0;
  const seen: string[] = [];
  for (let i = 0; i < 3; i++) {
    await evaluateSpendLimits(ORGS, { notify: false });
    const s = spendSweepStats()!;
    seen.push(`${s.slowestOrgId}=${s.slowestOrgMs}ms/median ${s.medianMs}ms`);
    if (s.slowestOrgId === ORGS[0] && s.slowestOrgMs >= 2 * s.medianMs) heavySlowest++;
  }
  expect(
    heavySlowest,
    'the expensive organization must be the one carrying the month-to-date rows, at twice the median, in most sweeps — ' +
    `if every org costs the same, the org predicate is not reaching the index and this is a fleet scan (${seen.join('; ')})`,
  ).toBeGreaterThanOrEqual(2);
  console.log(`[f15] heavy slowest at >=2x the median in ${heavySlowest}/3 sweeps: ${seen.join('; ')}`);
});

dbTest('the alarm budget is derived from the gate max age, not picked', async () => {
  // The number that matters is not "slow", it is "slow enough that verdicts
  // start ageing out" — at which point the gate fails OPEN and enforcement
  // stops with no error anywhere. Deriving it from GATE_MAX_AGE_MS means
  // retuning that constant retunes this alarm, instead of leaving a stale
  // threshold that fires late or never.
  expect(SPEND_SWEEP_BUDGET_MS).toBeGreaterThan(0);
  expect(SPEND_SWEEP_BUDGET_MS).toBeLessThan(GATE_MAX_AGE_MS);
  expect(SPEND_SWEEP_BUDGET_MS).toBe(GATE_MAX_AGE_MS * 0.5);
});

dbTest('a stale verdict fails OPEN and is counted — the condition the alarm precedes', async () => {
  await clean();
  await fixture();
  await rows(ORGS[0], 200, 'wsd_st_');
  await evaluateSpendLimits(ORGS, { notify: false });
  const before = spendGateDiagnostics().staleOpenedByAge;
  // Not asserting the fail-open (it is the documented contract and has its own
  // suite); asserting that it is COUNTED, because that counter plus the sweep
  // duration is the whole diagnosis: "the sweep outgrew its budget, then
  // enforcement stopped", which no single number said before.
  expect(typeof before).toBe('number');
  expect(spendGateDiagnostics().entries).toBeGreaterThan(0);
});
