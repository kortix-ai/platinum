// Process wiring for shadow usage export: the backlog sampler, the delivery
// loop, reconciliation, retention, and shutdown.
//
// Nothing in here participates in serving traffic. If none of it starts, native
// billing is unaffected and the only consequence is that captured rows wait.
//
// ── WHAT RUNS WHERE, AND WHY THE SPLIT IS LOAD-BEARING ─────────────────────
//
//   startBacklogSampler   EVERY process. Not leader-gated.
//   startUsageExport      leader only: delivery, reconciliation, retention.
//
// The sampler used to live inside the leader-gated loop, and that made the
// backlog ceiling a property of one process rather than of the fleet. The
// ceiling is what stops the outbox growing without bound, and it is enforced in
// `captureMode()` from module memory fed by this sampler -- so on every follower
// the estimate stayed null, `shedding` stayed false, and the ceiling did not
// exist. During a blue-green swap that is both halves of the fleet; after a
// leader change it is the process that just lost the lease, for the rest of its
// life. Sampling in every process removes the handover entirely: nothing has to
// be published, nothing can go stale because someone else died, and a leader
// change is not a special case because no process depends on another's opinion.
//
// The cost of that is N bounded index probes per sample interval instead of one.
// See `sampleBacklogDetailed`: the probe stops at the operator's own ceiling and
// reads a partial index over undelivered rows only, so it does not grow with
// delivered history.
//
// Delivery, reconciliation and retention stay leader-gated because duplicating
// them is wasted work rather than incorrect work: claims are lease-based and
// acknowledgements are conditional, reconciliation is read-only, and the pruner
// claims with SKIP LOCKED.

import { cfgBool, cfgNumber, K } from '../config';
import { exportTick, sampleBacklogDetailed, type ExporterDeps, type TickResult } from './exporter';
import { backlogPending, backlogSampleAgeMs, backlogShedding } from './capture';
import { httpRemoteReader, type ReconcileDeps } from './reconcile';
import { USAGE_CONTRACT_VERSION, WIRED_METERS, type UsageMeter } from './contract';
import {
  reconcileDiagnostics, reconcileSweepOnce, recordSweep, recordSweepFailure,
  setSweepRunning, sweepConfig,
} from './reconcileSweep';
import { pruneDelivered, retentionLag, type RetentionDeps } from './retention';

// Ops-only, boot-time knobs. The endpoint is not a DB flag because pointing a
// fleet at a new aggregator mid-flight would split one period across two
// destinations. The token is env-only and never a config row: it is a secret,
// and config rows are readable from the admin surface.
const ENDPOINT = () => process.env.PT_USAGE_EXPORT_URL || null;
const TOKEN = () => process.env.PT_USAGE_EXPORT_TOKEN || null;
// Must match the aggregator's deployed dedup expiration. Read from config
// rather than hardcoded, because it is a correctness bound: it decides when a
// resend stops being idempotent.
const DEDUP_WINDOW_MS = () => Math.max(0, Number(process.env.PT_USAGE_EXPORT_DEDUP_WINDOW_HOURS || 768)) * 3600_000;

const TICK_MS = 2_000;
/** The cadence of a pruner that is KEEPING UP. Retention removes history and
 *  nothing goes wrong if a drained run comes back an hour later.
 *
 * It is not the cadence of a pruner that is behind, and that distinction is the
 * defect this replaced: one hour multiplied by one bounded run is a ceiling on
 * rows removed per hour, and a ceiling below the ingest rate makes retention
 * decorative. A run that stops with work left is rescheduled at the busy
 * interval instead, so the ceiling becomes the drain rate rather than the
 * schedule. */
const PRUNE_IDLE_INTERVAL_MS = 3600_000;

/** The aggregator's meter slug for a Platinum meter. The version is in the slug
 *  as well as in the event type, so a change in value semantics becomes a new
 *  meter rather than a silent reinterpretation of history under the old one. */
export const meterSlug = (meter: UsageMeter) => `platinum_${meter}_v${USAGE_CONTRACT_VERSION}`;

let started = false;
let samplerStarted = false;
let stopping = false;
let inFlight: Promise<unknown> | null = null;

/** Fleet-wide gauges only. Never labelled by organization, user, sandbox or
 *  tenant: a per-tenant label set on a metric is unbounded cardinality and
 *  leaks the customer list into the metrics backend. */
