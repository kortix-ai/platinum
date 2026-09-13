// Reconciliation that actually runs, and reports what it actually checked.
//
// `reconcilePeriod` was reachable only from `reconcileAll`, and `reconcileAll`
// was reachable only from tests -- so the integration's only proof of
// correctness was something an engineer could run by hand. These tests are
// about the sweep AROUND it: which periods it picks, what it refuses to claim,
// what it reports when it could not check everything, and whether an operator
// can tell a healthy fleet from a sweep that stopped running.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { dbTest, DB_READY } from '../test/integration';
import { buildUsageEvent } from './contract';
import { sumWindows, windowSizeFor, type ReconcileDeps, type RemoteReader } from './reconcile';
import {
  reconcileSweepOnce, sweepPeriods, reconcileDiagnostics, recordSweep, recordSweepFailure,
  __resetReconcileDiagnosticsForTest, type SweepConfig, type SweepResult,
} from './reconcileSweep';

const DB = process.env.DATABASE_URL || '';
const RUN = DB_READY && !!DB;
const ID = Math.random().toString(36).slice(2, 8);
const ENV = 'rstest';
const org = (n: string) => `org_swp_${ID}_${n}`;

/** A fixed "now" and hours behind it, so nothing in this suite depends on when
 *  it is run. */
const NOW = Date.parse('2026-05-10T12:34:56.000Z');
const hourAt = (hoursBack: number) =>
  new Date(Math.floor(NOW / 3600_000) * 3600_000 - hoursBack * 3600_000).toISOString();

let pg: ReturnType<typeof postgres>;
let ddb: ReturnType<typeof drizzle>;
let remoteByHour = new Map<string, number>();
let remoteCalls = 0;

const remote: RemoteReader = async ({ from }) => {
  remoteCalls++;
  const v = remoteByHour.get(from);
  return v === undefined ? [] : [{ windowStart: from, value: v }];
};

function mkDeps(): ReconcileDeps {
  return {
    db: { execute: (q: any) => ddb.execute(q) as any },
    remote, meterSlug: () => 'platinum_requests_v1', environment: ENV, now: () => NOW,
  };
}

const cfg = (o: Partial<SweepConfig> = {}): SweepConfig => ({
  meter: 'requests', lookbackHours: 3, settlementDelayMs: 60_000, maxOrgs: 50, ...o,
});

async function native(orgId: string, qty: number, hour: string) {
  await pg`INSERT INTO billing_request_watermarks (id, org_id, sandbox_id, user_id, ts,
      unit_price_micros, rows_enabled, quantity, accumulators_enabled, enforced)
    VALUES (${'req_' + ID + '_' + Math.random().toString(36).slice(2, 9)}, ${orgId}, 'sbx', NULL,
      ${hour}::timestamptz, 0, false, ${qty}, false, false)`;
}
async function captured(orgId: string, ref: string, from: number, to: number, hour: string, state = 'delivered') {
  const ev = buildUsageEvent({ meter: 'requests', orgId, sandboxId: 'sbx', userId: null, usageTs: hour,
    quantity: to - from, settlementRef: ref, settlementFrom: from, settlementTo: to, environment: ENV });
  await pg`INSERT INTO billing_usage_outbox (id, schema_version, meter, org_id, sandbox_id, user_id,
      usage_ts, quantity, unit, settlement_ref, settlement_from, settlement_to, payload, state)
    VALUES (${ev.id}, 1, 'requests', ${orgId}, 'sbx', NULL, ${hour}::timestamptz, ${to - from}, 'request',
      ${ref}, ${from}, ${to}, ${JSON.stringify(ev)}::jsonb, ${state})`;
}
async function rollup(orgId: string, qty: number, events: number, hour: string) {
  await pg`INSERT INTO billing_usage_export_rollup
      (org_id, meter, usage_ts, delivered_quantity, delivered_events, first_delivered_at, last_delivered_at)
    VALUES (${orgId}, 'requests', ${hour}::timestamptz, ${qty}, ${events}, now(), now())`;
}
async function gap(orgId: string, qty: number, hour: string) {
  await pg`INSERT INTO billing_usage_export_gaps (org_id, meter, usage_ts, shed_quantity, shed_settlements, reason)
    VALUES (${orgId}, 'requests', ${hour}::timestamptz, ${qty}, 1, 'backlog_ceiling')`;
}

