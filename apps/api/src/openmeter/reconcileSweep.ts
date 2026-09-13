// Scheduling reconciliation, and reporting it without leaking the customer list.
//
// `reconcilePeriod` and `reconcileAll` were reachable only from each other and
// from tests: nothing in the running control plane ever called them. That made
// the integration's only proof of correctness a thing an engineer could run by
// hand, which is the same as not having it -- a 204 from the aggregator means
// the bytes were accepted, not that the value was parsed, not that it was
// aggregated, and not that it can be queried. An event whose value the
// aggregator cannot parse is accepted with a 204 and dropped during
// aggregation. Nothing but a comparison would ever notice.
//
// ── WHAT IS BOUNDED, AND WHY EACH BOUND EXISTS ─────────────────────────────
//
//   periods   lookback hours. One sweep re-checks a fixed recent window rather
//             than all of history, and a period keeps being re-checked until it
//             stops being `pending`, so late delivery resolves on its own.
//   orgs      per period. A sweep issues one native query and one aggregator
//             query per organization; without a ceiling the cost of the sweep
//             is the size of the customer base times the lookback.
//   delay     how far behind now comparison starts. Ingest acceptance and query
//             visibility are different events; comparing a window that is still
//             filling reports lag as loss.
//
// A sweep that hits the org ceiling reports REDUCED COVERAGE rather than
// silently comparing a subset and calling the result parity.
//
// ── FIXED CARDINALITY ──────────────────────────────────────────────────────
//
// Everything exported for metrics is a fleet total or a status count from a
// four-value closed set. No organization, user, sandbox, period or event id
// ever becomes a label: a per-tenant label set is unbounded cardinality and
// publishes the customer list into the metrics backend. The identifiers an
// operator needs in order to act on a mismatch live in `diagnostics.samples`,
// which is a bounded JSON structure behind the admin token, and in the log line
// the sweep writes -- not in a gauge.

import { cfgBool, cfgNumber, K } from '../config';
import { WIRED_METERS, type UsageMeter } from './contract';
import { reconcilePeriod, orgsWithUsage, type ParityStatus, type PeriodParity, type ReconcileDeps } from './reconcile';

/** Identifiers per mismatch kept for an operator, and mismatches kept per run.
 *  Bounded so a fleet-wide discrepancy reports a sample rather than a dump. */
const SAMPLE_MISMATCHES = 20;
const SAMPLE_IDS = 10;

export type MismatchSample = {
  orgId: string; meter: UsageMeter; periodStart: string;
  nativeQuantity: number; capturedQuantity: number; remoteQuantity: number;
  missingIds: string[];
};

export type SweepResult = {
  startedAt: string;
  durationMs: number;
  /** UTC hours compared in this run. */
  periods: number;
  /** (organization, period) comparisons actually performed. */
  comparisons: number;
  totals: Record<ParityStatus, number>;
  /** Organizations with native usage in the window, and how many were reached.
   *  Equal unless a ceiling truncated the sweep. */
  orgsWithUsage: number;
  orgsChecked: number;
  /** orgsChecked / orgsWithUsage, 1 when there was nothing to check. */
  coverage: number;
  /** True when a ceiling stopped the sweep short. Coverage is then a fact
   *  about the sweep, not about the fleet. */
  truncated: boolean;
  /** Delivered rows in mismatching periods the aggregator cannot account for. */
  missingEvents: number;
  samples: MismatchSample[];
  error: string | null;
};

export type SweepConfig = {
  meter: UsageMeter;
  lookbackHours: number;
  settlementDelayMs: number;
  maxOrgs: number;
};

/** Read the sweep's bounds from configuration. */
export function sweepConfig(meter: UsageMeter = 'requests'): SweepConfig {
  return {
    meter,
    lookbackHours: Math.max(1, Math.round(cfgNumber(K.USAGE_EXPORT_RECONCILE_LOOKBACK_HOURS))),
    settlementDelayMs: Math.max(0, Math.round(cfgNumber(K.USAGE_EXPORT_RECONCILE_SETTLEMENT_DELAY_MINUTES))) * 60_000,
    maxOrgs: Math.max(1, Math.round(cfgNumber(K.USAGE_EXPORT_RECONCILE_MAX_ORGS))),
  };
}

const HOUR_MS = 3600_000;
const floorHour = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;

/** The UTC hours one sweep compares, oldest first.
 *
 * Periods are UTC hours because `usage_ts` is a UTC hour: capture stamps the
 * hour the usage was consumed in, so an hour is the finest grain at which
 * native and captured quantities are even comparable, and any coarser grain
 * would hide an hour-sized discrepancy inside a day-sized total. */
export function sweepPeriods(nowMs: number, cfg: SweepConfig): Array<{ start: string; end: string }> {
  const newestEnd = floorHour(nowMs - cfg.settlementDelayMs);
  const out: Array<{ start: string; end: string }> = [];
  for (let k = cfg.lookbackHours; k >= 1; k--) {
    const start = newestEnd - k * HOUR_MS;
    if (start < 0) continue;
    out.push({ start: new Date(start).toISOString(), end: new Date(start + HOUR_MS).toISOString() });
  }
  return out;
}

/** One bounded sweep. Read-only: it writes no usage, no price, no credit and
 *  no enforcement state, and a failure here can only make the sweep report
 *  nothing -- never make native billing behave differently. */