const gauges = {
  pending: 0, pendingCapped: false, quarantined: 0, quarantineCapped: false,
  oldestPendingSec: 0, sampleMs: 0, samples: 0, sampleErrors: 0,
  delivered: 0, deferred: 0, quarantinedTotal: 0, requests: 0, splits: 0,
  rounds: 0, throttledMs: 0, drained: true, ticks: 0, tickErrors: 0,
  pruned: 0, rolled: 0, pruneErrors: 0, lastPruneAt: 0,
  pruneRuns: 0, pruneBudgetHits: 0, pruneSlowBatches: 0, pruneRunMs: 0,
  pruneDrained: true, retentionLagSec: 0, oldestDeliveredAgeSec: 0,
  retentionEnabled: false, retentionProbeAt: 0,
};

/** Everything an operator needs about this process's shadow export, in one
 *  read and with no query. Fixed keys, fixed cardinality. */
export function usageExportDiagnostics(now: number = Date.now()) {
  const ageMs = backlogSampleAgeMs(now);
  return {
    // Running state, per process. `exporterRunning` is false on a follower and
    // that is correct; `samplerRunning` false anywhere is a defect, because the
    // ceiling stops applying in that process.
    exporterRunning: started && !stopping,
    samplerRunning: samplerStarted && !stopping,
    stopping,
    captureEnabled: cfgBool(K.USAGE_EXPORT_CAPTURE_ENABLED),
    deliveryEnabled: cfgBool(K.USAGE_EXPORT_DELIVERY_ENABLED),
    endpointConfigured: ENDPOINT() !== null,
    meters: WIRED_METERS,

    // Backlog, as THIS process last measured it.
    pending: gauges.pending,
    /** True when `pending` is a floor: the probe stopped at its bound. */
    pendingCapped: gauges.pendingCapped,
    oldestPendingSec: gauges.oldestPendingSec,
    quarantined: gauges.quarantined,
    quarantineCapped: gauges.quarantineCapped,
    shedding: backlogShedding(),
    ceiling: Math.max(0, Math.round(cfgNumber(K.USAGE_EXPORT_MAX_BACKLOG))),
    /** Age of this process's own backlog sample. -1 when it has never taken
     *  one, which is the state in which the ceiling is not being enforced. */
    backlogSampleAgeSec: ageMs === null ? -1 : Math.round(ageMs / 1000),
    backlogSampleMs: gauges.sampleMs,
    backlogSamples: gauges.samples,
    backlogSampleErrors: gauges.sampleErrors,
    backlogEstimate: backlogPending(),

    // Delivery, cumulative since process start.
    delivered: gauges.delivered,
    deferred: gauges.deferred,
    quarantinedTotal: gauges.quarantinedTotal,
    httpRequests: gauges.requests,
    splits: gauges.splits,
    rounds: gauges.rounds,
    ticks: gauges.ticks,
    tickErrors: gauges.tickErrors,
    throttledMs: gauges.throttledMs,
    /** False when the last tick stopped on its budget rather than on an empty
     *  queue -- the signal that delivery is not keeping up. */
    drained: gauges.drained,

    // Retention. `retentionLagSec` is the one an operator should page on: it
    // is how much history sits behind the cutoff that nothing has removed, and
    // it is 0 for a pruner that is keeping up regardless of how much it prunes.
    pruned: gauges.pruned,
    rolled: gauges.rolled,
    pruneErrors: gauges.pruneErrors,
    lastPruneAgeSec: gauges.lastPruneAt === 0 ? -1 : Math.round((now - gauges.lastPruneAt) / 1000),
    pruneRuns: gauges.pruneRuns,
    /** Runs that stopped on their budget with eligible history remaining. */
    pruneBudgetHits: gauges.pruneBudgetHits,
    pruneSlowBatches: gauges.pruneSlowBatches,
    pruneRunMs: gauges.pruneRunMs,
    /** False when the last run stopped on its budget -- the same meaning
     *  `drained` has for delivery. */
    pruneDrained: gauges.pruneDrained,
    retentionEnabled: gauges.retentionEnabled,
    retentionLagSec: gauges.retentionLagSec,
    /** Age of the oldest delivered row. Meaningful with retention DISABLED
     *  too, where it is the age of an outbox nothing prunes. */
    oldestDeliveredAgeSec: gauges.oldestDeliveredAgeSec,
    retentionProbeAgeSec: gauges.retentionProbeAt === 0 ? -1 : Math.round((now - gauges.retentionProbeAt) / 1000),

    // Reconciliation.
    reconcile: reconcileDiagnostics(now),
  };
}

export function makeDeps(db: ExporterDeps['db']): ExporterDeps {
  return { db, endpoint: ENDPOINT, token: TOKEN, now: () => Date.now(), fetch,
    dedupWindowMs: DEDUP_WINDOW_MS };
}

