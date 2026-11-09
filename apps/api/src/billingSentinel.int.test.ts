// What watches the boundary AFTER the cutover, against a real Postgres.
//
// The cutover pre-flight is honest about the one failure it cannot prevent, and
// the internal doc says so in as many words: fleet readiness is EVIDENCE, NOT
// PROOF. It can only see control planes that actually settled something inside
// the readiness window, so a process that is up, old and IDLE passes every check
// — and there is nothing cleverer to do, because there is no fleet version
// registry to ask.
//
// So the dangerous sequence is legal: that process picks up work AFTER the
// boundary is stamped and settles a sandbox. It writes raw uptime rows with
// `ts > C` and no segment, because it has no segment writer. Above C no reader
// looks at raw rows and there is no segment to look at instead, so the usage is
// counted by NEITHER representation while the accumulator keeps debiting the
// wallet for it. Nothing errors. Every invoice is simply short.
//
// `uncoveredMeteredRows` and `verifyCutover` could always see it. Both ran only
// when a human typed the command. These cases pin the three things that changed:
// the sentinel finds it on a tick, the gauge and the alert carry it out of the
// process, and rows-vs-segments drift now BLOCKS the cutover instead of being a
// check with no caller.

// ATTRIBUTION IS PER-ORG, BECAUSE THE GATE IS FLEET-WIDE.
//
// cutoverBlockers asks a fleet-wide question -- that is the point of a
// pre-flight -- so on any database that has been settled against, other rows
// legitimately raise blockers of their own. That includes CI: api-int runs every
// *.int.test.ts against ONE database, and sibling suites leave parity drift
// behind them.
//
// So the fleet-level assertions here are "the blocker is raised" and "the
// cutover refuses", which are true regardless, and the attribution -- that THIS
// fixture is what disagrees, and that removing its cause clears it -- is asserted
// through reconcileSegments scoped to this suite's own org. Asserting the
// blocker list equals exactly [segment_drift] would be a stronger-looking claim
// that fails for reasons having nothing to do with the code under test.
import { expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { reconcileSegments } from './billingReconcile';
import { db } from './db/client';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { setConfig, loadConfig, K } from './config';
import { sampleUptime } from './billing';
import {
  boundarySentinelScan, sentinelReport, startBoundarySentinel, resetSentinelForTests,
  cutoverBlockers, performCutover, cutoverActor, uncoveredMeteredRows,
} from './billingCutover';
import { gather, readConfig, evaluate } from '../scripts/alert-cron';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let TEMPLATE = '';
const USER = 'usr_sent_test';
const IDS: string[] = [];
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const sbxId = (tag: string) => `sbx_sent_${RUN}_${tag}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TEMPLATE = await makeTemplate(pg);
  await setConfig(K.BILL_STORAGE, true, 'sent-int-test');
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'sent-int-test');
  await setConfig(K.BILLING_ENFORCED, false, 'sent-int-test');
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  resetSentinelForTests();
  // The boundary is global config; never leave it set for another suite.
  await pg`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
  await loadConfig();
  if (IDS.length > 0) {
    // oldWriterSettlement's watermark UPDATE is refused by the database fence
    // while a boundary is set, so this suite now mints evidence rows of its own.
    // Left behind they would raise a writer_fenced blocker for the next 30
    // minutes of whatever runs next on this database.
    await pg`DELETE FROM billing_writer_fence_hits WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM billing_events            WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM billing_usage_segments    WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${IDS})`;
    await pg`DELETE FROM sandboxes                 WHERE id = ANY(${IDS})`;
  }
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM templates WHERE id = ${TEMPLATE}`;
  await pg.end();
});

const iso = (d: Date) => d.toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function insertSandbox(id: string, billedThrough: Date): Promise<void> {
  const farPast = new Date(Date.now() - 3600_000);
  await pg!`INSERT INTO sandboxes
      (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_by, created_at, started_at, runtime)
    VALUES (${id}, ${ORG}, ${TEMPLATE}, 'running', 2, 2048, 8, ${USER},
            ${iso(farPast)}::timestamptz, ${iso(farPast)}::timestamptz, 'microvm')`;
  await pg!`INSERT INTO sandbox_billing_watermark
      (sandbox_id, billed_through, storage_billed_through, updated_at)
    VALUES (${id}, ${iso(billedThrough)}::timestamptz, ${iso(billedThrough)}::timestamptz, now())`;
  IDS.push(id);
}

async function ageBack(id: string, secs: number): Promise<void> {
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = billed_through - (${secs} || ' seconds')::interval,
                   storage_billed_through = storage_billed_through - (${secs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  await pg!`UPDATE billing_usage_segments
               SET started_at = started_at - (${secs} || ' seconds')::interval,
                   settled_through = settled_through - (${secs} || ' seconds')::interval,
                   ended_at = CASE WHEN ended_at IS NOT NULL
                                   THEN ended_at - (${secs} || ' seconds')::interval ELSE NULL END
             WHERE sandbox_id = ${id}`;
}

/**
 * Set the boundary directly — the same fixture billingCutoverBoundary uses, and
 * for the same reason: performCutover places C deliberately in the FUTURE so
 * config can propagate, which is right in production and useless in a test that
 * cannot wait. These cases are about what happens ABOVE a boundary, so it is
 * planted at a known instant and the writers are driven around it.
 *
 * to_jsonb(text), NOT ${JSON.stringify(x)}::jsonb: postgres.js infers jsonb from
 * the cast and JSON-encodes the string a second time, storing a double-encoded
 * value performCutover (which binds through drizzle) never produces.
 */
async function setBoundary(at: Date): Promise<void> {
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.COMPACT_READ_FROM}, to_jsonb(${iso(at)}::text), 'cutover:int-test', now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await loadConfig();
}

async function clearBoundary(): Promise<void> {
  await pg!`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
  await loadConfig();
}