beforeAll(async () => { if (RUN) { pg = postgres(DB, { max: 3, onnotice() {} }); ddb = drizzle(pg); } });
// Every case seeds its own hours, and the sweep reads EVERY organization with
// usage in the window -- so one case's fixture would silently become another's
// extra comparison. Wiped per test rather than per file.
beforeEach(async () => {
  remoteByHour = new Map(); remoteCalls = 0; __resetReconcileDiagnosticsForTest();
  if (!RUN) return;
  const like = `org_swp_${ID}%`;
  await pg`DELETE FROM billing_usage_outbox WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_usage_export_gaps WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_usage_export_rollup WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_request_watermarks WHERE org_id LIKE ${like}`;
});
afterAll(async () => {
  if (!RUN) return;
  const like = `org_swp_${ID}%`;
  await pg`DELETE FROM billing_usage_outbox WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_usage_export_gaps WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_usage_export_rollup WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_request_watermarks WHERE org_id LIKE ${like}`;
  await pg.end();
});

// ── period selection ───────────────────────────────────────────────────────

describe('sweepPeriods', () => {
  test('returns exactly lookbackHours contiguous UTC hours, oldest first, ending before the settlement delay', () => {
    const ps = sweepPeriods(NOW, cfg({ lookbackHours: 3, settlementDelayMs: 60_000 }));
    expect(ps.length).toBe(3);
    expect(ps.map((p) => p.start)).toEqual([hourAt(3), hourAt(2), hourAt(1)]);
    // Contiguous and half-open: one period's end IS the next one's start, so
    // no hour is compared twice and none is skipped.
    for (let i = 1; i < ps.length; i++) expect(ps[i]!.start).toBe(ps[i - 1]!.end);
    // Nothing reaches into the hour that is still filling.
    const newest = Date.parse(ps[ps.length - 1]!.end);
    expect(newest).toBeLessThanOrEqual(NOW - 60_000);
  });

  test('a larger settlement delay moves the whole window further back, it does not shrink it', () => {
    const a = sweepPeriods(NOW, cfg({ settlementDelayMs: 60_000 }));
    const b = sweepPeriods(NOW, cfg({ settlementDelayMs: 3 * 3600_000 + 60_000 }));
    expect(b.length).toBe(a.length);
    expect(Date.parse(b[0]!.start)).toBeLessThan(Date.parse(a[0]!.start));
  });
});

// ── the sweep ──────────────────────────────────────────────────────────────

dbTest('S1: three numbers agreeing over a settled hour is a match, and the aggregator was actually asked', async () => {
  const o = org('match');
  const h = hourAt(2);
  await native(o, 12, h);
  await captured(o, `ref_${ID}_m`, 0, 12, h);
  remoteByHour.set(h, 12);

  const r = await reconcileSweepOnce(mkDeps(), cfg());
  expect(r.totals.match).toBe(1);
  expect(r.totals.mismatch).toBe(0);
  expect(r.comparisons).toBe(1);
  expect(r.coverage).toBe(1);
  expect(r.truncated).toBe(false);
  expect(remoteCalls).toBeGreaterThanOrEqual(1);
});