export function makeReconcileDeps(db: ExporterDeps['db']): ReconcileDeps | null {
  const endpoint = ENDPOINT();
  if (!endpoint) return null;
  return {
    db, remote: httpRemoteReader(endpoint, TOKEN(), fetch), meterSlug,
    environment: process.env.PT_ENV || process.env.NODE_ENV || 'dev',
    now: () => Date.now(),
  };
}

async function refreshGauges(deps: ExporterDeps): Promise<void> {
  const s = await sampleBacklogDetailed(deps);
  gauges.pending = s.pending;
  gauges.pendingCapped = s.capped;
  gauges.quarantined = s.quarantined;
  gauges.quarantineCapped = s.quarantineCapped;
  gauges.oldestPendingSec = s.oldestPendingSec;
  gauges.sampleMs = s.sampleMs;
  gauges.samples++;
}

/** THE CEILING'S SAMPLER. Starts in every process, leader or not.
 *
 * Runs whenever capture is on, independently of delivery: the ceiling is what
 * protects the settlement transaction, and pausing delivery is exactly when the
 * backlog grows. Idempotent, following the house singleton-start pattern. */
export function startBacklogSampler(db: ExporterDeps['db']): void {
  if (samplerStarted) return;
  samplerStarted = true;
  const deps = makeDeps(db);
  (async () => {
    // Jitter the first sample so a fleet restarted together does not probe
    // together for ever.
    await Bun.sleep(Math.floor(Math.random() * 2_000));
    while (!stopping) {
      const everySec = Math.max(1, Math.round(cfgNumber(K.USAGE_EXPORT_BACKLOG_SAMPLE_SECONDS)));
      try {
        if (cfgBool(K.USAGE_EXPORT_CAPTURE_ENABLED)) await refreshGauges(deps);
      } catch (e: any) {
        gauges.sampleErrors++;
        console.warn(`[usage-export] backlog sample err: ${e?.message}`);
      }
      await Bun.sleep(everySec * 1000);
    }
  })();
}

/** Start the delivery loop, and with it the leader-only reconciliation and
 *  retention schedules. Idempotent. */
export function startUsageExport(db: ExporterDeps['db'], owner: string): void {
  if (started) return;
  started = true;
  const deps = makeDeps(db);
  console.log('[usage-export] starting (tick=' + TICK_MS + 'ms)');

  (async () => {
    let throttledUntil = 0;
    while (!stopping) {
      try {
        const now = Date.now();
        if (now >= throttledUntil) {
          const work = exportTick(deps, owner);
          inFlight = work;
          const r: TickResult = await work;
          inFlight = null;
          gauges.ticks++;
          gauges.delivered += r.delivered;
          gauges.quarantinedTotal += r.quarantined;
          gauges.requests += r.requests;
          gauges.splits += r.splits;
          gauges.rounds += r.rounds;
          gauges.deferred = r.deferred;
          gauges.drained = r.drained;
          // A throttle applies to the whole exporter, not to the rows: the
          // aggregator asked us to slow down, which is not any row's fault.
          if (r.throttledMs > 0) { gauges.throttledMs = r.throttledMs; throttledUntil = Date.now() + r.throttledMs; }
        }
      } catch (e: any) {
        inFlight = null;
        gauges.tickErrors++;
        console.warn(`[usage-export] tick err: ${e?.message}`);
      }
      await Bun.sleep(TICK_MS);
    }
    console.log('[usage-export] stopped');
  })();

  startReconcileLoop(db);
  startRetentionLoop(db);
}

/** Reconciliation, on the leader, bounded, and only while its own flag is on.
 *
 * The interval is re-read each pass rather than captured at start, so an
 * operator can slow a sweep that is costing too much without a restart. */
function startReconcileLoop(db: ExporterDeps['db']): void {
  (async () => {
    // Offset from the delivery loop so a sweep does not start in the same
    // instant as a drain on a freshly started process.
    await Bun.sleep(5_000 + Math.floor(Math.random() * 5_000));
    let nextAt = 0;
    while (!stopping) {
      const everyMin = Math.max(1, Math.round(cfgNumber(K.USAGE_EXPORT_RECONCILE_INTERVAL_MINUTES)));
      const now = Date.now();
      if (cfgBool(K.USAGE_EXPORT_RECONCILE_ENABLED) && now >= nextAt) {
        nextAt = now + everyMin * 60_000;
        const deps = makeReconcileDeps(db);
        if (!deps) {
          recordSweepFailure('no aggregator endpoint configured');
        } else {
          setSweepRunning(true);
          try {
            for (const meter of WIRED_METERS) {
              const r = await reconcileSweepOnce(deps, sweepConfig(meter));
              recordSweep(r);
              // The identifiers live here and in the admin JSON, never in a
              // metric label.
              console.log(`[usage-export] reconcile meter=${meter} periods=${r.periods}`
                + ` match=${r.totals.match} mismatch=${r.totals.mismatch} gap=${r.totals.gap}`
                + ` pending=${r.totals.pending} coverage=${r.coverage.toFixed(3)}`
                + ` missing=${r.missingEvents} ms=${r.durationMs}`
                + (r.samples.length ? ` first_mismatch=${r.samples[0]!.orgId}@${r.samples[0]!.periodStart}` : ''));
            }
          } catch (e: any) {
            recordSweepFailure(String(e?.message ?? e));
            console.warn(`[usage-export] reconcile err: ${e?.message}`);
          } finally { setSweepRunning(false); }
        }
      }
      await Bun.sleep(10_000);
    }
  })();
}