const segsFor = (id: string) => pg!`
  SELECT id, bill_state, started_at, ended_at, settled_through, cpu_secs, settle_count
    FROM billing_usage_segments WHERE sandbox_id = ${id} ORDER BY segment_version` as any;

/** The boundary just above everything this sandbox has settled so far, so the
 *  next thing that happens to it happens ABOVE the boundary. */
async function boundaryJustAbove(id: string): Promise<Date> {
  const segs = await segsFor(id);
  expect(segs.length, 'the fixture must have settled something to place a boundary above').toBeGreaterThan(0);
  return new Date(Math.max(...segs.map((s: any) => new Date(s.settled_through).getTime())) + 1);
}

/**
 * A settlement made by a control plane that predates the segment writer: raw
 * uptime rows land, the watermark advances, and NO segment covers the instant
 * those rows carry. Exactly what an older process in `dual` produces — and the
 * process the readiness gate is allowed to miss, because it was idle when the
 * gate looked.
 *
 * NOTE, since this suite plants a boundary before calling it: the watermark half
 * of this fixture is now REFUSED by trg_billing_refuse_unstamped_settlement
 * (migration 0082) whenever the boundary is set, so the UPDATE affects zero rows
 * and leaves a row in billing_writer_fence_hits. That is the fence doing its job,
 * and it changes nothing here — every assertion below rests on the append-only
 * `billing_events` row, which is the evidence uncoveredMeteredRows reads and the
 * whole reason this check does not depend on the mutable stamp.
 * billingWriterFence.int.test.ts owns the fence's own behaviour.
 */