dbTest('S2: an aggregator that accepted the bytes and dropped the value is a MISMATCH, with the ids named out of band', async () => {
  // The failure the whole integration exists to catch: a 204 means the bytes
  // were taken, not that the value was parsed, aggregated, or is queryable.
  const o = org('drop');
  const h = hourAt(2);
  await native(o, 9, h);
  await captured(o, `ref_${ID}_d`, 0, 9, h);
  remoteByHour.set(h, 0);

  const r = await reconcileSweepOnce(mkDeps(), cfg());
  expect(r.totals.mismatch).toBe(1);
  expect(r.missingEvents).toBeGreaterThan(0);
  // The identifiers are in the SAMPLE, which is a bounded JSON structure
  // behind the admin token -- never in a metric label.
  expect(r.samples.length).toBe(1);
  expect(r.samples[0]!.orgId).toBe(o);
  expect(r.samples[0]!.nativeQuantity).toBe(9);
  expect(r.samples[0]!.remoteQuantity).toBe(0);
  expect(r.samples[0]!.missingIds.length).toBeGreaterThan(0);
});

dbTest('S3: an hour with a coverage gap is a GAP even when every number agrees', async () => {
  const o = org('gap');
  const h = hourAt(2);
  await native(o, 5, h);
  await captured(o, `ref_${ID}_g`, 0, 5, h);
  await gap(o, 3, h);
  remoteByHour.set(h, 5);

  const r = await reconcileSweepOnce(mkDeps(), cfg());
  expect(r.totals.gap).toBe(1);
  expect(r.totals.match).toBe(0);
});

dbTest('S4: undelivered capture is PENDING, not a discrepancy', async () => {
  const o = org('pend');
  const h = hourAt(2);
  await native(o, 7, h);
  await captured(o, `ref_${ID}_p`, 0, 7, h, 'pending');
  remoteByHour.set(h, 0);

  const r = await reconcileSweepOnce(mkDeps(), cfg());
  expect(r.totals.pending).toBe(1);
  expect(r.totals.mismatch).toBe(0);
});

dbTest('S5: a pruned hour still reconciles — the rollup stands in for the rows retention removed', async () => {
  // Without this, retention would manufacture a mismatch in every old period:
  // the captured side is read from the outbox, and the rows are gone.
  const o = org('pruned');
  const h = hourAt(3);
  await native(o, 20, h);
  await rollup(o, 20, 4, h);
  remoteByHour.set(h, 20);

  const r = await reconcileSweepOnce(mkDeps(), cfg());
  expect(r.totals.match).toBe(1);
  expect(r.totals.mismatch).toBe(0);
});

dbTest('S6: hitting the organization ceiling reports reduced coverage rather than claiming parity over a subset', async () => {
  const h = hourAt(2);
  for (const n of ['c1', 'c2', 'c3']) {
    const o = org(n);
    await native(o, 4, h);
    await captured(o, `ref_${ID}_${n}`, 0, 4, h);
    remoteByHour.set(h, 4);
  }

  const r = await reconcileSweepOnce(mkDeps(), cfg({ maxOrgs: 1 }));
  expect(r.truncated).toBe(true);
  expect(r.orgsWithUsage).toBeGreaterThanOrEqual(3);
  expect(r.orgsChecked).toBe(1);
  expect(r.coverage).toBeLessThan(1);
  // And it still reports what it DID check, side by side with the coverage.
  expect(r.comparisons).toBe(1);
});

dbTest('S7: the sweep is bounded by its lookback — an hour older than the window is not examined', async () => {
  const o = org('old');
  const h = hourAt(20);
  await native(o, 11, h);
  await captured(o, `ref_${ID}_o`, 0, 11, h);
  remoteByHour.set(h, 0); // would be a mismatch IF it were checked

  const r = await reconcileSweepOnce(mkDeps(), cfg({ lookbackHours: 3 }));
  expect(r.comparisons).toBe(0);
  expect(r.totals.mismatch).toBe(0);
});

// ── diagnostics ────────────────────────────────────────────────────────────