export async function reconcileSweepOnce(deps: ReconcileDeps, cfg: SweepConfig): Promise<SweepResult> {
  const started = deps.now();
  const res: SweepResult = {
    startedAt: new Date(started).toISOString(), durationMs: 0,
    periods: 0, comparisons: 0,
    totals: { match: 0, mismatch: 0, gap: 0, pending: 0 },
    orgsWithUsage: 0, orgsChecked: 0, coverage: 1, truncated: false,
    missingEvents: 0, samples: [], error: null,
  };
  // The sweep's own watermark is the operator's settlement delay, so a period
  // the scheduler considers comparable is a period `reconcilePeriod` also
  // considers comparable. Two different answers to "is this settled" would make
  // every newest period report `pending` for ever.
  const scoped: ReconcileDeps = { ...deps, watermarkMs: cfg.settlementDelayMs };

  const periods = sweepPeriods(started, cfg);
  res.periods = periods.length;
  let seen = 0, checked = 0;

  for (const p of periods) {
    const orgs = await orgsWithUsage(scoped, p.start, p.end);
    seen += orgs.length;
    const take = orgs.slice(0, cfg.maxOrgs);
    if (take.length < orgs.length) res.truncated = true;
    checked += take.length;
    for (const orgId of take) {
      const parity: PeriodParity = await reconcilePeriod(scoped, orgId, cfg.meter, p.start, p.end);
      res.comparisons++;
      res.totals[parity.status]++;
      if (parity.status === 'mismatch') {
        res.missingEvents += parity.missingIds?.length ?? 0;
        if (res.samples.length < SAMPLE_MISMATCHES) {
          res.samples.push({
            orgId: parity.orgId, meter: parity.meter, periodStart: parity.periodStart,
            nativeQuantity: parity.nativeQuantity, capturedQuantity: parity.capturedQuantity,
            remoteQuantity: parity.remoteQuantity,
            missingIds: (parity.missingIds ?? []).slice(0, SAMPLE_IDS),
          });
        }
      }
    }
  }

  res.orgsWithUsage = seen;
  res.orgsChecked = checked;
  res.coverage = seen === 0 ? 1 : checked / seen;
  res.durationMs = deps.now() - started;
  return res;
}

// ── diagnostics ───────────────────────────────────────────────────────────
// Module state, read by /metrics and by the admin surface. Fleet totals only.

export type ReconcileDiagnostics = {
  enabled: boolean;
  running: boolean;
  runs: number;
  failures: number;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  /** Seconds since the last SUCCESSFUL sweep, or -1 when there has never been
   *  one. This is the freshness signal: a sweep that has stopped running looks
   *  exactly like a fleet with no mismatches if only the status counts are
   *  watched. */
  lastSuccessAgeSec: number;
  lastDurationMs: number;
  totals: Record<ParityStatus, number>;
  comparisons: number;
  coverage: number;
  truncated: boolean;
  missingEvents: number;
  lastError: string | null;
  samples: MismatchSample[];
};

let runs = 0, failures = 0, running = false;
let lastRunAt: number | null = null, lastSuccessAt: number | null = null, lastDurationMs = 0;
let lastTotals: Record<ParityStatus, number> = { match: 0, mismatch: 0, gap: 0, pending: 0 };
let lastComparisons = 0, lastCoverage = 1, lastTruncated = false, lastMissing = 0;
let lastError: string | null = null;
let lastSamples: MismatchSample[] = [];

export function recordSweep(r: SweepResult, at: number = Date.now()): void {
  runs++;
  lastRunAt = at;
  lastDurationMs = r.durationMs;
  if (r.error) { failures++; lastError = r.error; return; }
  lastSuccessAt = at;
  lastTotals = r.totals;
  lastComparisons = r.comparisons;
  lastCoverage = r.coverage;
  lastTruncated = r.truncated;
  lastMissing = r.missingEvents;
  lastSamples = r.samples;
  lastError = null;
}

export function recordSweepFailure(message: string, at: number = Date.now()): void {
  runs++; failures++; lastRunAt = at; lastError = message.slice(0, 300);
}

export function setSweepRunning(v: boolean): void { running = v; }

export function reconcileDiagnostics(now: number = Date.now()): ReconcileDiagnostics {
  return {
    enabled: cfgBool(K.USAGE_EXPORT_RECONCILE_ENABLED),
    running,
    runs, failures,
    lastRunAt: lastRunAt === null ? null : new Date(lastRunAt).toISOString(),
    lastSuccessAt: lastSuccessAt === null ? null : new Date(lastSuccessAt).toISOString(),
    lastSuccessAgeSec: lastSuccessAt === null ? -1 : Math.max(0, Math.round((now - lastSuccessAt) / 1000)),
    lastDurationMs,
    totals: { ...lastTotals },
    comparisons: lastComparisons,
    coverage: lastCoverage,
    truncated: lastTruncated,
    missingEvents: lastMissing,
    lastError,
    samples: lastSamples,
  };
}

export function __resetReconcileDiagnosticsForTest(): void {
  runs = 0; failures = 0; running = false;
  lastRunAt = null; lastSuccessAt = null; lastDurationMs = 0;
  lastTotals = { match: 0, mismatch: 0, gap: 0, pending: 0 };
  lastComparisons = 0; lastCoverage = 1; lastTruncated = false; lastMissing = 0;
  lastError = null; lastSamples = [];
}

/** The meters a sweep may be asked about. Declaring a meter is not the same as
 *  measuring one; a sweep over an unwired meter would compare zero to zero and
 *  report a match nobody earned. */
export const SWEEPABLE_METERS = WIRED_METERS;