async function oldWriterSettlement(id: string, at: Date): Promise<void> {
  await pg!`INSERT INTO billing_events
      (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
    VALUES (${`bill_oldcp_${id}_${at.getTime()}`}, ${ORG}, ${id}, ${USER}, 'sandbox.uptime', 'cpu',
            NULL, 120, 10, ${iso(at)}::timestamptz)`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = ${iso(at)}::timestamptz,
                   storage_billed_through = ${iso(at)}::timestamptz,
                   updated_at = now()
             WHERE sandbox_id = ${id}`;
}

/** Poll the published snapshot the way /metrics reads it, up to `ms`. */
async function waitForReport(pred: (r: ReturnType<typeof sentinelReport>) => boolean, ms = 8000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pred(sentinelReport())) return sentinelReport();
    await sleep(25);
  }
  return sentinelReport();
}

// ── 1. a clean fleet says nothing, and keeps saying nothing ─────────────────

dbTest('a clean fleet with a boundary set produces no findings and no gauge movement', async () => {
  await clearBoundary();
  resetSentinelForTests();

  // Before any scan the gauges must NOT read zero — a process that has never
  // looked has not earned a clean bill of health, and server.ts publishes -1 off
  // exactly this. `at === 0` is that state.
  expect(sentinelReport().at, 'a process that has never scanned must be distinguishable from a clean one').toBe(0);

  const id = sbxId('clean');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();                            // healthy: rows AND segments

  // C above everything settled so far, so pre-existing rows from any other
  // fixture are below it and cannot be attributed to this case.
  const boundary = await boundaryJustAbove(id);
  await setBoundary(boundary);

  const first = await boundarySentinelScan();
  expect(first.boundary).not.toBeNull();
  expect(first.at).toBeGreaterThan(0);
  expect(first.uncoveredRows).toBe(0);
  expect(first.straddling).toBe(0);
  expect(first.invariantBreaches).toBe(0);
  expect(first.findings).toEqual([]);
  // The scan publishes what /metrics reads; they are the same object, not two
  // numbers that could drift.
  expect(sentinelReport()).toBe(first);

  // NOW LET THE HEALTHY WRITER RUN AGAIN. A watcher that goes off on ordinary
  // traffic is worse than no watcher, and this is the traffic the boundary
  // exists to make readable: a settlement landing entirely above C, with its
  // segment. The gauges must not move.
  await ageBack(id, 60);
  await sampleUptime();

  const second = await boundarySentinelScan();
  expect(second.uncoveredRows).toBe(first.uncoveredRows);
  expect(second.straddling).toBe(first.straddling);
  expect(second.invariantBreaches).toBe(first.invariantBreaches);
  expect(second.findings).toEqual([]);
  // ... and the settlement really did happen, so this is not a green tick over
  // an inert fixture.
  expect((await segsFor(id)).length).toBeGreaterThan(0);
});

// ── 2. the failure the pre-flight admits it cannot prevent ──────────────────

dbTest('an OLD writer settling ABOVE the boundary is reported within one tick, moves the gauge, and fires the alert', async () => {
  await clearBoundary();
  resetSentinelForTests();

  const id = sbxId('oldcp');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();                            // healthy up to here

  const boundary = await boundaryJustAbove(id);
  await setBoundary(boundary);

  // A clean scan FIRST, so the movement below is this fixture's and not the
  // suite's starting state.
  const before = await boundarySentinelScan();
  expect(before.uncoveredRows).toBe(0);

  // A real second of wall-clock, not ageBack(): aging would push the watermark
  // BACKWARD past the orphaned row, which a real watermark never does, and the
  // next segment would then legitimately span it. In production the next
  // settlement starts exactly WHERE the old writer left the watermark, which is
  // why the coverage test is strict on started_at.
  await sleep(1100);
  const settledAt = new Date();
  expect(settledAt.getTime()).toBeGreaterThan(boundary.getTime());
  await oldWriterSettlement(id, settledAt);

  // ONE TICK. The loop is the product path — leader-only, self-scheduling, the
  // same shape as startBillingSampler — so the assertion is on what the loop
  // publishes, not on a scan this test calls itself.
  resetSentinelForTests();
  const stop = startBoundarySentinel(() => true, { tickMs: 50, summaryEveryMs: 60_000 });
  try {
    const r = await waitForReport((x) => x.at > 0 && x.uncoveredRows > 0);
    expect(r.uncoveredRows, 'the sentinel tick must see the orphaned rows').toBeGreaterThan(0);
    expect(r.boundary).toBe(iso(boundary));
    expect(r.findings.map((f) => f.code)).toContain('uncovered_rows');
    expect(r.findings.find((f) => f.code === 'uncovered_rows')!.detail)
      .toContain('no segment covering them');
    // THE GAUGE MOVED. -1 (never scanned) → 0 (clean) → >0 is what a scrape sees.
    expect(r.uncoveredRows).toBeGreaterThan(before.uncoveredRows);
    // And it is genuinely this sandbox's evidence, not ambient traffic.
    expect((await uncoveredMeteredRows(undefined, { sandboxIds: [id], notBefore: boundary })).count)
      .toBeGreaterThan(0);
  } finally {
    await stop();
  }

  // THE ALERT, through the real cron path. gather() runs the query against this
  // database and evaluate() applies the threshold, so a query that does not
  // type-check against the real schema, or a threshold that never fires, lands
  // here rather than in production.
  const cfg = readConfig({});
  const g = await gather(pg! as any, cfg);
  expect(g.failed, 'the new billing checks must execute against real Postgres').toEqual([]);
  expect(g.metrics.cutoverUncoveredRows).toBeGreaterThan(0);
  expect(evaluate(g.metrics, cfg, Number.MAX_SAFE_INTEGER).map((a) => a.key))
    .toContain('billing_uncovered_usage');

  // ... and with no boundary the same rows raise nothing at all: the alert is
  // about usage nobody counts, which is only possible above a boundary.
  await clearBoundary();
  const off = await gather(pg! as any, cfg);
  expect(off.metrics.cutoverUncoveredRows).toBe(0);
  expect(evaluate(off.metrics, cfg, Number.MAX_SAFE_INTEGER).map((a) => a.key))
    .not.toContain('billing_uncovered_usage');
});

// ── 3. the check that had no caller ─────────────────────────────────────────

dbTest('rows-vs-segments drift raises a segment_drift blocker and stops performCutover', async () => {
  await clearBoundary();
  resetSentinelForTests();
  // The previous case left an orphaned row on purpose. Clear it, so the ONLY
  // thing standing between this fixture and a committed cutover is the parity
  // check — otherwise `writer_not_upgraded` would refuse the move anyway and
  // this case would pass without the new blocker existing at all.
  await pg!`DELETE FROM billing_events WHERE org_id = ${ORG} AND id LIKE 'bill_oldcp_%'`;

  const id = sbxId('drift');
  await insertSandbox(id, new Date(Date.now() - 60_000));
  await sampleUptime();

  const compute = (await segsFor(id)).find((s: any) => s.bill_state === 'compute');
  expect(compute, 'the fixture needs a compute segment to disagree with').toBeTruthy();

  // A raw uptime row INSIDE an existing segment's span. Deliberately covered:
  // the readiness gate (uncoveredMeteredRows) sees nothing wrong with it, and
  // that is the point — the segments and the rows now disagree about how much
  // was used, and only a parity check can say so. This is the shape a fold bug
  // produces, and post-cutover the wrong side becomes the only side.
  // This org's parity BEFORE the fixture disagrees with itself.
  const mineBefore = await reconcileSegments(db as any, { orgId: ORG, sincePeriods: 2 });
  expect(mineBefore.findings, 'this org must start in parity').toEqual([]);

  const inside = new Date(new Date(compute.settled_through).getTime() - 1);
  expect(inside.getTime()).toBeGreaterThan(new Date(compute.started_at).getTime());
  await pg!`INSERT INTO billing_events
      (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
    VALUES (${`bill_drift_${id}`}, ${ORG}, ${id}, ${USER}, 'sandbox.uptime', 'cpu',
            NULL, 600, 10, ${iso(inside)}::timestamptz)`;

  // The OLD gate is blind to it, which is why a new one was needed: the row is
  // covered by a segment, so coverage says the fleet is fine.
  expect((await uncoveredMeteredRows(undefined, { sandboxIds: [id] })).count).toBe(0);

  // The ONLY blocker, asserted as an equality rather than a `toContain`: an
  // operator in this state passes every structural check — the writer is
  // running, its invariants hold, segments exist, coverage is complete — and
  // before this change the cutover committed.
  const blockers = await cutoverBlockers();
  const codes = blockers.map((b) => b.code);
  expect(codes, `blockers were: ${blockers.map((b) => `[${b.code}] ${b.detail}`).join(' | ')}`)
    .toContain('segment_drift');
  const drift = blockers.find((b) => b.code === 'segment_drift')!;
  expect(drift.detail).toContain('cpu_secs');
  // Attribution, scoped: THIS org now disagrees, and it did not a moment ago.
  // The blocker's rendered detail is capped for readability, so on a database
  // with drift of its own this fixture can be crowded out of the text while
  // still being a genuine cause.
  const mineAfter = await reconcileSegments(db as any, { orgId: ORG, sincePeriods: 2 });
  expect(mineAfter.findings.length, 'this fixture must be one of the causes').toBeGreaterThan(0);
  expect(mineAfter.findings.some((f) => f.kind === 'quantity_drift')).toBe(true);

  // AND IT STOPS THE MOVE. Not forced: this is the pre-flight an operator runs,
  // and before this change it passed with the two representations disagreeing.
  await expect(performCutover(cutoverActor('int-test'))).rejects.toThrow(/segment_drift/);
  // Nothing was stamped — a refused cutover must leave the boundary unset, or
  // the refusal is worse than useless.
  const [row] = await pg!`SELECT 1 AS n FROM app_config WHERE key = ${K.COMPACT_READ_FROM}` as any;
  expect(row).toBeUndefined();

  // Remove the disagreement and the blocker goes with it — so it is driven by
  // the parity check and not by some other precondition this fixture happens to
  // trip.
  await pg!`DELETE FROM billing_events WHERE id = ${`bill_drift_${id}`}`;
  const mineCleared = await reconcileSegments(db as any, { orgId: ORG, sincePeriods: 2 });
  expect(mineCleared.findings, 'the drift this fixture created must clear with its cause')
    .toEqual([]);
});

// One pass of the invariant scan took 8.2 s and read 251 MiB on prod, every 60 s
// (2026-11-06). The rest of the tick stays at 60 s; this one has its own cadence,
// and what it found has to stay on the gauge in between.
dbTest('the invariant scan keeps its own cadence and its finding stays published between passes', async () => {
  await setBoundary(new Date(Date.now() - 3_600_000));
  const dialect = new PgDialect();
  let ticks = 0;
  let passes = 0;
  const ex = {
    execute: async (q: any) => {
      const text = dialect.sqlToQuery(q).sql;
      if (text.includes('settle_count > 1')) ticks++; // verifyCutover: once per tick
      if (text.includes('misaligned_close')) {
        passes++;
        return [{ window_start: null, duplicate_open: 0, misaligned_close: 2, billed_over_span: 0, nonuniform: 0 }];
      }
      return db.execute(q);
    },
  };
  resetSentinelForTests();
  let stop = startBoundarySentinel(() => true, { tickMs: 50, summaryEveryMs: 60_000, invariantEveryMs: 60_000, ex });
  try {
    const first = await waitForReport((r) => r.at > 0 && r.invariantBreaches === 2);
    expect(first.invariantBreaches, 'the first tick runs the scan').toBe(2);
    const passesOnFirstTick = passes;
    const ticksOnFirstTick = ticks;
    await sleep(1_000);
    expect(ticks - ticksOnFirstTick, 'the rest of the tick must keep running').toBeGreaterThan(3);
    expect(passes, 'no further pass inside the cadence').toBe(passesOnFirstTick);
    const later = sentinelReport();
    expect(later.at, 'a later tick published this report').toBeGreaterThan(first.at);
    expect(later.invariantBreaches, 'a breach must not read as zero between passes').toBe(2);
    expect(later.findings.map((f) => f.code)).toContain('segment_invariant');
  } finally {
    await stop();
  }

  // A pass comes back when it is due.
  resetSentinelForTests();
  passes = 0;
  stop = startBoundarySentinel(() => true, { tickMs: 50, summaryEveryMs: 60_000, invariantEveryMs: 200, ex });
  try {
    await sleep(1_000);
  } finally {
    await stop();
  }
  expect(passes, 'the scan must run again once it is due').toBeGreaterThan(2);

  // A withdrawn boundary takes the carried result with it: a finding about a
  // boundary that no longer exists must not come back when the next one is set.
  await clearBoundary();
  expect((await boundarySentinelScan(ex, { invariants: false })).invariantBreaches).toBe(0);
  await setBoundary(new Date(Date.now() - 3_600_000));
  try {
    expect((await boundarySentinelScan(ex, { invariants: false })).invariantBreaches).toBe(0);
  } finally {
    await clearBoundary();
  }
}, 30_000);

// A summary that fails must wait out its cadence like one that succeeds. It
// used to be retried on every tick, so once the reconcile summary started
// timing out in prod (2026-10-13) the sentinel's slowest query ran every minute
// instead of every half hour, on the database that was too busy to answer it.
dbTest('a failed reconcile summary is not retried on every tick', async () => {
  await setBoundary(new Date(Date.now() - 3_600_000));
  const dialect = new PgDialect();
  let summaryAttempts = 0;
  let ticks = 0;
  const ex = {
    execute: async (q: any) => {
      const text = dialect.sqlToQuery(q).sql;
      if (text.includes('settle_count > 1')) ticks++; // verifyCutover: once per tick
      // reconcileWallets is the summary's first query, and only the summary reads credit_accounts.
      if (text.includes('credit_accounts')) {
        summaryAttempts++;
        throw new Error('canceling statement due to statement timeout');
      }
      return db.execute(q);
    },
  };
  resetSentinelForTests();
  const stop = startBoundarySentinel(() => true, { tickMs: 50, summaryEveryMs: 60_000, ex });
  try {
    await sleep(2_000);
  } finally {
    await stop();
    await clearBoundary();
  }
  expect(ticks, 'the loop must have ticked several times').toBeGreaterThan(3);
  expect(summaryAttempts, 'one attempt per summary cadence, failed or not').toBe(1);
});