describe('reconcile diagnostics', () => {
  test('freshness is reported separately from the verdicts, so a stopped sweep cannot read as a healthy fleet', () => {
    __resetReconcileDiagnosticsForTest();
    // Never run: the age is -1, not 0. Zero would read as "just succeeded".
    expect(reconcileDiagnostics(NOW).lastSuccessAgeSec).toBe(-1);
    expect(reconcileDiagnostics(NOW).totals).toEqual({ match: 0, mismatch: 0, gap: 0, pending: 0 });

    const ok: SweepResult = {
      startedAt: new Date(NOW).toISOString(), durationMs: 12, periods: 3, comparisons: 3,
      totals: { match: 3, mismatch: 0, gap: 0, pending: 0 },
      orgsWithUsage: 3, orgsChecked: 3, coverage: 1, truncated: false,
      missingEvents: 0, samples: [], error: null,
    };
    recordSweep(ok, NOW);
    expect(reconcileDiagnostics(NOW).lastSuccessAgeSec).toBe(0);
    expect(reconcileDiagnostics(NOW + 600_000).lastSuccessAgeSec).toBe(600);

    // A FAILED sweep does not refresh the success clock, and does not wipe the
    // last known verdicts: an operator needs both "what did it last see" and
    // "how long ago was that actually true".
    recordSweepFailure('aggregator unreachable', NOW + 600_000);
    const d = reconcileDiagnostics(NOW + 600_000);
    expect(d.lastSuccessAgeSec).toBe(600);
    expect(d.lastError).toBe('aggregator unreachable');
    expect(d.failures).toBe(1);
    expect(d.totals.match).toBe(3);
  });

  test('the totals structure is a closed four-value set', () => {
    __resetReconcileDiagnosticsForTest();
    expect(Object.keys(reconcileDiagnostics(NOW).totals).sort()).toEqual(['gap', 'match', 'mismatch', 'pending']);
  });
});

// ── S8: the remote window must match the period grain ─────────────────────

describe('remote window size', () => {
  test('an hour is asked for in HOUR windows, a month in DAY windows', () => {
    expect(windowSizeFor('2026-05-10T09:00:00.000Z', '2026-05-10T10:00:00.000Z')).toBe('HOUR');
    expect(windowSizeFor('2026-05-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')).toBe('DAY');
    expect(windowSizeFor('2026-05-10T09:00:00.000Z', '2026-05-10T09:01:00.000Z')).toBe('MINUTE');
  });

  test('a DAY window over an hour period sums to ZERO — which is why the size travels with the period', () => {
    // The failure this guards against, stated as arithmetic. Every window is
    // attributed by its own start against a half-open period, so a window that
    // starts before the period simply is not in it. Measured on the rig: an
    // hour whose native, captured and aggregated totals were all 119 220
    // reported remote 0, and would have done so for every hour for ever.
    const dayWindow = [{ windowStart: '2026-05-10T00:00:00.000Z', value: 119220 }];
    expect(sumWindows(dayWindow, '2026-05-10T09:00:00.000Z', '2026-05-10T10:00:00.000Z')).toBe(0);
    const hourWindow = [{ windowStart: '2026-05-10T09:00:00.000Z', value: 119220 }];
    expect(sumWindows(hourWindow, '2026-05-10T09:00:00.000Z', '2026-05-10T10:00:00.000Z')).toBe(119220);
  });
});

dbTest('S8: an hour whose three totals agree reports MATCH, and the reader was asked for HOUR windows', async () => {
  const o = org('hourwin');
  const h = hourAt(2);
  await native(o, 4242, h);
  await captured(o, `ref_${ID}_hw`, 0, 4242, h);
  remoteByHour.set(h, 4242);

  const seen: string[] = [];
  const deps: ReconcileDeps = {
    ...mkDeps(),
    remote: async (args) => { seen.push(String(args.windowSize)); return remote(args); },
  };
  const r = await reconcileSweepOnce(deps, cfg());
  expect(r.totals.match).toBe(1);
  expect(r.totals.mismatch).toBe(0);
  expect(seen).toContain('HOUR');
  expect(seen).not.toContain('DAY');
});