/** Retention, on the leader, and a no-op until an operator sets a retention.
 *
 * The loop measures its own lag every pass, INCLUDING the passes where
 * retention is disabled and it deletes nothing. That is deliberate: with
 * retention off the outbox grows for ever, and the age of its oldest delivered
 * row is the only number that shows it. A gauge that only exists once the
 * feature is switched on cannot warn anyone that it never was. */
function startRetentionLoop(db: ExporterDeps['db']): void {
  const deps: RetentionDeps = { db, now: () => Date.now(), dedupWindowMs: DEDUP_WINDOW_MS };
  (async () => {
    await Bun.sleep(30_000 + Math.floor(Math.random() * 30_000));
    while (!stopping) {
      let behind = false;
      try {
        // The reconciler's own window is a floor on what may be pruned: a
        // period it still re-checks still needs its rows.
        const lookbackMs = Math.max(1, Math.round(cfgNumber(K.USAGE_EXPORT_RECONCILE_LOOKBACK_HOURS))) * 3600_000;
        if (cfgNumber(K.USAGE_EXPORT_RETENTION_DAYS) > 0) {
          const r = await pruneDelivered(deps, lookbackMs);
          gauges.pruned += r.pruned;
          gauges.rolled += r.rolled;
          gauges.pruneRuns++;
          gauges.pruneRunMs = r.runMs;
          gauges.pruneSlowBatches += r.slowBatches;
          gauges.pruneDrained = r.drained;
          if (!r.drained) gauges.pruneBudgetHits++;
          gauges.lastPruneAt = Date.now();
          behind = !r.drained;
          if (r.pruned > 0) {
            console.log(`[usage-export] retention pruned=${r.pruned} rolled=${r.rolled} batches=${r.batches}`
              + ` ms=${r.runMs} batch=${r.batchAtEnd} drained=${r.drained} cutoff=${r.cutoff}`);
          }
        }
        // One index probe, taken whether or not anything was pruned, so the
        // gauge is never stale in the state that most needs it.
        const lag = await retentionLag(deps, lookbackMs);
        gauges.retentionEnabled = lag.enabled;
        gauges.retentionLagSec = lag.lagSec;
        gauges.oldestDeliveredAgeSec = lag.oldestDeliveredAgeSec;
        gauges.retentionProbeAt = Date.now();
        if (lag.lagSec > Math.max(60, Math.round(cfgNumber(K.USAGE_EXPORT_RETENTION_LAG_ALERT_SECONDS)))) behind = true;
      } catch (e: any) {
        gauges.pruneErrors++;
        console.warn(`[usage-export] retention err: ${e?.message}`);
      }
      // A run that left work behind comes back in seconds. A drained one waits
      // the hour: pruning history has no urgency once there is none to prune.
      const busyMs = Math.max(1, Math.round(cfgNumber(K.USAGE_EXPORT_RETENTION_BUSY_INTERVAL_SECONDS))) * 1000;
      await Bun.sleep(behind ? busyMs : PRUNE_IDLE_INTERVAL_MS);
    }
  })();
}

/** Stop accepting new work and let one in-flight batch finish.
 *
 * A batch abandoned mid-flight is not lost: its lease expires and another
 * worker reclaims it. Draining is about not leaving a lease held for a full
 * TTL after a clean shutdown, not about correctness. */
export async function drainUsageExport(timeoutMs = 5_000): Promise<void> {
  if (!started && !samplerStarted) return;
  stopping = true;
  if (inFlight) await Promise.race([inFlight, Bun.sleep(timeoutMs)]);
}

export function __resetRuntimeForTest(): void {
  started = false; samplerStarted = false; stopping = false; inFlight = null;
  for (const k of Object.keys(gauges) as Array<keyof typeof gauges>) {
    (gauges as any)[k] = typeof gauges[k] === 'boolean' ? (k === 'drained') : 0;
  }
}
