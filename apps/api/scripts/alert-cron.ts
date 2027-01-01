// Custom domain alerts for Platinum — the checks no off-the-shelf tool can
// write, because they need to know what a "stuck sandbox" or a "silent host" is.
//
// Runs on the control-plane host on a systemd timer (see
// infra/systemd/platinum-alert-cron.*). Each run queries Postgres for a small
// set of high-signal anomalies and, if any threshold is breached, POSTs a
// summary to PT_ALERT_WEBHOOK_URL (a Better Stack incident webhook or a Slack
// webhook — the body carries both a `text` and a structured `alerts` array).
//
// Idempotent and cheap: indexed count queries, no writes. No webhook set → it
// prints the findings and exits 0, so an operator can dry-run it by hand.
//
// The checks are deliberately the ones backed by RELIABLE timestamps, so they
// don't cry wolf:
//   - stuck_provisioning : created_at is exactly the state-entry time here.
//   - host_silent        : last_heartbeat is authoritative.
//   - queue_backlog      : a pending command older than N min isn't being picked.
//   - failed_commands    : finished_at bounds a recent failure burst.
//   - host_disk          : allocation vs capacity, a capacity early-warning.
//   - cp_root_disk       : THIS control-plane node's own root filesystem (statfs,
//                          no DB), so it pages even when the database is down.

import os from 'node:os';
import { statfsSync } from 'node:fs';
import postgres from 'postgres';
import { initObservability, captureMessage, observabilityEnabled, flushSentry, unfiltered } from '../src/observability';
import { HOST_HEALTH_KINDS } from '../src/hostHealthKinds';
import { SAMPLE_CEILING } from '../src/billingSamplerCounters';
import { ARCHIVED_SETTLE_SECS } from '../src/billingMeter';
import { BACKUP_ELIGIBLE_RUNTIMES } from '../src/runtimes';
import { inferenceVendorCheck } from '../src/inferenceVendorHealth';
import { sharedfsHealthCheck } from '../src/sharedfsHealth';
import { volApiHealthCheck, type VolApiLimits } from '../src/vol/volApiStats';
import { globalReplicationCheck } from '../src/replicationAlert';
import { globalDbCheck } from '../src/globalDbAlert';
import { dbCapacityCheck, parseDbVcpus, PRODUCTION_DB_VCPUS } from '../src/dbCapacityAlert';
import { controlPlaneDbConnections } from '../src/db/poolSize';

export type Severity = 'critical' | 'warning';

/** rootDisk.ts THAW_NOISE_BYTES, restated: this script imports nothing that opens a database pool. */
export const VOL_THAW_NOISE_BYTES = 8192;

export interface Alert {
  key: string;
  severity: Severity;
  message: string;
  count: number;
  /** Opt-in, bounded probe context; kept out of the grouping message. */
  evidence?: GuestProbeEvidence[];
  /** Opt-in aggregate refusal classes; no identities or arbitrary audit text. */
  denialEvidence?: DenialEvidence[];
}

export interface DenialEvidence {
  category: 'no_capacity' | 'denied' | 'rejected' | 'exhausted' | 'limit';
  status: 'error' | 'denied';
  resource: 'cpu' | 'ram' | 'disk' | 'gpu' | 'volume_hosts' | 'hosts_unavailable' | 'other';
  pool: 'general' | 'dedicated';
  fallback: 'any' | 'none' | 'unspecified';
  count: number;
}

export interface GuestProbeEvidence {
  sandboxId: string;
  hostId: string | null;
  misses: number;
  sampleAt: string;
  unreadySince: string | null;
}

export interface Config {
  stuckProvisioningMin: number;
  stuckStoppingMin: number;
  hostSilentMin: number;
  queueBacklogMin: number;
  failedWindowMin: number;
  failedCountThreshold: number;
  diskFullPct: number;
  recurringFailureCount: number;
  denialWindowMin: number;
  denialCountThreshold: number;
  ramAllocRatio: number;
  /** The box the fleet-capacity check counts in: a new PTXP box (ptxp-api spec::DEFAULT_SIZE). */
  boxCpu: number;
  boxRamMb: number;
  boxDiskGb: number;
  fleetSlotsWarn: number;
  fleetSlotsCrit: number;
  fleetBreachTicks: number;
  fleetCheckEnabled: boolean;
  buildWindowMin: number;
  buildFailThreshold: number;
  /** % of the sampler's per-cycle scan budget at which to warn / page. */
  billingCeilingWarnPct: number;
  billingCeilingCritPct: number;
  /** Seconds of unsettled watermark age at which to warn / page. */
  billingUnsettledWarnSec: number;
  // Control-plane connections (its own pools, not alert-cron, the wake listener
  // or the edges) at which db_conn_leak pages. Derived from the CP's full pool
  // budget, because the number is an architecture fact, not a constant:
  // 2026-09-17 PT_DB_POOL_MAX went 8 → 16 and a fixed 34 paged on the very next
  // blue-green swap (35 held, all healthy). It happened again by 2026-12 when
  // thirteen dedicated clients (sweep, status, billing, catalog, live relay, …)
  // grew one colour from 16 to 46 connections while the threshold still counted
  // request + control only. Healthy steady state is up to one colour's full
  // budget, a swap doubles it, and one leaked colour on top is a third — so
  // 2×controlPlaneDbConnections() + 2.
  dbConnLeakAt: number;
  /** vCPUs of the database each label names (src/dbCapacityAlert.ts): production's own, then PT_ALERT_DB_VCPUS. A database with none gets no db_busy. */
  dbVcpus: Record<string, number>;
  billingUnsettledCritSec: number;
  /** Seconds since the spend-limit evaluator last swept, at which to page. */
  spendGateStaleSec: number;
  usageExportLagSec: number;
  usageExportNoRetentionDays: number;
  usageExportDedupHours: number;
  /** Volumes v1: minutes a mount may stay unflushed, a merge job wait, and hours without a completed block sweep. */
  volUnflushedMin: number;
  volMergeBacklogMin: number;
  volSweepStaleHours: number;
  casSweepStaleHours: number;
  /** A running guest at or past this % of its own disk for guestDiskFullMin pages guest_disk_full. */
  guestDiskFullPct: number;
  guestDiskFullMin: number;
  /** vol_live_save_stalled: minutes a live single-writer mount may carry an error, and may hold volSaveStalledBytes, without a commit. */
  volSaveErrorMin: number;
  volSaveStalledMin: number;
  volSaveStalledBytes: number;
  /** guest_unreachable: consecutive missed 30 s agent probes (3 = over 60 s). */
  guestUnreachableMisses: number;
  /** Production only like the fleet and inference checks: dev/staging test boxes sit wedged and page every hour. */
  guestUnreachableCheckEnabled: boolean;
  /** vol_rpo_breach: the bounded RPO (vol.rpo_target_s, M0); warn past it, page past volRpoPageX times it. */
  volRpoTargetS: number;
  volRpoPageX: number;
  /** Inference vendors (src/inferenceVendorHealth.ts): production only, like the fleet check. */
  inferenceCheckEnabled: boolean;
  /** Minutes of inference_requests the refusal and unserved checks read. */
  inferenceWindowMin: number;
  /** Unserved requests for one model in the window at which inference_unserved pages. */
  inferenceUnservedMin: number;
  /** Runners (src/runners): minutes a job may wait queued on a label its org can run. */
  runnerQueueStuckMin: number;
  /** Spawns that failed (not label refusals) in runnerSpawnWindowMin at which runner_spawn_failed warns. */
  runnerSpawnWindowMin: number;
  runnerSpawnFailCount: number;
  /** A runner VM still live this many hours after it was created, or this many minutes after its job completed, is leaked. */
  runnerVmMaxHours: number;
  runnerVmAfterJobMin: number;
  /** Floor on the webhook silence that pages, and the deliveries the last 14 days must hold before silence means anything. */
  runnerWebhookSilentMin: number;
  /** p90 of how long runner jobs waited for a runner over the last runnerQueueP90WindowMin, past which runner_queue_p90 warns. */
  runnerQueueP90Sec: number;
  runnerQueueP90WindowMin: number;
  runnerWebhookMinDeliveries: number;
  /** Production only like the fleet and inference checks: dev/staging runner traffic is test bursts that stop for days. */
  runnerWebhookSilentCheckEnabled: boolean;
  /** Volume S3 API and shared volume file API, as the control planes count them (src/vol/volApiStats.ts). */
  volApi: VolApiLimits;
  /** sharedfs_kv_slow: metad commit latency EWMA and median read-version wait (ms) that warn. */
  sharedfsKvCommitMs: number;
  sharedfsKvGrvMs: number;
  webhookUrl: string;
}


/**
 * Connections at which db_conn_leak pages: two full control-plane colours (a
 * blue-green swap, both maxed out) plus 2. Derived from the real per-colour
 * pool budget in db/poolSize.ts so a new dedicated pool cannot leave the alert
 * behind again.
 */
export function dbConnLeakThreshold(env: Record<string, string | undefined> = process.env): number {
  return 2 * controlPlaneDbConnections(env) + 2;
}

export function readConfig(env: Record<string, string | undefined> = process.env): Config {
  const num = (k: string, d: number) => {
    const v = Number(env[k]);
    // floor: several of these are bound into make_interval(mins => …), whose
    // arg is a Postgres integer — a fractional value (e.g. "2.5") would throw
    // and abort the whole run.
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : d;
  };
  return {
    stuckProvisioningMin: num('PT_ALERT_STUCK_PROVISIONING_MIN', 3),
    stuckStoppingMin:     num('PT_ALERT_STUCK_STOPPING_MIN', 2),
    hostSilentMin:        num('PT_ALERT_HOST_SILENT_MIN', 3),
    queueBacklogMin:      num('PT_ALERT_QUEUE_BACKLOG_MIN', 2),
    failedWindowMin:      num('PT_ALERT_FAILED_WINDOW_MIN', 5),
    failedCountThreshold: num('PT_ALERT_FAILED_COUNT', 5),
    // 85 = the point the host's own emergency reclaim engages
    // (diskPressureHighWaterPct, disk_reclaim.go). 90 was the CORDON point, so
    // the alert arrived after the fleet had already started refusing placement.
    // The ladder below it is 78 (cold-evict low-water) and 80 (auto-archive
    // escalation); 85 is the first rung that means "the gentle paths did not
    // keep up".
    diskFullPct:          num('PT_ALERT_DISK_FULL_PCT', 85),
    // 20/hour of ONE identical error class. Well above routine noise (a handful
    // of transient build retries) and far below the ~14/hour × 48h bleeds that
    // went unseen — those trip it inside the first two hours.
    recurringFailureCount: num('PT_ALERT_RECURRING_FAILURE_COUNT', 20),
    // The cron runs every 2 min; a 10 min window means a short burst is still
    // reported on the next few runs rather than vanishing between ticks.
    denialWindowMin:      num('PT_ALERT_DENIAL_WINDOW_MIN', 10),
    // 1, on purpose. This counts requests a CUSTOMER was refused, so the first
    // one already matters — the 2026-07-27 incident produced exactly two.
    denialCountThreshold: num('PT_ALERT_DENIAL_COUNT', 1),
    // FALLBACK ONLY. This used to be the value, "mirroring"
    // overcommit.ram_alloc_ratio -- and mirrors drift. The API placed at 0.95
    // while this said 0.8, so every host allocated between 302 and 358 GiB
    // looked FULL to the alert and placeable to the scheduler. Measured on prod
    // 2026-09-24: real headroom 6 slots, fleetSlots reported 0, and the page
    // said "add a host NOW" while 51 sandboxes were created that same hour
    // against 3 refusals. The fleetSlots query now reads the live value out of
    // app_config in SQL -- no config-registry import, so the out-of-process
    // constraint that justified the mirror still holds -- and this number is
    // used only when that row is absent.
    ramAllocRatio: Number(env.PT_ALERT_RAM_ALLOC_RATIO ?? 0.8) || 0.8,
    // The SLOT the fleet-capacity check counts in: the box a new PTXP window
    // asks for (16 vCPU, 64 GB, a 100 GB root disk that grows by itself;
    // ptxp-api spec::DEFAULT_SIZE). It used to be a 4 GiB RAM slot, so a fleet
    // with room for forty 4 GiB sandboxes and for no workstation at all (CPU
    // or disk short on every host) read as healthy while every new window got
    // a capacity 503.
    boxCpu:    num('PT_ALERT_BOX_CPU', 16),
    boxRamMb:  num('PT_ALERT_BOX_RAM_MB', 65536),
    boxDiskGb: num('PT_ALERT_BOX_DISK_GB', 100),
    // Fleet-wide placeable-box thresholds, in those boxes. Warning leaves time
    // to add a host (the 1-command install takes ~15 min); critical means the
    // next new window is refused.
    fleetSlotsWarn: num('PT_ALERT_FLEET_SLOTS_WARN', 3),
    fleetSlotsCrit: num('PT_ALERT_FLEET_SLOTS_CRIT', 1),
    // The workload is a create/delete SAWTOOTH (ephemeral sandboxes): headroom
    // legitimately dips for a couple of minutes and recovers (2026-07-29: 35 →
    // 11 → 31 slots inside twenty minutes; the dip paged and was noise). A real
    // exhaustion PERSISTS — 07-28 stayed depleted for hours. Require the breach
    // on this many CONSECUTIVE 2-min cron ticks before the capacity alert
    // fires. userFacingDenials still pages on the FIRST actual refusal, so this
    // persistence gate cannot hide a real outage.
    fleetBreachTicks: num('PT_ALERT_FLEET_BREACH_TICKS', 3),
    // Capacity is a PRODUCTION concern. The dev/staging CPs run this same cron
    // against their toy fleets (two dev hosts packed with test junk read as
    // "0 slots — add a host NOW") and spammed the shared channel with criticals
    // the evening the check shipped. Same env resolution as observability.
    fleetCheckEnabled:
      (env.PT_SENTRY_ENV || env.PT_ENV || env.NODE_ENV || 'dev') === 'production'
      || env.PT_ALERT_FLEET_FORCE === '1',
    // Inference vendors: production only. Kortix (dev and prod) and every
    // customer run on prod; the dev and staging CPs hold test keys or none,
    // which would warn inference_redundancy_lost forever.
    inferenceCheckEnabled:
      (env.PT_SENTRY_ENV || env.PT_ENV || env.NODE_ENV || 'dev') === 'production'
      || env.PT_ALERT_INFERENCE_FORCE === '1',
    // 10 min: five ticks, so one refused request pages within a tick and a
    // vendor that recovered stops paging within ten minutes.
    inferenceWindowMin: num('PT_ALERT_INFERENCE_WINDOW_MIN', 10),
    // 3: one failed request can be a caller's odd payload on the last vendor;
    // three for one model in ten minutes is customers seeing 5xx.
    inferenceUnservedMin: num('PT_ALERT_INFERENCE_UNSERVED_COUNT', 3),
    buildWindowMin: num('PT_ALERT_BUILD_WINDOW_MIN', 30),
    // 1, for the same reason as denials: a failed build is a customer blocked.
    buildFailThreshold: num('PT_ALERT_BUILD_FAIL_COUNT', 1),
    // 80% of the per-cycle scan budget is the point at which adding capacity is
    // still a planning exercise; 100% means the cycle is already stopping early
    // and settlement latency for part of the fleet is now a multiple of 60s.
    // Neither is lost revenue by itself — the watermark advances only to what
    // was billed — which is exactly why this is warn-then-page rather than an
    // immediate critical.
    billingCeilingWarnPct: num('PT_ALERT_BILLING_CEILING_WARN_PCT', 80),
    billingCeilingCritPct: num('PT_ALERT_BILLING_CEILING_CRIT_PCT', 100),
    // MAX_SAMPLE_SECS is 900: a watermark older than that is one a single cycle
    // can no longer settle in full, so the backlog has started to compound.
    // 3600 means it has been compounding for an hour and the drain rate (~15x
    // wall-clock) is no longer keeping up — or nothing is sampling at all.
    billingUnsettledWarnSec: num('PT_ALERT_BILLING_UNSETTLED_WARN_SEC', 900),
    dbConnLeakAt: dbConnLeakThreshold(env),
    // db_busy's denominator. Production's databases are known (dbCapacityAlert.ts PRODUCTION_DB_VCPUS);
    // dev and staging get db_busy only where PT_ALERT_DB_VCPUS names their database.
    dbVcpus: {
      ...((env.PT_SENTRY_ENV || env.PT_ENV || env.NODE_ENV || 'dev') === 'production' ? PRODUCTION_DB_VCPUS : {}),
      ...parseDbVcpus(env.PT_ALERT_DB_VCPUS),
    },
    billingUnsettledCritSec: num('PT_ALERT_BILLING_UNSETTLED_CRIT_SEC', 3600),
    // GATE_MAX_AGE_MS is 10 minutes: past it every cached verdict is discarded
    // and the gate answers "not over limit" for everyone. 15 minutes is one
    // evaluator cycle of slack beyond the point at which enforcement has
    // actually stopped, so the page is a fact rather than a forecast.
    spendGateStaleSec: num('PT_ALERT_SPEND_GATE_STALE_SEC', 900),
    // Six hours of history behind the cutoff. Retention removes rows that are
    // WEEKS old, so a few minutes of lag is the pruner waiting for its next
    // run and means nothing; six hours cannot be explained by the schedule and
    // means the pruner is losing ground. Deliberately not a row count: the row
    // count that matters depends on the ingest rate, and seconds do not.
    usageExportLagSec:    num('PT_ALERT_USAGE_EXPORT_LAG_SEC', 6 * 3600),
    // Retention off, capture on, and the oldest row is a month old. The shipped
    // default is retention OFF, so this is the state a fleet lands in by doing
    // nothing at all -- which is exactly why it has to page rather than wait to
    // be noticed on a disk graph.
    usageExportNoRetentionDays: num('PT_ALERT_USAGE_EXPORT_NO_RETENTION_DAYS', 30),
    // The SAME variable and default the exporter reads
    // (openmeter/runtime.ts, DEDUP_WINDOW_MS). It is a floor on what retention
    // may delete, so an alert measuring against a different window would
    // describe a cutoff nothing enforces.
    usageExportDedupHours: num('PT_USAGE_EXPORT_DEDUP_WINDOW_HOURS', 768),
    volUnflushedMin:      num('PT_ALERT_VOL_UNFLUSHED_MIN', 15),
    volMergeBacklogMin:   num('PT_ALERT_VOL_MERGE_BACKLOG_MIN', 30),
    volSweepStaleHours:   num('PT_ALERT_VOL_SWEEP_STALE_HOURS', 36),
    casSweepStaleHours:   num('PT_ALERT_CAS_SWEEP_STALE_HOURS', 48),
    // 95: past the autogrow line (diskGrow.ts AUTOGROW_AT_PCT, 90), so a box
    // that is here for ten minutes is one autogrow could not help: at its
    // cap, its host out of disk, autogrow off, or a grow that does not land.
    guestDiskFullPct:     num('PT_ALERT_GUEST_DISK_FULL_PCT', 95),
    guestDiskFullMin:     num('PT_ALERT_GUEST_DISK_FULL_MIN', 10),
    // vol_live_save_stalled. A healthy root or work disk saves 10 s after a
    // write and at most every 5 s after that, so ten minutes with over a MiB
    // unsaved is not a slow save, and a quarter of an hour of a commit error
    // is not a blip (vold retries every 30 s at most).
    volSaveErrorMin:      num('PT_ALERT_VOL_SAVE_ERROR_MIN', 15),
    volSaveStalledMin:    num('PT_ALERT_VOL_SAVE_STALLED_MIN', 10),
    volSaveStalledBytes:  num('PT_ALERT_VOL_SAVE_STALLED_BYTES', 1024 * 1024),
    // The host probes every running guest's agent every 30 s and the CP counts
    // consecutive misses (hosts.ts). Three misses: over a minute unreachable.
    guestUnreachableMisses: num('PT_ALERT_GUEST_UNREACHABLE_MISSES', 3),
    // Production only: dev and staging hold wedged test sandboxes nobody stops,
    // so the same two guests paged every hour for weeks (KRTX-6011).
    guestUnreachableCheckEnabled:
      (env.PT_SENTRY_ENV || env.PT_ENV || env.NODE_ENV || 'dev') === 'production'
      || env.PT_ALERT_GUEST_UNREACHABLE_FORCE === '1',
    // M0: the same 60 s as vol.rpo_target_s. Past it the host is already
    // slowing the writer and has cut without the guest; a mount still past
    // it five times over is a commit path that is down, not a burst.
    volRpoTargetS:        num('PT_ALERT_VOL_RPO_TARGET_S', 60),
    volRpoPageX:          num('PT_ALERT_VOL_RPO_PAGE_X', 5),
    // Runners. The controller passes every 10 s and asks GitHub for a JIT
    // config once a job has waited QUEUE_LAG_MS (90 s); a VM boots well inside
    // its START_GRACE_MS (3 min). 15 minutes queued is five times the slowest
    // healthy start: nothing is serving that label.
    runnerQueueStuckMin:  num('PT_ALERT_RUNNER_QUEUE_STUCK_MIN', 15),
    // A failing spawn backs off to one try per 30 s per (org, pool)
    // (SPAWN_COOLDOWN_MAX_MS), so one bad pool for 15 min is up to 30 rows;
    // 5 is a pool failing for over two minutes, or several failing at once.
    runnerSpawnWindowMin: num('PT_ALERT_RUNNER_SPAWN_WINDOW_MIN', 15),
    runnerSpawnFailCount: num('PT_ALERT_RUNNER_SPAWN_FAIL_COUNT', 5),
    // The controller reaps a VM at MAX_VM_MS (12 h) whatever it is doing, and
    // a finished job's VM on its next pass. An hour past the first, and half
    // an hour past the second, is a reap that is not happening.
    runnerVmMaxHours:     num('PT_ALERT_RUNNER_VM_MAX_HOURS', 13),
    runnerVmAfterJobMin:  num('PT_ALERT_RUNNER_VM_AFTER_JOB_MIN', 30),
    // CI traffic is bursty and stops at weekends, so a fixed silence would
    // page every Saturday. The check pages only on a silence longer than any
    // gap in the last 14 days, and never below this floor.
    runnerWebhookSilentMin: num('PT_ALERT_RUNNER_WEBHOOK_SILENT_MIN', 60),
    runnerWebhookMinDeliveries: num('PT_ALERT_RUNNER_WEBHOOK_MIN_DELIVERIES', 20),
    // Production only: dev and staging have enabled repos from test runs but
    // no steady CI traffic, so any quiet day looks like the outage this catches.
    runnerWebhookSilentCheckEnabled:
      (env.PT_SENTRY_ENV || env.PT_ENV || env.NODE_ENV || 'dev') === 'production'
      || env.PT_ALERT_RUNNER_WEBHOOK_SILENT_FORCE === '1',
    // runner_queue_stuck sees a label nothing serves; this sees every job
    // waiting too long while some still start (a slow pool, a cold image).
    // A healthy start is well inside a minute; five is a queue customers feel.
    runnerQueueP90Sec:       num('PT_ALERT_RUNNER_QUEUE_P90_SEC', 300),
    runnerQueueP90WindowMin: num('PT_ALERT_RUNNER_QUEUE_P90_WINDOW_MIN', 15),
    // Volume S3 API and the shared volume file API, from the counters every
    // control plane writes once a minute (src/vol/volApiStats.ts; at most its
    // RING_MIN, 15, minutes). Minimum counts keep a quiet region from paging
    // on two failed calls. 5x a threshold is critical.
    volApi: {
      windowMin:     num('PT_ALERT_VOL_API_WINDOW_MIN', 10),
      s3ErrPct:      num('PT_ALERT_VOL_S3_5XX_PCT', 5),
      s3MinRequests: num('PT_ALERT_VOL_S3_MIN_REQUESTS', 20),
      // small GET/HEAD/PUT (<= 8 MiB): a healthy one answers well inside a second
      s3P95Ms:       num('PT_ALERT_VOL_S3_P95_MS', 2000),
      s3MinLatency:  num('PT_ALERT_VOL_S3_MIN_LATENCY_SAMPLES', 20),
      sfsFailPct:    num('PT_ALERT_VOL_SHAREDFS_FAIL_PCT', 5),
      sfsBusyPct:    num('PT_ALERT_VOL_SHAREDFS_BUSY_PCT', 10),
      sfsMinCalls:   num('PT_ALERT_VOL_SHAREDFS_MIN_CALLS', 20),
    },
    // A healthy FDB commits in a few ms and hands out read versions in about
    // one; 100 ms of commit EWMA, or a 50 ms median GRV (ratekeeper throttling),
    // is a store every shared-volume op is queueing behind.
    sharedfsKvCommitMs:   num('PT_ALERT_SHAREDFS_KV_COMMIT_MS', 100),
    sharedfsKvGrvMs:      num('PT_ALERT_SHAREDFS_KV_GRV_MS', 50),
    webhookUrl:           env.PT_ALERT_WEBHOOK_URL ?? '',
  };
}

// Raw metrics gathered from the DB — separated from evaluation so evaluate() is
// pure and unit-testable without a database.
export interface Metrics {
  stuckProvisioning: number;
  /** sandboxes in 'stopping' whose first stop command of this stop is older than stuckStoppingMin */
  stuckStopping: number;
  silentHosts: number;
  cpSamplerStaleSec: number;
  /** ready-host population, for the all-silent-at-once discrimination above */
  readyHosts: number;
  /** Ready AND heartbeating, yet this CP cannot reach their :18048 (hosts.proxy_reachable = false). */
  unreachableReadyHosts: number;
  queueBacklog: number;
  /** Backlog on hosts that have picked up NOTHING recently — a wedge, not a throttle. */
  queueStalled: number;
  failedCommands: number;
  fullHosts: number;
  ourDbConns: number;
  // Added after the 2026-07-21 archive storm (invisible for 90 min):
  hostErrorSpike: number;   // max error host_events on ANY single host in 5 min
  cordonedOrDiskCrit: number; // hosts CORDONED (disk is now its own metric below)
  edgeRoutesFromDb: number;   // ready hosts whose edge refused the CP's route hint and asks its own database (#3249)
  edgeRoutesDead: number;     // ...and whose database lookup gave no answer either: every preview there fails
  edgePreviewFailing: number; // hosts whose edge failed real previews across several sandboxes in the last 5 min (sandboxProxy edgeFailureWatch)
  diskCritical: number;       // hosts actually >92% disk-used
  // Added 2026-07-25: the SLOW-BLEED shape the spike check structurally cannot
  // see. 684 identical "transfer: Permission denied (publickey)" failures ran
  // for two days at ~14/hour spread over both hosts — never 8-in-5-min on one
  // host, so hostErrorSpike never fired and nobody noticed until a fleet audit.
  // Same window caught 813 archive-upload deadline failures. Counts the LARGEST
  // single repeated error class over a full hour, fleet-wide.
  recurringFailure: number;
  // Added 2026-08-03. A host hard-reset (node-2 throws fatal uncorrected CPU
  // cache errors every ~7-10 days) takes every VM on the box with it, but the
  // outage is ~3.5 min — SHORTER than it looks detectable. host_silent needs a
  // 3-min-stale heartbeat and the cron ticks every 2 min, so the condition is
  // true for only ~30 s and a sampler misses it roughly 3 times in 4. This is
  // edge-triggered instead: a crash ALWAYS orphans its running VMs, and the
  // reaper records one phantom_reaped per VM. Real bursts on prod were 13 and
  // 10 in a single minute (node-2, Aug 2 and Aug 1); the only other event in 7
  // days was an isolated 1. Largest single-host burst in one minute.
  hostVmLoss: number;
  // Added 2026-07-27. Every check above watches INFRASTRUCTURE — hosts, queues,
  // commands, disk. None watched whether users were being turned away, and those
  // are different events: a refused create writes an audit_events row and nothing
  // else. No host_event, no failed command, no stuck row.
  //
  // So when two real creates got `no capacity` at 14:12:36-37 (a deploy drain
  // blanked every host heartbeat past the scheduler's 30 s freshness gate, on a
  // fleet at 12% CPU), the alerting was structurally blind and the USER reported
  // it to us. Counts API-level refusals — the shape a customer actually feels.
  userFacingDenials: number;
  // How many more typical sandboxes the FLEET can place (sum over ready,
  // uncordoned, fresh-heartbeat hosts of their slot headroom against the
  // allocatable ceiling). Leading indicator for the capacity refusals that
  // userFacingDenials only reports after the fact. INVERTED: smaller = worse,
  // so its no-data default is Infinity, not 0.
  fleetSlots: number;
  // Customer BUILD failures. Everything else here watches hosts and queues; a
  // template build can fail every attempt and no check would notice, because no
  // host is unhealthy and no command is stuck.
  failedBuilds: number;
  // Builds that no host took for minutes, in a region whose builds run in VMs only
  // (src/buildVmHosts.ts). They go to no other host, so nothing else gets them done.
  buildsWithoutHost: number;
  // Added 2026-08-13. NOTHING here watched whether running sandboxes are
  // actually being BACKED UP — every check above watches the machinery (hosts,
  // queues, commands, builds) and none watched the outcome that machinery
  // exists for. So 12 running customer sandboxes were silently excluded from
  // backup, the worst for 4.81 days, and the only reason anyone found out was a
  // hand-written query. No host was unhealthy, no command was stuck, no build
  // failed: every existing check was green and correct, and the data was
  // unprotected anyway.
  staleBackups: number;
  // Added 2026-08-13. Every check above watches whether the platform is HEALTHY.
  // None watched whether the platform DESTROYED CUSTOMER DATA — and on
  // 2026-08-12 09:31:34 it did: the reconciler's stuck-starting reaper deleted
  // sbx_01KZP370WDB8DGYNAQM1B875VR while it held a completed 4.87 GB backup, and
  // every other check stayed green because nothing was unhealthy. We found out
  // when the customer asked, thirty hours later.
  //
  // Counts sandboxes the platform tombstoned while a completed backup existed
  // for them. Not a threshold metric: one is an incident.
  restorableDestroyed: number;
  /** Projected days until the fleet's fullest host reaches the 85% reclaim
   *  valve, at the growth rate measured since the stored anchor. INVERTED:
   *  Infinity means "no trend known / not shrinking", never an alert. */
  diskDaysToValve: number;
  // ── AFTER THE COMPACT-USAGE CUTOVER (added 2026-09-09) ───────────────────
  //
  // Every check above watches whether the platform is healthy or whether it
  // destroyed data. None watched whether the platform is BILLING FOR USAGE IT
  // NO LONGER COUNTS, and after the compact-read boundary is set that is a
  // reachable state with no symptom anywhere: no host is unhealthy, no command
  // fails, no build breaks, and the customer's invoice is simply wrong.
  //
  // The boundary flips every reader from "raw uptime rows" to "compact
  // segments" at one instant. The cutover pre-flight checks that the whole
  // fleet writes segments, and it says of itself that this is EVIDENCE, NOT
  // PROOF: it can only see control planes that actually settled something in
  // the readiness window, so one that is up, old and IDLE passes it. When that
  // process later picks up work it writes raw rows above the boundary and no
  // segment. Above the boundary nothing reads raw rows, and there is no segment
  // to read instead — so the usage is counted by NEITHER representation, while
  // the accumulator keeps debiting the wallet for it.
  //
  // All three are ZERO unless billing.compact_read_from is set, so they cost a
  // count over an empty driving row on every fleet that has not cut over.
  /** Uptime rows above the boundary, in the last 30 min, with no segment
   *  covering them. Metered, debited, counted by nobody. */
  cutoverUncoveredRows: number;
  /** Segments that span the boundary and absorbed more than one settlement, so
   *  their lower half is counted as raw rows AND inside the segment. */
  cutoverStraddling: number;
  /** Segment rows breaching a writer invariant every reader's apportionment
   *  rests on. Post-cutover these are the only usage record there is. */
  segmentInvariantBreaches: number;
  /** Settlements the database fence REFUSED in the last 30 min: a control plane
   *  advancing the watermark with no segment writer, caught in the act rather
   *  than inferred from what it left behind. The only one of these four that can
   *  see an 'accumulators'-mode offender, which leaves nothing behind at all. */
  writerFenceHits: number;
  fenceMissing: number;
  // ── THE SAMPLER'S OWN BUDGET (added 2026-09-12) ──────────────────────────
  //
  // The uptime sampler reads at most SAMPLE_CEILING candidates per cycle. Past
  // that it stops, and until the cursor was made to rotate the excluded set was
  // a FIXED id-ordered tail that was never sampled at all: measured clean-room,
  // 250,000 uniformly billable sandboxes over 8 cycles produced 3,766,656
  // billing events for id-rank <= 200,000 and exactly ZERO above it.
  //
  // The only signal that ever existed for this was a console.warn. Nothing in
  // the database recorded it, so on a control plane whose logs nobody reads —
  // or that has since restarted — the condition is invisible. These two checks
  // are the database-side view: the first is the CAUSE (the fleet no longer fits
  // in one cycle), the second is the CONSEQUENCE (watermarks ageing), and the
  // second fires for a sampler that is merely dead as well.
  /** Billable candidates as a percentage of one cycle's scan budget. */
  billingSampleCeilingPct: number;
  /** Age in seconds of the oldest unsettled BILLABLE watermark, either resource:
   *  max(billingUnsettledComputeSec, billingUnsettledStorageSec), set by foldDerived. */
  billingUnsettledSec: number;
  /** The compute arm: running/stopping boxes with a cpu/ram shape. One index walk, ~60 ms. */
  billingUnsettledComputeSec: number;
  /** The storage arm: every box with a disk under flags.bill_storage, archived ones included
   *  (71,744 rows on prod 2026-11-12, 7.8 s). A SLOW_CHECKS member. */
  billingUnsettledStorageSec: number;
  /**
   * Seconds since the spend-limit evaluator last completed a full sweep, or 0
   * when it has never run on this fleet (a deployment with no limits set, and
   * not an incident).
   *
   * THE GATE IS IN-PROCESS AND FAILS OPEN. Verdicts are cached for ten minutes
   * and then discarded, so an evaluator that stops running un-enforces every
   * spend limit it was computing — silently, and from the DATABASE a fleet that
   * has stopped enforcing looks exactly like one where nobody is over their
   * limit. The per-org read grew 4 ms -> 436 ms as month-to-date rows went 1k ->
   * 500k, so "the sweep no longer fits in the cycle" is a state this reaches by
   * ordinary growth, late in the month, for the orgs furthest over their limits.
   */
  spendGateStaleSec: number;
  // Added with shadow-usage retention. The outbox is append-only until
  // something prunes it, and both ways it fails to be pruned are silent:
  //
  //   * retention ENABLED but not keeping up -- the pruner runs, logs a number,
  //     and still falls further behind every hour. Nothing about a successful
  //     run says whether it removed a day's history or a minute's.
  //   * retention DISABLED, which is the shipped default -- there is no pruner
  //     to fail. The table simply grows, and no counter counts a deletion that
  //     was never attempted.
  //
  // This repository has the same failure on record for billing_events (34 MB a
  // minute, indexes outgrowing the heap). Both are measured in SECONDS OF
  // HISTORY rather than in rows, because the row count that matters depends on
  // the ingest rate and the age of the oldest row does not.
  /** Seconds of delivered history older than the retention window in force.
   *  0 while retention keeps up, and 0 when retention is disabled -- that state
   *  is the metric below, not this one. */
  usageExportRetentionLagSec: number;
  /** Age of the oldest delivered row when retention is OFF and capture is ON.
   *  0 whenever a retention window exists, whether or not it is being met. */
  usageExportUnprunedAgeSec: number;
  // ── Volumes v1 (added with the volume red-team fixes) ──────────────────────
  // Every one of these is committed customer data that is not where it should
  // be, and none of them makes any other check move.
  /** Mounts unflushed longer than volUnflushedMin: their data lives only on one host's disk. */
  volUnflushedStale: number;
  /** Merge jobs parked as failed: committed data that is not on its volume's head. */
  volMergeFailed: number;
  /** Seconds the oldest pending/running merge job has waited. */
  volMergeBacklogAgeSec: number;
  /** Seconds since the block sweep (billing + reclaim) last completed, 0 while no volume is old enough to need it. */
  volSweepStaleSec: number;
  casSweepStaleSec: number;
  /** Seconds since the block sweep last made progress (a root walked, a shard listed or finished, a run completed). */
  volSweepStallSec: number;
  /** Live v1 volumes: what one block sweep run has to cover. */
  volSweepVolumes: number;
  /** Seconds app_config vol.gc.block_sweep_paused has been true, 0 while it is not. */
  volSweepPausedSec: number;
  /** Commits whose commit.json has not reached S3 after 10 minutes. */
  volCommitJsonLag: number;
  /** Orgs whose last block sweep aborted: nothing reclaimed or billed for them. */
  volSweepAborted: number;
  /** Orgs none of whose live block volumes the sweep has measured for volSweepStaleHours: their stored-bytes estimates are not measured. */
  volOrgsUnmeasured: number;
  /** Commits whose inline metadata is still only in Postgres after 5 minutes (the CP flushes at 30 s). */
  volMetaFlushLag: number;
  /** Volumes with a fast-acked block not in S3 after 5 minutes: it lives only on its writer and the L2 node. */
  volFastAckPendingStale: number;
  /** Fast-acked commits lost in the last 24 h (both copies gone; the head was rewound). */
  volFastAckLost: number;
  /** UP hosts with 3+ heavy ops in flight >10 min that finished none in that time: a wedged gate. */
  heavyStalledHosts: number;
  /** Ready hosts whose cas.gc failed 3+ times in 12 h and succeeded none: the chunk GC is stuck, not blipping. */
  casGcStuckHosts: number;
  // Added 2026-10-16. Prod's database runs max_slot_wal_keep_size = -1: a logical
  // replication slot whose subscriber stops consuming (pt_us_east today, the EU
  // regional move's seed and global-copy slots next) holds WAL back FOREVER, until
  // the database disk is full and every write in every region fails. Nothing
  // watched the publisher side; replicationHealth.ts watches a subscriber's lag
  // as a metric, and only from the region that subscribes.
  /** MB of WAL the worst logical slot on this database still retains (restart_lsn). */
  walSlotRetainedMb: number;
  /** Minutes the longest-inactive logical slot has had no consumer (PG 17+ inactive_since; 0 before 17 or when all are active). */
  walSlotInactiveMin: number;
  /** Running guests at or past guestDiskFullPct of their own disk for guestDiskFullMin (trackGuestDiskFull). */
  guestDiskFull?: number;
  // A LIVE disk that is not saving. 2026-10-27: a PTXP box's root disk failed
  // every save for four hours (tree_too_large, the mount row 'mounted' with the
  // error on it) and 14.6 GB of work was lost when the box stopped. Nothing
  // paged: vol_unflushed reads updated_at, which every failed retry's report
  // moves forward, and the host's own vold.mount_unflushed skips a tree too
  // large to index. A host reboot deletes the unsaved overlay outright
  // (vold/daemon.go), so this has to page while the box still runs, and it must
  // not depend on flags.vol_rpo_enabled, which is off by default.
  /** Live root or exclusive mounts with a commit error and no commit for volSaveErrorMin, or over volSaveStalledBytes unsaved and no commit for volSaveStalledMin. */
  volLiveSaveStalled: number;
  // M0, the bounded RPO (docs/internal/vol-rpo.md): live writable mounts
  // (root, work and home) whose oldest unsaved write, as their host reports
  // it in volSave, is past the target, and past volRpoPageX times it.
  /** Live writable mounts unsaved for longer than volRpoTargetS. */
  /**
   * Held commit metadata (volume_commit_meta) whose stored object a check
   * found missing or holding other bytes in the last 24 h: the bucket lost
   * an acknowledged write (vol/meta.ts verifyHeldMeta writes the held copy
   * back). Optional: 0 before 0247.
   */
  volMetaLost?: number;
  /**
   * Objects the volume scrub (vol/scrub.ts) found missing and could not write
   * back from a held copy: region_state 'vol.scrub' -> missing. Optional: 0
   * before the scrub ran.
   */
  volObjectsMissing?: number;
  volRpoBreached?: number;
  /** Of those, the ones unsaved for longer than volRpoPageX * volRpoTargetS. */
  volRpoBreachedLong?: number;
  // Prod 2026-11-02 17:02-17:22: main2's Cloud Hypervisor ran out of file
  // descriptors and stopped accepting on vsock.sock. The guest ran on, but every
  // host dial into it (sync, fsfreeze, exec, the 30 s agent probe) timed out for
  // twenty minutes. The heartbeat carried it the whole time (metadata.agent:
  // ready=false, misses climbing) and nothing paged. A running box whose agent
  // has missed every probe for a minute is a customer locked out of their
  // machine with their disk not saving.
  /** Running sandboxes whose in-VM agent has missed guestUnreachableMisses consecutive 30 s probes, on a host still reporting. */
  guestUnreachable: number;
  /** Cloud Hypervisors killed or dying that have not exited after 60 s, fleet-wide (hosts.metadata.chStuckExits). */
  chStuckExits: number;
  /** Of those, still present longer than CH_STUCK_EXIT_CRIT_MIN (since, stamped by the host agent when it killed the CH). */
  chStuckExitsLong?: number;
  /** Volume mounts their host fenced (I/O failing, state lock held for minutes), from fresh heartbeats' volUnflushed. */
  volFencedMounts?: number;
  /** Of those, fenced for longer than volFencedCritMin (fencedSince, stamped by the control plane). */
  volFencedMountsLong?: number;
  // The capacity plan (capacityPlan.ts), stored by this region's leader every 5
  // minutes in region_state 'capacity.plan'. Prod 2026-11-02: the fleet's 7-day
  // peak passed what it could place and nothing said "buy a host"; one org's
  // spill refused every 12 GB create of another for four hours.
  /** Hosts the plan says to buy across this region's pools. */
  capacityHostsToBuy: number;
  /** Pools whose allocation is past the critical share of supply, or whose capped peak exceeds it. */
  capacityCriticalPools: number;
  /** Seconds since the plan was last stored; 0 before the first one. */
  capacityPlanAgeSec: number;
  // Runners (src/runners): GitHub Actions jobs on Platinum VMs. All four read
  // only the runner_* tables, so on a deployment with no GitHub App linked and
  // no repository enabled every one is 0.
  /** Queued jobs on an enabled repository, past runnerQueueStuckMin, with no label refusal recorded for them. */
  runnerQueueStuck: number;
  /** Spawns that failed (runner_spawn_failures with no job_id) in runnerSpawnWindowMin. Label refusals are the org's config and not counted. */
  runnerSpawnFailed: number;
  /** Runner VMs in a live state past runnerVmMaxHours, or past runnerVmAfterJobMin after their job completed. */
  runnerVmsLeaked: number;
  /** Seconds since the last webhook delivery, when that is a record silence for the last 14 days (else 0). */
  runnerWebhookSilentSec: number;
  /** Seconds since the runner controller last finished a pass (region_state 'runners.controller'.passed_at); 0 before the first one. */
  runnerControllerAgeSec: number;
  /** p90 seconds runner jobs waited for a runner in runnerQueueP90WindowMin (started ones, and ones still queued), with at least 3 jobs; else 0.
   *  A wait that began while its org was at its runner cap (region_state 'runners.controller' cap_spans) counts only from when that stretch ended:
   *  until then the job waits on its org's own limit (runnerOrgsAtCap), not on a slow start. A job already waiting when the cap was reached counts in full. */
  runnerQueueP90Sec: number;
  /** Orgs a controller pass saw at their runner cap (live runner VMs at the cap, jobs still waiting) in the last 5 minutes (region_state 'runners.controller' capped, each org's own seen_at). */
  runnerOrgsAtCap: number;
}

// How old the newest off-host copy of a RUNNING sandbox may get before it is an
// incident, expressed as a multiple of that sandbox's own backup_interval_min
// with a floor — and derived from what the fleet actually achieves, not from
// what the interval promises, because a host legitimately runs a backup deficit.
//
// Measured on prod 2026-08-13 (read-only; host_commands picked_at→finished_at,
// and sandboxes.last_backup_at):
//
//   host        running sbx   achieved/h (6 h)   achieved/h (7 d)   round trip
//   ams-1 .121       29            24.2               23.2            1.25 h
//   ams-3 .125       37            33.7               23.9            1.55 h
//   ams-2 .124       27            24.7               14.6            1.85 h
//
// Round trip = running sandboxes ÷ achieved rate: with oldest-copy-first
// ordering that IS the age the oldest copy on a host reaches in steady state.
// Every sandbox on prod runs backup_interval_min = 60, so demand is 27-37/h
// against 14.6-33.7/h achieved — the deficit is real and the alert must not
// fire on it. Worst round trip: 1.85 h.
//
// Add the longest a host legitimately stops draining backups at all. Measured
// over 7 days, the largest gap between consecutive completions on one host was
// 68.8 min = 1.15 h (a host roll restarts the agent; 2026-08-12's roll parked
// one backup for 227 s).
//
//   1.85 h round trip + 1.15 h drain stall = 3.0 h ceiling on legitimate lag
//   × 2 safety                             = 6 h
//
// Cross-checked against the fleet as it stands: excluding the 12 wedged rows,
// the oldest last_backup_at among running sandboxes was 81 min on any host, so
// 6 h clears the real distribution by 4.4×. And it catches what it exists to
// catch by 19×: the wedged rows were at 47-115 h.
//
// The multiple (6 × interval, floored at 6 h) rather than a flat 6 h: the floor
// is what the measurement above supports, and it is throughput-bound, so it must
// NOT shrink when someone sets a 5-minute interval — the fleet still cannot beat
// its round trip. Above a 60-min interval the multiple takes over, so a sandbox
// deliberately backed up every 4 h is judged against 24 h, not paged hourly.
// prod's 60-min interval lands exactly on the derived 6 h.
//
// Not a knob. A threshold you can tune from the environment is a threshold that
// gets tuned until it stops firing; this one is re-derived by re-running the
// two queries above.
/** Minimum age of the stored disk anchor before a rate is computed from it.
 *
 *  MUST SPAN A FULL DAILY CYCLE. This shipped at 6 h and fired a false alarm on
 *  its first real reading: 2026-08-18 23:24Z it paged "~2.5 days to the valve"
 *  off a 17:22→23:22 window — the evening create ramp, and nothing else.
 *
 *  Host disk is not a monotonic process. It has a strong 24-hour cycle, and a
 *  6 h window can sit entirely inside the growth half of it:
 *
 *    04:15Z    cas-gc sweep reclaims (357.55 GiB on the 2026-08-16 run)
 *    all day   sandboxes stop, each pinning a full guest RAM image on disk
 *    all day   the 7-day retention archives whole cohorts off-host
 *
 *  The window that fired saw the second of those and neither of the others. It
 *  therefore over-projected by roughly the sweep's own 357 GiB/day — about 40%
 *  of the measured slope — systematically, and always in the alarming direction.
 *
 *  AND THE GROWTH IT MEASURED WAS BOUNDED ANYWAY. Measured the same night:
 *  865 stopped sandboxes, EVERY ONE under 7 days old, 1 in the 7-30 d window,
 *  none overdue — auto-archive exactly keeping pace. Stops/day were flat to
 *  declining (336, 428, 325, 307, 182, 241, 201) and 1.8 TiB of cohort was due
 *  to age out within 48 h (08-12: 526 GiB, 08-13: 1258 GiB). A retention-bounded
 *  population at steady state does not reach the valve; extrapolating it
 *  linearly says it does.
 *
 *  24 h is the shortest window that necessarily contains one sweep, one full
 *  day of stops, and one day of retention releases — so the slope it yields is
 *  the NET the operator actually cares about. The cost is that a fresh CP
 *  cannot alert for a day, which is the right trade for a check whose horizon
 *  is a fortnight.
 *
 *  Not a knob, for the same reason as BACKUP_STALE_MIN below: a threshold you
 *  can tune from the environment is one that gets tuned until it stops firing.
 */
export const DISK_ANCHOR_MIN_H = 24;
/** Page when the fullest host is projected to reach the 85% reclaim valve
 *  within this many days. Sized off what a response actually takes: the sweep
 *  runs nightly, and a code fix + promote + roll took ~4 h on 2026-08-17, so a
 *  fortnight is several independent chances to act rather than a scramble. */
export const DISK_DAYS_WARN = 14;
export const BACKUP_STALE_MIN = 360;
export const BACKUP_STALE_INTERVAL_MULTIPLE = 6;

// A DB-liveness probe that is deliberately NOT one of the 7 checks: it is the
// only thing that can tell "Postgres is unreachable" apart from "Postgres is
// fine and genuinely nothing is wrong", which today look identical because both
// produce all-zero metrics and zero alerts.
export async function probeDb(sql: postgres.Sql): Promise<boolean> {
  try { await sql`select 1`; return true; } catch { return false; }
}

// Bounded in-run retry. Stateless on purpose: any cross-run dedup would have to
// survive the DB outage it exists to describe. 3 attempts x 2s keeps a routine
// postgres restart / failover from paging CRITICAL, and the worst case (~4s of
// sleep plus 3x connect_timeout 5s) stays well inside the unit's TimeoutStartSec
// and the 2-minute timer, so runs can never overlap.
export async function probeDbWithRetry(
  sql: postgres.Sql,
  attempts = 3,
  delayMs = 2000,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise(r => setTimeout(r, ms)),
): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (await probeDb(sql)) return true;
    if (i < attempts - 1) await sleep(delayMs);
  }
  return false;
}

export function dbUnreachableAlert(detail: string): Alert {
  return {
    key: 'db_unreachable', severity: 'critical', count: 1,
    message: `alert-cron cannot reach Postgres (${detail}): every domain check is blind; ` +
             `this run's all-zero metrics mean NOTHING was measured, not that nothing is wrong`,
  };
}

// cordonedDetail is context, not a metric: it is the human-readable 'ip (reason)'
// list that makes the cordon page actionable at a glance. Metrics stays strictly
// numeric so every value in it is threshold-comparable.
type CheckKey = keyof Metrics | 'cordonedDetail' | 'destroyedDetail' | 'staleBackupDetail' | 'diskTrendDetail' | 'volSweepPausedDetail' | 'volSweepAbortedDetail' | 'capacityDetail' | 'runnerQueueDetail' | 'runnerCapDetail';

export interface GatherResult {
  metrics: Metrics;
  failed: CheckKey[];
  total: number;
  /** SLOW_CHECKS this run did not send because their last good value is fresh (#3290).
   *  run() fills them from it; they are not failed and not blind. */
  skipped: CheckKey[];
  cordonedDetail: string;
  /** 'sbx_… (org_…, cause)' for each sandbox in restorableDestroyed. Same role
   *  as cordonedDetail: the page must name what it is talking about. */
  destroyedDetail: string;
  /** 'sbx_… (host_…, Nh)' for each sandbox in staleBackups. Same role again,
   *  and this one is the reason the pattern exists — see the alert body. */
  staleBackupDetail: string;
  /** 'ip pct% (N GiB to the valve)' per ready host, ordered by who runs out
   *  first — so the disk page carries the answer instead of a prompt to go and
   *  measure, which is what happened on 2026-08-17. */
  diskTrendDetail: string;
  /** 'set by <who> at <when> UTC' while vol.gc.block_sweep_paused is true, else ''. */
  volSweepPausedDetail: string;
  /** 'org: reason' for up to three orgs the last block sweep aborted, else ''. */
  volSweepAbortedDetail: string;
  /** The capacity plan's buy summary per region, else ''. */
  capacityDetail: string;
  /** 'org repo label (N queued, oldest Mm)' for up to three stuck runner queues, else ''. */
  runnerQueueDetail: string;
  /** 'org: L/C live runner VMs, N jobs waiting' for up to three orgs at their runner cap, else ''. */
  runnerCapDetail: string;
  guestEvidence?: GuestProbeEvidence[];
  denialEvidence?: DenialEvidence[];
  /** The check keys, in the exact order their queries were issued. The unit
   *  suite scripts a fake `sql` whose Nth call is the Nth check, so it needs
   *  this to bind scripted rows to metrics BY NAME. Without it, inserting a
   *  check silently re-points every later value at the wrong metric and the
   *  suite keeps passing while asserting nonsense. */
  keys: CheckKey[];
  /** Each check's own time in ms, from the moment it got a connection to the
   *  moment it settled (or was cancelled). 0 for a check that never started. */
  checkMs: Partial<Record<CheckKey, number>>;
  /** Wall time of the whole gather, ms. */
  elapsedMs: number;
}

// SEGMENT_CHECK_WINDOW: the billing-segment checks (cutoverStraddling,
// segmentInvariantBreaches) read only segments that are open or closed within
// the last hour. A closed segment is the record and is not rewritten, so at the
// 2-minute cadence every segment is checked ~30 times after it closes. They used
// to scan the whole table: on prod 2026-10-28 that was 6.4M rows (6 GB) per
// check per run, the run never finished inside TimeoutStartSec=60, and EVERY
// alert in this file was silenced (78 consecutive 'timeout' failures).

/** The share of the unit's TimeoutStartSec (110 s) the checks may use, leaving room to deliver. */
export const CHECK_BUDGET_MS = Number(process.env.PT_ALERT_CHECK_BUDGET_MS ?? 40_000);

/** Settle `q` by `deadlineAt`: past it, cancel the query (postgres.js frees the
 *  connection for the next queued check) and reject with a named reason. */
export function withinBudget<T>(q: Promise<T> & { cancel?: () => unknown }, deadlineAt: number, key: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try { q.cancel?.(); } catch { /* already settled */ }
      reject(new Error(`check ${key} did not answer before the run's check deadline (cancelled)`));
    }, Math.max(0, deadlineAt - Date.now()));
    q.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

/** How many checks run at once, each on its own connection (kortix-ai/platinum#3290).
 *
 *  It was 1. Every check then queued behind the one before it, so ONE slow query
 *  delayed every check after it, and the run's deadline cancelled the tail of the
 *  list. On prod 2026-11-12 one gather took 42.2 s against the 40 s budget:
 *  billingUnsettledSec alone took 11-28 s, I/O bound on ~18k page reads.
 *  1 run in 10 then cancelled up to 38 checks, the edge checks among them, which
 *  broke the rule this file is built on: a bad check degrades only ITSELF.
 *  With 4, a slow check holds one connection and the others keep moving. */
export const CHECK_CONCURRENCY = Math.max(1, Math.floor(Number(process.env.PT_ALERT_CHECK_CONCURRENCY ?? 4)) || 4);

/** Run `checks` at most `concurrency` at a time, in order, all inside one
 *  deadline. A check starts only when a slot frees, and postgres.js sends a query
 *  only when it is first awaited, so a check that never starts never reaches the
 *  database. Returns each settlement and each check's own time.
 *
 *  A check still waiting for a slot at the deadline is failed without being sent.
 *  If it is a plain promise (already running, as in tests), its result is
 *  swallowed so a late rejection is never unhandled. */
export async function settleChecks<T>(
  checks: [string, Promise<T> & { cancel?: () => unknown }][],
  deadlineAt: number,
  concurrency: number = CHECK_CONCURRENCY,
  now: () => number = Date.now,
): Promise<{ settled: PromiseSettledResult<T>[]; ms: number[] }> {
  const settled: PromiseSettledResult<T>[] = new Array(checks.length);
  const ms: number[] = new Array(checks.length).fill(0);
  // A plain promise is already running and may reject while it waits for a slot.
  // Mark it handled now, in this tick: Bun treats an unhandled rejection as fatal,
  // which would end the run with zero alerts (see run()'s ordering note). Never
  // do this to a postgres.js query: .catch() would send it at once.
  for (const [, q] of checks) if (typeof (q as any).execute !== 'function') Promise.resolve(q).catch(() => {});
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= checks.length) return;
      const [key, q] = checks[i];
      if (now() >= deadlineAt) {
        settled[i] = { status: 'rejected', reason: new Error(`check ${key} never got a connection before the run's check deadline (not sent)`) };
        continue;
      }
      const t0 = now();
      try {
        settled[i] = { status: 'fulfilled', value: await withinBudget(q, deadlineAt, key) };
      } catch (e) {
        settled[i] = { status: 'rejected', reason: e };
      }
      ms[i] = now() - t0;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, checks.length)) }, worker));
  return { settled, ms };
}

/** Metrics computed from other metrics, never queried. Run after gather() and
 *  again after run() fills checks from their last good values. */
export function foldDerived(m: Metrics): void {
  m.billingUnsettledSec = Math.max(m.billingUnsettledComputeSec, m.billingUnsettledStorageSec);
}

/** Checks too expensive to send every run (kortix-ai/platinum#3290). Measured on
 *  prod 2026-11-12 (EU, read-only EXPLAIN ANALYZE and the per-check log):
 *  - billingUnsettledStorageSec: 71,744 open watermarks (70,589 archived boxes)
 *    joined one by one, 15,129 pages from disk, 7.8 s; 6-14 s per run, 30 s once.
 *  - billingSampleCeilingPct: 2-11 s. segmentInvariantBreaches: 3-10 s.
 *  Every 2 min that was 10-25 s of disk reads on the region's database, the one
 *  whose stall took preview routing down in #3249. Each signal here moves over
 *  tens of minutes (billing_unsettled_age warns at 15 min, pages at 60 min), so a
 *  value up to SLOW_CHECK_EVERY_MS old changes no alert's outcome by more than
 *  that delay. A covering index was rejected: billed_through in an index makes
 *  every settlement UPDATE non-HOT on the busiest table in the database. */
export const SLOW_CHECKS = ['billingUnsettledStorageSec', 'billingSampleCeilingPct', 'segmentInvariantBreaches'] as const;

/** A SLOW_CHECKS member is sent when its last good value is at least this old.
 *  300 s with a 2-min timer sends each one every 3rd run (~6 min). 0 sends them
 *  every run, as before #3290. */
export const SLOW_CHECK_EVERY_MS = (() => {
  const v = Number(process.env.PT_ALERT_SLOW_CHECK_EVERY_SEC ?? 300);
  return Number.isFinite(v) && v > 0 ? v * 1000 : 0;
})();

/** Pure. The SLOW_CHECKS whose last good value is younger than everyMs, so this
 *  run reuses it instead of sending the query. A missing, non-finite or
 *  future-dated value (clock step) is never reused: that check is sent. */
export function slowChecksToReuse(last: LastGood, nowMs: number, everyMs: number = SLOW_CHECK_EVERY_MS): CheckKey[] {
  if (!(everyMs > 0)) return [];
  return SLOW_CHECKS.filter((k) => {
    const e = last[k];
    if (!e || typeof e.v !== 'number' || !Number.isFinite(e.v) || typeof e.at !== 'number') return false;
    const age = nowMs - e.at;
    return age >= 0 && age < everyMs;
  });
}

/** The `n` slowest checks of a run, slowest first, as 'key=12.3s'. */
export function slowestChecks(checkMs: Partial<Record<string, number>>, n = 5): string {
  return Object.entries(checkMs)
    .filter(([, v]) => typeof v === 'number' && v > 0)
    .sort((a, b) => (b[1] as number) - (a[1] as number))
    .slice(0, n)
    .map(([k, v]) => `${k}=${((v as number) / 1000).toFixed(1)}s`)
    .join(' ');
}

export async function gather(sql: postgres.Sql, cfg: Config, budgetMs = CHECK_BUDGET_MS,
                             reuse: ReadonlySet<string> = new Set()): Promise<GatherResult> {
  // Each check runs independently (allSettled): a single failing query degrades
  // just THAT metric to 0 (logged) instead of silencing every alert for the run
  // — a broken query must never hide an unrelated host_silent critical.
  const all: [CheckKey, Promise<{ n: number | string; denial_evidence?: DenialEvidence[] }[]>][] = [
    // Only 'provisioning': created_at is the state-entry time for a fresh spawn.
    // 'starting' (resume/resize/unarchive) carries the row's OLD created_at, so
    // keying on it would false-critical every routine resume — excluded.
    ['stuckProvisioning', sql`SELECT count(*)::int AS n FROM sandboxes
        WHERE deleted_at IS NULL AND state = 'provisioning'
          AND created_at < now() - make_interval(mins => ${cfg.stuckProvisioningMin})`],
    ['silentHosts', sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready' AND last_heartbeat < now() - make_interval(mins => ${cfg.hostSilentMin})`],
    // How many ready hosts exist at all. Needed to tell "one host died" from
    // "the control plane cannot see ANY of them", which are different incidents
    // with different responders — see the host_silent branch in evaluate().
    ['readyHosts', sql`SELECT count(*)::int AS n FROM hosts WHERE state = 'ready'`],
    // Ready and heartbeating, but the CP's :18048 probe cannot reach them
    // (hostHealth writes proxy_reachable). Heartbeating is required so a host
    // that is simply down pages as host_silent, not here. See no_placeable_host.
    ['unreachableReadyHosts', sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready' AND proxy_reachable = false
          AND last_heartbeat >= now() - make_interval(mins => ${cfg.hostSilentMin})`],
    // THE CP-FROZE FINGERPRINT. On 2026-08-08 the control plane wedged at
    // 19:02:34 and nothing paged for THIRTEEN MINUTES — a customer found it.
    // Every host-side check stayed green because the HOSTS were fine; the thing
    // that was broken was the CP itself, and nothing watched that.
    //
    // status_samples is written by the CP's own 1-minute sampler, so its age is
    // a direct liveness signal for the process: if the CP cannot write, the
    // number climbs. It caught the real incident exactly — the last sample was
    // 19:02:34 and the next was 19:15:25.
    //
    // Deliberately measured in SECONDS from the newest row rather than a count,
    // so the alert can say how long it has been dark. 0 when the table is empty
    // (a fresh install has no samples yet and is not an incident).
    //
    // Honest about its blind spot: alert-cron runs on the same node, so this
    // sees "CP wedged, box alive" — which IS the 2026-08-08 shape — but cannot
    // report a node that is entirely gone. That case needs the off-box HTTP
    // monitor; this closes the half that is closeable from here.
    ['cpSamplerStaleSec', sql`SELECT COALESCE(EXTRACT(EPOCH FROM (now() - max(ts)))::int, 0) AS n
        FROM status_samples`],

    // A command waiting on a host that is DOWN is not "the queue backing up" —
    // it is that host being down, which silentHosts already alerts on. Counting
    // it here double-pages one incident under two names, and pages for a
    // DELIBERATE maintenance action.
    //
    // 2026-08-12, measured: a host roll restarted the three agents at 13:25:46 /
    // 13:31:09 / 13:36:18. A sandbox.backup enqueued for 51.158.248.121 at
    // 13:22:05 sat unpicked while that agent was down and was picked at
    // 13:25:52 — SIX SECONDS after it came back, having waited 227s. Exactly one
    // command in 90 minutes waited over 60s, and it waited precisely as long as
    // its host was absent. Nothing was backing up; an operator had asked for the
    // restart.
    //
    // Joined to hosts and gated on a fresh heartbeat, this now means what its
    // message says: hosts are UP and still not draining the queue. A missing
    // host_id (or a host row that is gone) keeps counting — an orphaned command
    // is a real backlog with nobody to pick it up.
    ['queueBacklog', sql`SELECT count(*)::int AS n FROM host_commands c
        LEFT JOIN hosts h ON h.id = c.host_id
        WHERE c.status = 'pending' AND c.created_at < now() - make_interval(mins => ${cfg.queueBacklogMin})
          AND (h.id IS NULL OR h.last_heartbeat > now() - make_interval(mins => ${cfg.hostSilentMin}))`],
    // DEPTH IS NOT A FAULT, and pretending it is cost us a 5:31 PM page on
    // 2026-09-24 for a fleet that was working perfectly.
    //
    // sandbox.archive is capped at 4 in flight PER HOST on purpose — an archive
    // is a multi-GB S3 upload and an uncapped wave saturates the host's uplink.
    // So a bulk archive legitimately parks commands in 'pending': that day all
    // four hosts sat at exactly 4 in flight, completed 5/13/10/15/16/17 archives
    // per 5 min with ZERO failures, heartbeated every 3-24 s, and the queue still
    // grew because Kortix enqueued faster (30/5 min) than the cap drains
    // (~17/5 min). queueBacklog > 0 fired on all of it. Every field an operator
    // checks said healthy; the only thing wrong was the threshold.
    //
    // The real fault is a host that is UP and picking up NOTHING. That is the
    // wedge this alert was written for — and it is invisible in a depth count,
    // because a throttled host and a wedged host both have deep queues. So ask
    // the question that separates them: has this host claimed ANY command in the
    // backlog window? A throttled host has (it is finishing 4 at a time); a
    // wedged one has not.
    //
    // Orphans keep counting: a command whose host row is gone has nobody to pick
    // it up, which is stalled by definition and never merely throttled.
    ['queueStalled', sql`SELECT count(*)::int AS n FROM host_commands c
        LEFT JOIN hosts h ON h.id = c.host_id
        WHERE c.status = 'pending' AND c.created_at < now() - make_interval(mins => ${cfg.queueBacklogMin})
          AND (h.id IS NULL OR h.last_heartbeat > now() - make_interval(mins => ${cfg.hostSilentMin}))
          AND (h.id IS NULL OR NOT EXISTS (
                SELECT 1 FROM host_commands p
                 WHERE p.host_id = c.host_id
                   AND p.picked_at > now() - make_interval(mins => ${cfg.queueBacklogMin})))`],
    // Only NON-benign failures may page.
    //
    // isBenignCommandFailure() already classifies expected races (a backup whose
    // sandbox was deleted first; a create cancelled mid-build; an optimisation op
    // an un-rolled host doesn't implement yet) and records them as
    // 'cmd_failed_benign' at warn severity. But this metric counted raw
    // status='failed', so every one of them paged anyway and the classification
    // bought nothing. PROD 2026-08-06: ~40 "failed commands" every 5 minutes for
    // half an hour, all of them a new op reaching hosts that had not been rolled
    // yet — nothing broken, alerting continuously.
    //
    // Excluding via the recorded EVENT keeps one source of truth: the predicate
    // lives in TypeScript and this query never has to re-implement it.
    ['failedCommands', sql`SELECT count(*)::int AS n FROM host_commands c
        WHERE c.status = 'failed' AND c.finished_at > now() - make_interval(mins => ${cfg.failedWindowMin})
          AND NOT EXISTS (
            SELECT 1 FROM host_events e
             WHERE e.kind = 'cmd_failed_benign'
               AND e.context->>'commandId' = c.id
          )`],
    // REAL filesystem usage, not allocation. This read
    // `disk_allocated_gb / disk_total_gb`, which is wrong twice over:
    // allocation only counts RUNNING sandboxes (238 of prod's 269 live rows are
    // stopped, and stopped frees the reservation), and `disk_total_gb` is
    // `df --output=avail` — AVAILABLE space, not total. Measured 2026-08-03:
    // the predicate read 9.1% on node-1 while df said 52.1%. It could not fire,
    // which left the entire band unwatched — 78% (cold-evict low-water), 80%
    // (auto-archive escalation), 85% (host emergency reclaim), 90% (cordon).
    // Same expression `cordonedOrDiskCrit` below already uses.
    ['fullHosts', sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready'
          AND COALESCE((1 - (metadata->'diskUsage'->>'fsAvailBytes')::float
                          / NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0)
              >= ${cfg.diskFullPct}`],
    // FLEET placement headroom in typical-sandbox slots, against the same
    // allocatable ceiling the scheduler judges (ram_total_mb × ram_alloc_ratio).
    // This replaced a per-host "any host tight" count: template/warm-snapshot
    // locality DELIBERATELY packs the dominant template's host toward the
    // reserve while the rest of the fleet has room, so one tight host is the
    // designed steady state and alerting on it cried wolf (2026-07-29: paged
    // while the other host had 160 GiB / 39 slots free). What actually precedes
    // refusals is THIS number walking to zero — on 2026-07-28 it did exactly
    // that and 71 customers were refused with no earlier page. Counts only
    // hosts placement would consider: ready, not cordoned, fresh heartbeat.
    // The ratio comes from app_config, the SAME row scheduler.ts places against
    // (config.ts RAM_ALLOC_RATIO -> 'overcommit.ram_alloc_ratio'), with the cfg
    // value as a fallback when the row is absent. One number, one source: an
    // operator who widens the reserve must not have to remember a second knob
    // in a second process, because the cost of forgetting is a page that says
    // "add a host NOW" about a fleet that is placing fine.
    //
    // Only the GENERAL pool: it is where ordinary creates can land. A host in a
    // dedicated pool (the CI runners' 'fast') takes only creates that name that pool,
    // so its headroom cannot absorb a general create; counting it would let a
    // packed dedicated host (more so with overcommit.ram_alloc_ratio_by_pool)
    // hide a general fleet that is refusing creates, and no page would fire.
    //
    // Counted in whole BOXES (cfg.boxCpu / boxRamMb / boxDiskGb): a host's
    // room is the fewest boxes any one of its CPU, RAM and disk allocations
    // can still take, the three clauses scheduler.ts places with. The CPU
    // ratio comes from app_config the same way (overcommit.cpu_alloc_ratio,
    // 1.0 when absent, its registry default). A GPU host's RAM ratio is at most
    // 1, as scheduler.ts places it (NO RAM OVERCOMMIT ON A GPU HOST): LEAST with
    // 1 there, with +Infinity (no bound) everywhere else.
    ['fleetSlots', sql`SELECT COALESCE(SUM(FLOOR(GREATEST(LEAST(
            (ram_total_mb::float8 * LEAST((SELECT COALESCE(
                (SELECT (value #>> '{}')::float8 FROM app_config
                  WHERE key = 'overcommit.ram_alloc_ratio'
                    AND jsonb_typeof(value) = 'number'),
                ${cfg.ramAllocRatio}::float8)),
                CASE WHEN gpu_total > 0 THEN 1::float8 ELSE 'Infinity'::float8 END)
              - ram_allocated_mb::float8) / ${cfg.boxRamMb}::float8,
            (cpu_total::float8 * (SELECT COALESCE(
                (SELECT (value #>> '{}')::float8 FROM app_config
                  WHERE key = 'overcommit.cpu_alloc_ratio'
                    AND jsonb_typeof(value) = 'number'),
                1.0::float8))
              - cpu_allocated::float8) / ${cfg.boxCpu}::float8,
            (disk_total_gb - disk_allocated_gb)::float8 / ${cfg.boxDiskGb}::float8), 0))), 0)::int AS n
        FROM hosts
        WHERE state = 'ready' AND ram_total_mb > 0 AND pool = 'general'
          AND (metadata->>'cordoned') IS DISTINCT FROM 'true'
          AND last_heartbeat > now() - interval '2 minutes'`],
    // A per-host error-event spike is the fingerprint of a host melting down
    // (the 2026-07-21 storm emitted 362 cmd_failed on one host). max-over-hosts
    // so ONE bad host trips it regardless of how healthy the rest are.
    // Scoped to HOST_HEALTH_KINDS, the same allow-list the reconciler's
    // auto-drain uses. Without it this counted raw severity='error' and so
    // counted the per-sandbox WORKLOAD kinds the drain deliberately excludes by
    // name — a tenant retrying a broken Dockerfile eight times in five minutes
    // read as "host melting down" and sent someone hunting archive storms for a
    // missing pnpm. One list, two consumers, no drift: the next per-sandbox
    // error kind anyone adds is excluded from both for free.
    ['hostErrorSpike', sql`SELECT COALESCE(max(cnt), 0)::int AS n FROM (
        SELECT count(*) AS cnt FROM host_events
         WHERE severity = 'error' AND ts > now() - make_interval(mins => 5)
           AND kind IN ${sql(HOST_HEALTH_KINDS as unknown as string[])}
         GROUP BY host_id) x`],
    // ONE error class repeating fleet-wide for an hour. Grouped by the first 60
    // chars of the message so "transfer: … Permission denied" collapses into a
    // single class regardless of which sandbox/host it names. This is the check
    // that would have caught the publickey and S3-deadline bleeds on day one.
    ['recurringFailure', sql`SELECT COALESCE(max(cnt), 0)::int AS n FROM (
        SELECT count(*) AS cnt FROM host_events
         WHERE severity = 'error' AND ts > now() - make_interval(mins => 60)
           AND kind IN ${sql(HOST_HEALTH_KINDS as unknown as string[])}
         GROUP BY left(message, 60)) x`],
    // A host the reconciler auto-cordoned, or one whose ACTUAL disk-used (not
    // just allocation) crossed the danger band — either means it can't safely
    // take new work and a human should look.
    // A cordoned host is a STATE, not an event, and this cron has no ack — so a
    // host cordoned for a TERMINAL reason pages every 2 minutes forever. That
    // happened: node-2's CPU throws fatal cache errors, the reconciler cordoned
    // it (sticky, operator-clears-after-RMA) and drained it, and this then fired
    // on every tick with nothing left for anyone to do. An alert that repeats
    // after the system has already responded trains people to ignore it, which
    // costs far more than the one it was trying to surface.
    //
    // So: suppress ONLY the case that is both terminal and already handled —
    // cordonReason 'host_reset' WITH the drain latch set, meaning the reconciler
    // has cordoned it AND evacuated it. What remains is physically replacing
    // hardware, which a page every 2 minutes does not accelerate.
    //
    // Everything else still alerts. slow_boot and disk_pressure are transient
    // and self-healing, so their cordon genuinely wants eyes; the >92% disk
    // limb is untouched; and a reset-cordoned host that has NOT been drained
    // (no healthy peer to evacuate to) still fires, because that one really is
    // unresolved.
    // SPLIT, deliberately. This was one metric covering two unrelated
    // conditions, and it alerted "auto-cordoned or >92% disk-used", so a
    // deliberate maintenance cordon read as a disk emergency. 2026-08-06: a host
    // cordoned by hand for a decayed /dev paged as a possible disk-full while
    // every host sat at ~40% and 4 TB free. An alert you have to go and
    // disambiguate is an alert that gets ignored.
    //
    // ANNOUNCE-ONCE. A cordon is a LATCHED state: it persists until something
    // clears it, and for host_reset/probation that something is a person. The
    // old filter tried to suppress exactly that case with
    //   NOT (cordonReason = 'host_reset' AND autoDrainedAt IS NOT NULL)
    // which only fires when autoDrainedAt is set — so a host_reset cordon
    // WITHOUT it paged every single run, for ever. 51.159.221.6 was cordoned
    // 2026-08-06 13:46 for a decayed /dev and re-paged every ~2 minutes for
    // over a day. Repeating a page adds no information once it has been read;
    // it only teaches people to ignore the channel.
    //
    // So: count a cordon only until it has been announced, then stamp
    // cordonAlertedAt (below, after DELIVERY succeeds). Lifting the cordon
    // drops the stamp with it — see the three uncordon sites — so a host that
    // is cordoned again is genuinely new and pages again. The marker lives in
    // the DB, not in this process: an in-process map is wiped by every CP
    // restart and re-pages everything it had already announced.
    ['cordonedOrDiskCrit', sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready'
          AND ((metadata->>'cordoned') = 'true')
          AND (metadata->>'cordonAlertedAt') IS NULL`],
    ['diskCritical', sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready'
          AND COALESCE((1 - (metadata->'diskUsage'->>'fsAvailBytes')::float
                          / NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) > 92`],
    // WHICH hosts, and WHY — so the page carries its own diagnosis instead of
    // sending someone to psql at 3am to find out what it meant.
    ['cordonedDetail', sql`SELECT COALESCE(string_agg(public_ip || ' (' || COALESCE(metadata->>'cordonReason','?') || ')', ', '), '')::text AS n
        FROM hosts
       WHERE state = 'ready'
         AND ((metadata->>'cordoned') = 'true')
         AND (metadata->>'cordonAlertedAt') IS NULL`],
    // User-facing refusals. Deliberately keyed on the ACTION PREFIX, not an
    // enumerated list: every `*.no_capacity` / `*.denied` / `*.rejected` audit
    // action counts, so a refusal added later is covered on the day it ships
    // instead of the day someone remembers to extend this query. Excludes
    // auth.sign_in_failed — a wrong password is a user error, not our outage.
    // A build that reached 'failed' has already exhausted its retries, so this
    // is a customer holding a broken template, not a blip. 2026-07-29: three
    // ~9-minute attempts died on a Dockerfile heredoc buildah cannot parse and
    // nothing paged — we found out when the customer said "why.. all fails".
    // Windowed, and ONLY counting failures newer than the last announcement.
    // Without the watermark this re-pages every 2-minute tick for the whole
    // window: on 2026-08-07 three builds of one app failed at 14:01 (all with
    // the same deterministic `podman build: exit status 125` — a host missing
    // unqualified-search-registries) and the identical critical was delivered
    // every tick until 14:32. Fifteen pages, one problem, already fixed by the
    // second one. A repeat carries no information the first did not.
    //
    // The watermark advances only after DELIVERY succeeds, and to the newest
    // failure that was actually counted — never to now() — so a build that
    // fails between the count and the update is still newer than the watermark
    // and pages on the next tick.
    ['failedBuilds', sql`SELECT count(*)::int AS n FROM templates
        WHERE state = 'failed'
          AND created_at > now() - (${cfg.buildWindowMin}::int * interval '1 minute')
          AND created_at > COALESCE(
                (SELECT (value->>'ts')::timestamptz FROM region_state
                  WHERE key = 'alert.build_failed_watermark'), '-infinity'::timestamptz)
          -- A build that was cancelled did not fail. Only the cancel route writes
          -- this phase (api/templates.ts). The note it leaves in the log is not
          -- what is read here: a step can print the same.
          AND build_phase IS DISTINCT FROM 'cancelled'
          -- A failure INSIDE a tenant RUN step is the tenant's own command
          -- exiting non-zero. That is not an incident, it is Tuesday, and it
          -- must never wake us: on 2026-08-07 a RUN pnpm install step on an image
          -- without pnpm paged as a production critical.
          --
          -- Everything else still pages, including the case that matters most:
          -- podman exiting 125 means it could not CREATE the build container at
          -- all — our host config, not their Dockerfile — which is exactly how
          -- the missing unqualified-search-registries surfaced the same day.
          AND COALESCE(build_logs, '') !~ 'while running runtime: exit status'
          -- …and the tenant's INPUTS being unusable is theirs too: an image we
          -- are not allowed to pull, a tag that does not exist, a git repo we
          -- cannot read. 2026-08-08 paged on
          -- docker.io/kortix/kortix-sandbox:selfhost-local — "requested access
          -- to the resource is denied" — where nothing on our side was wrong.
          --
          -- "did not resolve to an alias" is deliberately NOT here: that means
          -- OUR host is missing unqualified-search-registries (#499) and must
          -- keep paging. The line is who can fix it.
          AND COALESCE(build_logs, '') !~ 'requested access to the resource is denied|Requesting bearer token: invalid status code from registry 403|unauthorized: authentication required|manifest unknown|name unknown|invalid reference format|repository not found'
          -- …and so is a build without a Dockerfile whose own step failed, or whose
          -- source could not be planned (host-agent build_railpack.go; buildRetry.ts
          -- railpack_failed). Matched from the start of the last line, which the
          -- control plane writes (buildLogsForCompletion): the error in it can end
          -- with something a step printed. Railpack failing for a reason of ours is
          -- worded otherwise, and still pages.
          AND COALESCE(build_logs, '') !~ '(^|\\n)\\[build failed\\] Railpack build failed: [^\\n]*$'
          -- …and so is a Containerfile the host refused before podman ran
          -- (host-agent containerfile_guard.go; buildRetry.ts
          -- containerfile_refused). Matched on the "[build failed] <error>"
          -- line the control plane appends last (buildLogsForCompletion), so a
          -- tenant's step printing the phrase cannot silence a real failure.
          AND COALESCE(build_logs, '') !~ '\\[build failed\\] Containerfile refused( at line [0-9]+)?: [^\\n]*$'
          -- …and a build that needed more disk than its own store has (host-agent
          -- build_store.go; buildRetry.ts own_store_full), matched the same way.
          AND COALESCE(build_logs, '') !~ '\\[build failed\\] the build ran out of disk space, of which it can use [0-9]+ GiB: [^\\n]*$'
          -- …and a build that needed more memory than a build may use (host-agent
          -- build_memory.go; buildRetry.ts build_memory).
          AND COALESCE(build_logs, '') !~ '\\[build failed\\] the build needed more memory than the [0-9]+ GiB a build may use\\n*$'`],
    // A create that named a dedicated pool AND declined a fallback
    // (pool_fallback "none") is the caller's own choice, not a refusal of a
    // customer: Kortix CI probes its one-host `fast` pool that way and
    // retries on general. On 2026-10-30 those probes were 100 of 129 "refused
    // requests" while the fast host was drained, and the page read as an outage.
    // Aggregate ONLY fixed classes from the exact counted rows. Raw action,
    // reason, pool/region names and identities can contain caller text. The
    // regional cron supplies region context separately. Keep the existing
    // count, exclusions and fingerprint even while the evidence flag is off.
    ['userFacingDenials', sql`WITH affected AS (SELECT action, status, metadata FROM audit_events
        WHERE created_at > now() - make_interval(mins => ${cfg.denialWindowMin})
          AND status IN ('error', 'denied')
          AND action <> 'auth.sign_in_failed'
          AND (action LIKE '%no_capacity%' OR action LIKE '%denied%'
               OR action LIKE '%rejected%' OR action LIKE '%exhausted%'
               OR action LIKE '%_limit%')
          AND NOT (action LIKE '%no_capacity%'
                   AND metadata->>'pool_fallback' = 'none'
                   AND COALESCE(metadata->>'pool', 'general') <> 'general'))
        SELECT count(*)::int AS n,
          CASE WHEN (SELECT value = 'true'::jsonb FROM app_config WHERE key = 'flags.user_denied_evidence')
            THEN (SELECT jsonb_agg(d ORDER BY d.count DESC, d.category, d.status, d.resource, d.pool, d.fallback) FROM (
              SELECT CASE WHEN action LIKE '%no_capacity%' THEN 'no_capacity'
                          WHEN action LIKE '%denied%' THEN 'denied'
                          WHEN action LIKE '%rejected%' THEN 'rejected'
                          WHEN action LIKE '%exhausted%' THEN 'exhausted' ELSE 'limit' END AS category,
                     status,
                     CASE WHEN metadata->>'resource' IN ('cpu', 'ram', 'disk', 'gpu', 'volume_hosts', 'hosts_unavailable')
                          THEN metadata->>'resource' ELSE 'other' END AS resource,
                     CASE WHEN COALESCE(metadata->>'pool', 'general') = 'general' THEN 'general' ELSE 'dedicated' END AS pool,
                     CASE WHEN metadata->>'pool_fallback' IN ('any', 'none') THEN metadata->>'pool_fallback' ELSE 'unspecified' END AS fallback,
                     count(*)::int AS count
                FROM affected GROUP BY 1, 2, 3, 4, 5
                ORDER BY count DESC, category, status, resource, pool, fallback LIMIT 5) d)
          END AS denial_evidence FROM affected`],
    // Appended LAST on purpose: alert-cron.test.ts mocks `sql` positionally by
    // call index, so inserting a check mid-array silently reshuffles every
    // assertion after it. Order is functionally irrelevant — checks are keyed
    // by name — so new ones go on the end.
    ['hostVmLoss', sql`SELECT COALESCE(max(c), 0)::int AS n FROM (
          SELECT count(*) AS c FROM host_events
           WHERE kind = 'phantom_reaped' AND ts > now() - make_interval(mins => 10)
           GROUP BY host_id, date_trunc('minute', ts)) q`],
    // OUR OWN connection count — not a percentage of the server total.
    //
    // The first version of this alerted on total utilisation and PAGED
    // CONTINUOUSLY. Measured on prod: 21 of 25 connections, rock steady, of which
    // only 5 are ours — PlanetScale's own processes (an unnamed pool, Patroni's
    // heartbeat and REST API, two replication streams) hold 16 permanently. So
    // ~84% IS the baseline, and NO percentage threshold works: near it, it fires
    // forever; above it, there is no warning left to give.
    //
    // What we can actually act on is the control plane's colour share. It is
    // bounded by its pool budget (controlPlaneDbConnections: request pool,
    // control pool and every dedicated client) and climbs past two colours only
    // when something leaked — a colour that failed to close its pools on
    // shutdown, which is exactly the bug that caused the 2026-08-04 read-only
    // incident. Only platinum-cp-* pools are counted: alert-cron's own client,
    // the wake listener and the edge proxies share the database but are not CP
    // colours, and counting them made the fixed threshold page during a healthy
    // swap. That is a real, actionable signal; the provider's 16 is a constant
    // we cannot do anything about.
    ['ourDbConns', sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE application_name LIKE 'platinum-cp-%'`],
    // RUNNING sandboxes with no recent off-host copy. The one check here that
    // measures an OUTCOME instead of a mechanism — see BACKUP_STALE_MIN for the
    // threshold and its arithmetic.
    //
    // COALESCE(last_backup_at, created_at): a sandbox that has NEVER been backed
    // up is the worst case, not an excluded one, and its created_at is the right
    // clock for how long it has been unprotected. Exclusions mirror
    // claimDueBackups exactly — interval 0 is an explicit opt-out, pool boxes
    // are disposable, and a runtime without snapshot support (cell, wasm) is
    // never claimed — so this can never page about a sandbox the platform was
    // never going to back up. Dev 2026-09-17→30: three running cells paged
    // hourly for 13 days as "never backed up" because the runtime clause was
    // missing here.
    //
    // THE CLOCK STARTS AT THE LATER OF THE LAST COPY AND THE LAST START, and
    // that GREATEST is the whole correction. What is at risk is WORK DONE SINCE
    // THE LAST COPY, and a stopped sandbox does no work — its disk is at rest
    // behind the stop-snapshot. Ageing on the backup alone charges a sandbox for
    // the hours it spent stopped, which is time during which nothing could be
    // lost.
    //
    // PROD 2026-08-17 12:02:02Z, one RUNNING sandbox reported unprotected:
    // sbx_01KY6DGQ… had started at 12:00:10 and its backup was created at
    // 12:00:12 and finished at 12:02:46. The page landed 44 SECONDS BEFORE the
    // backup it was complaining about completed, and named a 12-hour deficit
    // for a box that had been running for 112 seconds. It was stopped for the
    // other 11 hours — a scheduled 00:00/12:00 workload.
    //
    // MEASURED over 7 days of host_commands (immutable; last_backup_at is
    // mutable and cannot answer a question about the past — the 2026-08-13
    // torn-manifest trap):
    //
    //   12,972 backups, of which 155 began >6 h after the previous one finished
    //   141 of those 155 — 91% — the sandbox was STOPPED in the gap (avg 22.0 h)
    //    14 of those 155 the sandbox RAN the whole gap (avg 40.4 h)
    //   329.9 min/week spent in-flight while matching the old predicate
    //
    // So the old clock was wrong 91% of the time it fired. The 14 real ones are
    // 11 boxes whose backups all resumed within seven minutes of each other on
    // 08-13 18:56–19:03 (the 08-11→08-13 outage) plus 3 historical: every one
    // still fires under the new clock, because a sandbox that RAN the gap has a
    // started_at older than its last backup and GREATEST picks the backup.
    //
    // AN IN-FLIGHT BACKUP IS DELIBERATELY NOT EXCLUDED. It looks like the
    // obvious second clause and it is wrong: a sandbox that ran 7 h without a
    // copy is genuinely 7 h unprotected, and starting a backup does not
    // retroactively protect those hours. Suppressing it would blind the alert at
    // the exact moment the deficit is being remedied.
    //
    // A ROOT-VOLUME SANDBOX IS NOT UNPROTECTED. Its root disk is a volume that
    // commits continuously and IS the off-host copy, so claimDueBackups
    // (reconciler.ts) never backs it up: it excludes a live volume_mounts row
    // at mount_path '/'. Without the same clause here, every root-volume box
    // pages from FIRST_BACKUP_AFTER_MIN onward, for ever. Prod 2026-11-05: the
    // only "stale" sandbox was one, re-paging hourly since 11-04 22:08, and its
    // detail lateral read all 27,569 of its host_commands (18,572 pages, 3.9 s)
    // every 2 minutes, the largest disk read on the database.
    ['staleBackups', sql`SELECT count(*)::int AS n FROM sandboxes
        WHERE state = 'running' AND deleted_at IS NULL
          AND runtime IN ${sql([...BACKUP_ELIGIBLE_RUNTIMES])}
          AND backup_interval_min > 0
          AND (metadata->>'pool') IS DISTINCT FROM 'true'
          AND NOT EXISTS (SELECT 1 FROM volume_mounts rm WHERE rm.sandbox_id = sandboxes.id AND rm.mount_path = '/' AND rm.unmounted_at IS NULL)
          AND GREATEST(COALESCE(last_backup_at, created_at),
                       COALESCE(started_at, created_at)) < now() - make_interval(mins =>
                GREATEST(${BACKUP_STALE_MIN}::int,
                         backup_interval_min * ${BACKUP_STALE_INTERVAL_MULTIPLE}::int))`],

    // ── DISK EQUILIBRIUM: how many days until the fullest host hits the valve ──
    //
    // Every other disk check here is a LEVEL: fullHosts at a percentage,
    // diskCritical at 92%. A level tells you the day it is already too late.
    // On 2026-08-17 nobody was told anything until a human asked "why is
    // storage this high" — the fleet was at 63/62/52% and filling at a measured
    // 1281 GiB/day (10-min window) / 1408 GiB/day (2-hour cross-check), which is
    // 4 days of headroom, and every level check was green.
    //
    // So this measures the DERIVATIVE, against an anchor sample kept in
    // app_config. There is no disk time series anywhere — host_events holds
    // discrete events only — and a fixed-size anchor row is deliberately chosen
    // over a samples table so this can never become its own retention incident
    // (billing_events reached 999 MB that way).
    //
    // THE ANCHOR MUST BE OLD ENOUGH TO MEAN SOMETHING. alert-cron ticks every
    // ~2 min; a 2-minute delta is one backup landing. The rate is only computed
    // once the anchor is at least DISK_ANCHOR_MIN_H old, and the anchor rolls
    // forward when it is used, so the reported rate is a 6h+ trailing average.
    //
    // INVERTED, like fleetSlots: no anchor, too young an anchor, a shrinking
    // fleet, or a malformed row all yield Infinity — "no trend known" — because
    // the failure mode of a capacity alert must be silence, not a false page.
    // Shrinking matters in practice: the nightly cas-gc sweep and the reap that
    // #685 unblocks both drop usage hard, and a negative rate must not project
    // a negative deadline.
    //
    // The rate is the FLEET's, so each host is charged its share of it by
    // capacity: a host with 1/n of the fleet's bytes gets 1/n of the growth,
    // and the deadline is the host whose headroom, as a share of its own disk,
    // is smallest. Dividing one host's headroom by the whole fleet's growth
    // put all of it on that host: prod 2026-11-29 paged "~0.1 days" for a
    // 1.7 TiB host at 65% beside six 6.8 TiB hosts, while the fleet was
    // shrinking under cas-gc a few hours later.
    ['diskDaysToValve', sql`
      WITH cur AS (
        SELECT md5(string_agg(id || ':' || (metadata->'diskUsage'->>'fsTotalBytes')::numeric::text, ',' ORDER BY id)) AS fleet,
               SUM((metadata->'diskUsage'->>'fsTotalBytes')::numeric
                   - (metadata->'diskUsage'->>'fsAvailBytes')::numeric) AS used,
               SUM((metadata->'diskUsage'->>'fsTotalBytes')::numeric)   AS total,
               MIN(((metadata->'diskUsage'->>'fsAvailBytes')::numeric
                    - (metadata->'diskUsage'->>'fsTotalBytes')::numeric * 0.15)
                   / (metadata->'diskUsage'->>'fsTotalBytes')::numeric) AS worst_headroom
          FROM hosts
         WHERE state = 'ready'
           AND metadata->'diskUsage'->>'fsTotalBytes' IS NOT NULL
           AND (metadata->'diskUsage'->>'fsTotalBytes')::numeric > 0
      ), anchor AS (
        SELECT (value->>'used')::numeric AS used, value->>'fleet' AS fleet,
               (value->>'ts')::timestamptz AS ts
          FROM region_state WHERE key = 'alert.disk_anchor'
      )
      SELECT CASE
               WHEN cur.used IS NULL THEN 'Infinity'
               WHEN anchor.ts IS NULL THEN 'Infinity'
               -- Aggregate bytes are comparable only for the same hosts and disks.
               -- A legacy anchor has no identity and must first be re-sampled.
               WHEN COALESCE((SELECT value = 'true'::jsonb FROM app_config
                              WHERE key = 'flags.disk_anchor_same_fleet'), false)
                    AND anchor.fleet IS DISTINCT FROM cur.fleet THEN 'Infinity'
               WHEN anchor.ts > now() - (${DISK_ANCHOR_MIN_H}::int * interval '1 hour') THEN 'Infinity'
               WHEN cur.used <= anchor.used THEN 'Infinity'
               -- Already AT or past the valve: diskCritical and fullHosts own
               -- that regime and this check is about LEAD TIME, so it stands
               -- down rather than emitting 0. It also keeps 0 from ever being a
               -- legitimate value of this metric — see the guard in evaluate().
               WHEN cur.worst_headroom <= 0 THEN 'Infinity'
               ELSE round(
                 cur.worst_headroom * cur.total
                 / ((cur.used - anchor.used)
                    / (EXTRACT(EPOCH FROM (now() - anchor.ts)) / 86400.0)), 2)::text
             END AS n
        FROM cur LEFT JOIN anchor ON true`],
    // WHICH host runs out first, how fast, and how much is left — so the page is
    // an answer, not a prompt to go and measure.
    ['diskTrendDetail', sql`
      WITH anchor AS (
        SELECT (value->>'used')::numeric AS used, (value->>'ts')::timestamptz AS ts
          FROM region_state WHERE key = 'alert.disk_anchor'
      ), per_host AS (
        SELECT h.public_ip,
               round(100 * (1 - (h.metadata->'diskUsage'->>'fsAvailBytes')::numeric
                              / (h.metadata->'diskUsage'->>'fsTotalBytes')::numeric), 1) AS pct,
               round(((h.metadata->'diskUsage'->>'fsAvailBytes')::numeric
                      - (h.metadata->'diskUsage'->>'fsTotalBytes')::numeric * 0.15)
                     / 1073741824) AS gib_left
          FROM hosts h
         WHERE h.state = 'ready'
           AND h.metadata->'diskUsage'->>'fsTotalBytes' IS NOT NULL
           AND (h.metadata->'diskUsage'->>'fsTotalBytes')::numeric > 0
      )
      SELECT COALESCE(string_agg(
               public_ip || ' ' || pct || '% (' || gib_left || ' GiB to the valve)', ', '
               ORDER BY gib_left), '')::text AS n
        FROM per_host`],
    // ── WE DESTROYED RECOVERABLE CUSTOMER DATA ───────────────────────────────
    //
    // The exact condition, not a proxy for it: a sandbox_deletions row whose
    // had_backup is true (the trigger froze "a completed backup existed" at the
    // instant of the tombstone, so it stays answerable after the S3 object is
    // gone) written by a path that was NOT a user asking.
    //
    // Nothing paged on 2026-08-12 when the reconciler deleted
    // sbx_01KZP370WDB8DGYNAQM1B875VR — 4.87 GB backup, 14 clean start/stop
    // cycles, parked by the customer 88 minutes earlier. A customer told us,
    // thirty hours later.
    //
    // THE PREDICATE IS NARROWER THAN IT LOOKS, AND HAD TO BE. "had_backup AND a
    // non-empty error_message" is the obvious formulation and it is ADJACENT to
    // what it names — this repo's recurring alert defect. Measured over the
    // ledger's whole life (2026-08-01 22:05 → 2026-08-13): that predicate
    // matches 18 rows, and 12 of them are the auto_delete_days RETENTION sweep
    // tombstoning archived rows that happen to still carry a stale
    // error_message from some earlier failure. A customer-configured retention
    // expiring on schedule is not us destroying anything. In the last 24 hours
    // the naive predicate matched 6 and the true one matched 0 — it would have
    // paged six times on its first day, for a policy working correctly, and
    // been muted within the week.
    //
    // prev_state='archived' is the exclusion because it is EXACTLY that sweep:
    // all 54 ledger rows with prev_state='archived' were written by that one
    // statement, and that statement has never written any other prev_state.
    //
    // What remains — 6 events over the ledger's whole life, 0.60/day — is the
    // real thing: rows in failed-start / starting / stopped that the platform
    // deleted out from under a live backup. Four of the six have already been
    // un-deleted by the recovery this incident started, which is exactly the
    // window this alert exists to open. Threshold 1, no watermark, no smoothing:
    // one is an incident, and the re-notify gate already stops it repeating.
    //
    // 60-minute window: the cron ticks every 2 min, so a burst is still reported
    // on the next runs rather than vanishing between ticks, and the gate holds
    // the repeat unless the count grows.
    // ── AND NOW THE HARD DELETES TOO (#0044) ─────────────────────────────────
    //
    // Until migration 0044 the ledger fired on UPDATE OF deleted_at only, so this
    // alert could see the RECOVERABLE case and was blind to the UNRECOVERABLE
    // one: a hard `DELETE FROM sandboxes` wrote no ledger row, so the most
    // destructive path on the platform was also the one that never paged.
    //
    // hard_deleted rows are admitted WITHOUT the error_message test. That test
    // exists to separate "the platform destroyed this" from "a user asked", and
    // for a hard delete there is nothing to separate: no user-facing path hard-
    // deletes a sandbox. Grep of every DELETE against sandboxes in apps/api
    // (2026-08-14) returns three statements, all in reconciler.ts, all system —
    // plus the case that is in no file at all, an operator typing DELETE at a
    // prod psql prompt, which leaves error_message empty and is precisely what
    // must page loudest.
    //
    // AND NO prev_state='archived' EXCLUSION IS NEEDED HERE, because the 60-min
    // window already does that work — which is why deleted_at is COALESCEd to
    // statement_timestamp() only when the row was NOT already a tombstone:
    //   • retention purge (30 d / 90 d): the row's deleted_at is ≥30 days old, so
    //     it can never enter this window. Objects reaped on schedule, by design.
    //   • a LIVE row hard-deleted: deleted_at is now. Always in the window.
    // The discriminator is the mechanism itself, not a proxy for it, and it costs
    // no extra predicate.
    // AND THE USER DID NOT ASK. This alert says, in its own words, "not a user
    // delete" — so it has to be able to tell. error_message <> '' cannot: it
    // means the SANDBOX carried an error, which is true of every box a customer
    // deletes after a failed start, and that is a common way for a sandbox to
    // end its life.
    //
    // PROD 2026-08-17 14:14:20Z paged exactly that. sbx_01KZGZQ6WD… failed to
    // start at 14:11:22 on a duplicate-guest-IP refusal (see #681), the customer
    // retried into three 503s over two minutes, then read its secrets, wrote
    // them somewhere safe, and issued DELETE /v1/sandboxes/… at 14:13:27 — 200,
    // their own org, their own API key. The page told an operator the PLATFORM
    // had destroyed recoverable customer data. It had not.
    //
    // The audit log carries the distinction the ledger cannot: a user delete
    // writes action='sandbox.delete' with actor_type='api_key' (or a user),
    // while everything the platform does to a sandbox is actor_type='system'
    // under a host.* action. So: exclude a deletion a user is recorded as
    // having asked for.
    //
    // MEASURED over 30 days before shipping, because narrowing an alert that
    // exists to catch data loss is the dangerous direction:
    //
    //   7 ledger rows matched the old predicate
    //   1 had a user-actor sandbox.delete (today's false page)
    //   6 did not — every one still fires
    //
    // and specifically sbx_01KZP370WDB8DGYNAQM1B875VR, the 2026-08-12
    // reconciler deletion this whole check was built for, has ZERO user-actor
    // delete events and is unaffected.
    //
    // ±5 min, not an exact timestamp: the audit buffer flushes on a 2 s timer,
    // so the row lands seconds after the ledger row, not in the same instant.
    // If the audit write is ever LOST the deletion reads as platform-caused and
    // pages — the correct direction to fail for a data-loss alert.
    // sbx_del_backup_deleted_idx (deleted_at, partial on had_backup) answers
    // the hour for this and destroyedDetail; without it each was a seq scan of
    // the whole ledger every run (alert-cron.deletions-index.test.ts).
    ['restorableDestroyed', sql`SELECT count(*)::int AS n FROM sandbox_deletions d
        WHERE had_backup
          AND deleted_at > now() - make_interval(mins => 60)
          AND (hard_deleted
               OR (COALESCE(error_message, '') <> '' AND prev_state IS DISTINCT FROM 'archived'))
          AND NOT EXISTS (SELECT 1 FROM audit_events a
                           WHERE a.resource_id = d.sandbox_id
                             AND a.action = 'sandbox.delete'
                             AND a.actor_type IS DISTINCT FROM 'system'
                             AND a.created_at BETWEEN d.deleted_at - interval '5 min'
                                                  AND d.deleted_at + interval '5 min')`],
    // WHICH sandbox, WHICH org, and WHY — so the page carries everything needed
    // to run the restore, instead of sending someone to psql to find out whether
    // customer data is on a clock. For a hard delete there IS no row left to look
    // up, so the page carries the S3 key: it is the only remaining handle on the
    // data, and the 99 orphaned objects on prod are what "no handle" looks like.
    ['destroyedDetail', sql`SELECT COALESCE(string_agg(
            sandbox_id || ' (' || COALESCE(org_id, 'org?') || ', '
              || CASE WHEN hard_deleted THEN 'HARD DELETE, backup=' || COALESCE(backup_s3_key, '-') || ', ' ELSE '' END
              || left(COALESCE(error_message, '?'), 60) || ')', ', '
            ORDER BY deleted_at), '')::text AS n
        FROM sandbox_deletions d
       WHERE had_backup
         AND deleted_at > now() - make_interval(mins => 60)
         AND (hard_deleted
              OR (COALESCE(error_message, '') <> '' AND prev_state IS DISTINCT FROM 'archived'))
         AND NOT EXISTS (SELECT 1 FROM audit_events a
                          WHERE a.resource_id = d.sandbox_id
                            AND a.action = 'sandbox.delete'
                            AND a.actor_type IS DISTINCT FROM 'system'
                            AND a.created_at BETWEEN d.deleted_at - interval '5 min'
                                                 AND d.deleted_at + interval '5 min')`],
    // WHICH sandboxes are unprotected — not just how many.
    //
    // PROD 2026-08-16: this alert fired ten times and named nobody. It shipped a
    // SELECT for the operator to run, and by the time anyone ran it the answer
    // was gone: the two sandboxes it counted at 13:33:56Z (18.3 h and 17.5 h
    // since their last off-host copy) stopped at 13:35, two minutes later. The
    // page was CORRECT and completely unactionable, which is how a real signal
    // gets learned as noise.
    //
    // It also defeats after-the-fact investigation, because the recommended
    // query filters state='running' AS IT IS NOW. Run it late and every
    // sandbox that has since stopped vanishes, so a true page reads as a false
    // one — I made exactly that mistake before finding these two.
    //
    // The predicate below is the SAME one as the staleBackups count, verbatim.
    // They must never disagree: a body that names 3 boxes under a headline of 2
    // is worse than no body, and drift between a count and its explanation is
    // its own bug class. The suite pins them together.
    //
    // AND WHY. Prod 2026-09-17: a sandbox on node-6 paged at 6.0h and 7.0h with
    // only id/host/hours, while every backup of it had been refused by the
    // frozen-capture integrity gate (guest ext4 damaged when the host disk hit
    // 100%) — a condition no retry heals. The lateral appends the count of
    // exhausted backup chains since the clock started and the last one's error.
    // An aggregate lateral always yields exactly one row, so it cannot change
    // the row set the shared predicate selects.
    //
    // THE PREDICATE RUNS FIRST, behind OFFSET 0. The lateral walks every
    // command of its sandbox through host_commands_sbx_idx and filters op and
    // status row by row; the planner prices that at ~9 rows and joined it
    // BEFORE the volume_mounts anti-join. Prod 2026-11-05, one root-volume box
    // with 27,569 commands: 3.9-12.7 s and 18.5k pages read per run, for a row
    // the anti-join then discarded. Fenced: 2.95 ms, nothing read from disk.
    // The subquery keeps the name `sandboxes`, so the lateral and the shared
    // predicate read exactly as before.
    ['staleBackupDetail', sql`SELECT COALESCE(string_agg(
            id || ' (' || COALESCE(host_id, 'host?') || ', '
              || round((EXTRACT(EPOCH FROM (now() - GREATEST(COALESCE(last_backup_at, created_at),
                                                             COALESCE(started_at, created_at)))) / 3600)::numeric, 1)
              || 'h running since ' || CASE WHEN last_backup_at IS NULL THEN 'CREATE, never backed up' ELSE 'last backup' END
              || CASE WHEN f.n > 0
                      THEN '; ' || f.n || ' failed chain(s) since, last: '
                           || left(regexp_replace(COALESCE(f.last_err, '?'), '\\s+', ' ', 'g'), 220)
                      ELSE '' END
              || ')', ', '
            ORDER BY GREATEST(COALESCE(last_backup_at, created_at), COALESCE(started_at, created_at))), '')::text AS n
        FROM (SELECT * FROM sandboxes
       WHERE state = 'running' AND deleted_at IS NULL
         AND runtime IN ${sql([...BACKUP_ELIGIBLE_RUNTIMES])}
         AND backup_interval_min > 0
         AND (metadata->>'pool') IS DISTINCT FROM 'true'
         AND NOT EXISTS (SELECT 1 FROM volume_mounts rm WHERE rm.sandbox_id = sandboxes.id AND rm.mount_path = '/' AND rm.unmounted_at IS NULL)
         AND GREATEST(COALESCE(last_backup_at, created_at),
                      COALESCE(started_at, created_at)) < now() - make_interval(mins =>
               GREATEST(${BACKUP_STALE_MIN}::int,
                        backup_interval_min * ${BACKUP_STALE_INTERVAL_MULTIPLE}::int))
             OFFSET 0) sandboxes
        LEFT JOIN LATERAL (
              SELECT count(*)::int AS n,
                     (array_agg(c.error_message ORDER BY c.finished_at DESC))[1] AS last_err
                FROM host_commands c
               WHERE c.sandbox_id = sandboxes.id
                 AND c.op = 'sandbox.backup'
                 AND c.status = 'failed'
                 AND c.attempts >= c.max_attempts
                 AND c.finished_at > GREATEST(COALESCE(sandboxes.last_backup_at, sandboxes.created_at),
                                              COALESCE(sandboxes.started_at, sandboxes.created_at))) f ON true`],

    // ── THE COMPACT-READ BOUNDARY: USAGE COUNTED BY NEITHER REPRESENTATION ──
    //
    // The predicates are written out here rather than imported from
    // src/billingCutover.ts on purpose, and it is the same trade every other
    // check in this file makes (see ramAllocRatio): importing that module pulls
    // in the config registry and the control-plane connection pool, so this
    // 2-minute cron would open a second pool against the same database to read
    // three counts. The queries below are pinned against the real schema by
    // alert-cron-queries.int.test.ts and against the real product behaviour by
    // billingSentinel.int.test.ts, which drives THIS gather() over a fixture the
    // sentinel also reports.
    //
    // THE BOUNDARY IS READ FROM THE ROW, and defensively. `value #>> '{}'`
    // yields the bare string for the encoding performCutover writes (drizzle
    // binds the parameter as text), but a value written through postgres.js is
    // JSON-encoded a second time and the same extraction still carries its
    // quotes — see boundaryLiteral in billingCutover.ts. An unstripped quote
    // makes the ::timestamptz cast raise, which would degrade the check to 0
    // and take the alarm down silently on exactly the fleets that have cut over.
    //
    // Every one of the three is DRIVEN by `b`, so on a fleet that has not cut
    // over there is nothing to drive them: the first two cross-join to zero rows
    // and the third's aggregates are InitPlans behind an empty scan. Verified in
    // EXPLAIN ANALYZE — every sub-aggregate reports "never executed" — so this
    // costs one indexed lookup on app_config, not four scans, on every fleet
    // that never sets a boundary.
    ['cutoverUncoveredRows', sql`
      WITH b AS (
        SELECT trim(both '"' from (value #>> '{}'))::timestamptz AS c
          FROM app_config WHERE key = 'billing.compact_read_from'
      )
      SELECT count(*)::int AS n
        FROM billing_events be, b
       WHERE be.event_type = 'sandbox.uptime'
         -- Bounded by the 30-minute window, not by the age of the boundary: this
         -- must page on a bleed that is happening NOW, and re-counting every
         -- orphaned row since the cutover would make one bad hour alert forever.
         --
         -- Two bounds, not one GREATEST(b.c, now() - 30m). The planner cannot see
         -- through a GREATEST over a CTE column: it estimated ~1M rows for this
         -- 30-minute window and answered with a merge anti join that sorted all
         -- 6.4M billing_usage_segments rows (prod 2026-10-28: 29 s on every run,
         -- cancelled by the check budget). Same rows; now an index range on ts
         -- and one segment probe per row: 685 ms on the same database.
         AND be.ts > now() - interval '30 minutes'
         AND be.ts > COALESCE(b.c, '-infinity')
         AND NOT EXISTS (
           SELECT 1 FROM billing_usage_segments g
            WHERE g.sandbox_id = be.sandbox_id
              AND g.bill_state = CASE WHEN be.size_class = 'storage' THEN 'storage' ELSE 'compute' END
              -- STRICTLY before. A real settlement's segment starts strictly
              -- below the ts its rows carry; the settlement FOLLOWING an
              -- orphaned one starts exactly AT it, so a non-strict test would
              -- let that later span retroactively hide the very row this exists
              -- to find.
              AND g.started_at < be.ts
              AND COALESCE(g.ended_at, g.settled_through) >= be.ts)`],
    // A segment that COUNTS (settled_through >= C) but STARTED below the
    // boundary absorbed settlements from both sides, so the raw rows for its
    // lower half are being counted too. settle_count > 1 is what makes this
    // exact: ONE settlement may legitimately straddle the boundary — the
    // interval that was open when it arrived — and the writer isolates that one.
    ['cutoverStraddling', sql`
      WITH b AS (
        SELECT trim(both '"' from (value #>> '{}'))::timestamptz AS c
          FROM app_config WHERE key = 'billing.compact_read_from'
      )
      SELECT count(*)::int AS n
        FROM billing_usage_segments g, b
       WHERE g.settled_through >= b.c AND g.started_at < b.c AND g.settle_count > 1
         -- Open, or closed within the last hour (SEGMENT_CHECK_WINDOW below).
         AND (g.ended_at IS NULL OR g.ended_at > now() - interval '1 hour')`],
    // The writer invariants. Before the cutover a breach is caught by the
    // pre-flight and the raw rows are still authoritative; after it, the
    // segments ARE the record, and nothing else looks at these again.
    //
    // One open segment per (sandbox, bill_state): billing_usage_segments_open_res_uniq
    // (0074) refuses a second while it is valid, so only a missing or invalid
    // index is read as "count them". Counting every run re-read all open
    // segments (never all-visible, so heap fetches for each): prod 2026-11-03,
    // 67,216 rows, 19,930 buffers (10,484 from disk), 2.3 s of this check's
    // 3.0 s, every 2 minutes (alert-cron.segment-invariants.int.test.ts).
    ['segmentInvariantBreaches', sql`
      WITH b AS (
        SELECT trim(both '"' from (value #>> '{}'))::timestamptz AS c
          FROM app_config WHERE key = 'billing.compact_read_from'
      )
      SELECT COALESCE((SELECT
          (SELECT CASE
             WHEN EXISTS (SELECT 1 FROM pg_index i
                           WHERE i.indexrelid = to_regclass('billing_usage_segments_open_res_uniq')
                             AND i.indisunique AND i.indisvalid AND i.indisready
                             AND pg_get_indexdef(i.indexrelid) LIKE '%(sandbox_id, bill_state) WHERE (ended_at IS NULL)')
             THEN 0
             ELSE (SELECT count(*) FROM (SELECT sandbox_id, bill_state FROM billing_usage_segments
                    WHERE ended_at IS NULL GROUP BY 1, 2 HAVING count(*) > 1) d)
           END)
        + (SELECT count(*) FROM billing_usage_segments
            WHERE ended_at IS NOT NULL AND ended_at <> settled_through
              AND ended_at > now() - interval '1 hour')
        -- Two invariants over the same rows (open, or closed in the last hour):
        -- one read of them, not two (each was ~13k buffers on prod).
        + (SELECT count(*) FILTER (WHERE billed_secs > EXTRACT(EPOCH FROM (settled_through - started_at)))
                + count(*) FILTER (WHERE close_reason IS DISTINCT FROM 'cap'
                                     AND EXTRACT(EPOCH FROM (COALESCE(ended_at, settled_through) - started_at)) - billed_secs
                                         > settle_count)
             FROM billing_usage_segments
            WHERE ended_at IS NULL OR ended_at > now() - interval '1 hour')
        FROM b), 0)::int AS n`],
    // THE ONE CHECK HERE THAT IS NOT AN INFERENCE, and the only one that can see
    // an 'accumulators'-mode offender at all: that build writes no raw row and no
    // segment, so the three above have nothing to count. This counts settlements
    // the DATABASE refused — see trg_billing_refuse_unstamped_settlement.
    //
    // NOT driven by `b` like the others, and deliberately so: the trigger already
    // arms itself on the boundary, so a row here can only exist above one, and
    // making the alert depend on the boundary a second time would silence it in
    // exactly the state a rollback creates (boundary withdrawn, offending process
    // still live and about to be re-armed). On a fleet that never cut over the
    // table is empty and this is one index-only scan of nothing.
    ['writerFenceHits', sql`
      SELECT count(*)::int AS n FROM billing_writer_fence_hits
       WHERE refused_at > now() - interval '30 minutes'`],
    // THE FENCE ITSELF, and only once the boundary is set -- below it an
    // unstamped writer is legitimate, so a missing fence is not a finding and
    // every pre-cutover fleet and dev database would page forever.
    //
    // Counts the ways the fence is NOT usable, so 0 is healthy like every other
    // metric here. Migrations run as the app role, which means that role can DROP
    // or DISABLE the trigger and a drizzle-kit push from an older checkout would
    // drop the evidence table underneath it. The readiness gate checks this once,
    // at activation; after that nothing did.
    ['fenceMissing', sql`
      SELECT (CASE WHEN NOT EXISTS (SELECT 1 FROM app_config
                                     WHERE key = 'billing.compact_read_from'
                                       AND btrim(btrim(coalesce(value #>> '{}', ''), '"')) <> '')
                   THEN 0
                   WHEN NOT EXISTS (SELECT 1 FROM pg_trigger
                                     WHERE tgname = 'trg_billing_refuse_unstamped_settlement'
                                       AND tgrelid = 'sandbox_billing_watermark'::regclass
                                       AND NOT tgisinternal
                                       AND tgenabled = 'A')
                   THEN 1 ELSE 0 END)::int AS n`],
    // THE SAMPLER'S SCAN BUDGET, as a percentage. The candidate predicate is the
    // sampler's own (billingflags.bill_storage decides whether 'stopped' counts,
    // read from app_config exactly as the sampler reads it), so this is what the
    // next cycle will actually try to read — not an approximation of it.
    //
    // Zero-shape rows are excluded on both sides: the sampler skips them because
    // they meter nothing, so counting them here would raise the alarm over rows
    // that were never going to consume a slot.
    ['billingSampleCeilingPct', sql`
      WITH f AS (
        SELECT COALESCE(btrim(btrim(COALESCE(value #>> '{}', ''), '"')), 'false') = 'true' AS bill_storage
          FROM app_config WHERE key = 'flags.bill_storage'
      ), c AS (
        SELECT count(*)::bigint AS n
          FROM sandboxes s
          JOIN sandbox_billing_watermark w ON w.sandbox_id = s.id AND w.finalized_at IS NULL
          LEFT JOIN f ON true
         WHERE s.deleted_at IS NULL
           AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'
           AND (s.state IN ('running', 'stopping')
                OR (COALESCE(f.bill_storage, false) AND s.state = 'stopped'))
           -- Byte-for-byte the sampler's own billable-shape test, both arms:
           -- compute needs a compute state AND a cpu/ram shape, storage needs
           -- the flag AND a disk. OR-ing the three columns would count a stopped
           -- box with vCPUs and no disk, which is billable for neither.
           AND ((s.state IN ('running', 'stopping') AND (COALESCE(s.cpu, 0) > 0 OR COALESCE(s.ram_mb, 0) > 0))
                OR (COALESCE(f.bill_storage, false) AND COALESCE(s.disk_gb, 0) > 0))
      )
      SELECT (c.n * 100 / GREATEST(${SAMPLE_CEILING}::bigint, 1))::int AS n FROM c`],
    // THE CONSEQUENCE, and the check that also covers a sampler which is simply
    // not running. MAX(age) rather than MIN(watermark) so one number covers both
    // resources; storage includes 'stopped', which the compute side must not.
    // Two checks, so the cheap compute arm runs every time and only the storage
    // arm is a SLOW_CHECKS member (#3290). foldDerived takes their max as
    // billingUnsettledSec, which the alert and every reader keep using.
    // GREATEST with billable_since: settlement bills a sandbox that just
    // left a parked state from that instant, so its frozen watermark is not
    // a backlog and must not page.
    ['billingUnsettledComputeSec', sql`
      SELECT COALESCE(
        (SELECT EXTRACT(EPOCH FROM (now() - MIN(GREATEST(w.billed_through, COALESCE(s.billable_since, w.billed_through)))))::int
           FROM sandbox_billing_watermark w
           JOIN sandboxes s ON s.id = w.sandbox_id
          WHERE w.finalized_at IS NULL AND s.deleted_at IS NULL
            AND s.state IN ('running', 'stopping')
            -- Warm-pool VMs: the sampler's candidate query excludes them by this
            -- exact predicate, so their watermark never moves and would page
            -- with the pool VM's age on a fleet whose settlement is healthy.
            AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'
            AND (COALESCE(s.cpu, 0) > 0 OR COALESCE(s.ram_mb, 0) > 0)),
      0)::int AS n`],
    // An archived box is settled every ARCHIVED_SETTLE_SECS, so it is
    // credited that long before it counts as behind.
    ['billingUnsettledStorageSec', sql`
      WITH f AS (
        SELECT COALESCE(btrim(btrim(COALESCE(value #>> '{}', ''), '"')), 'false') = 'true' AS bill_storage
          FROM app_config WHERE key = 'flags.bill_storage'
      )
      SELECT COALESCE(
        (SELECT EXTRACT(EPOCH FROM (now() - MIN(GREATEST(COALESCE(w.storage_billed_through, w.billed_through),
                                                         COALESCE(s.billable_since, w.storage_billed_through, w.billed_through))
                                                + CASE WHEN s.state = 'archived'
                                                       THEN make_interval(secs => ${ARCHIVED_SETTLE_SECS}::int)
                                                       ELSE interval '0' END)))::int
           FROM sandbox_billing_watermark w
           JOIN sandboxes s ON s.id = w.sandbox_id, f
          WHERE f.bill_storage AND w.finalized_at IS NULL AND s.deleted_at IS NULL
            AND s.state IN ('running', 'stopping', 'stopped', 'archived')
            AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'
            AND COALESCE(s.disk_gb, 0) > 0),
      0)::int AS n`],
    // The evaluator's own heartbeat. 0 when the key has never been written —
    // a fleet with no spend limits configured never runs the sweep's notify
    // half, and that is not an incident.
    ['spendGateStaleSec', sql`
      SELECT COALESCE((
        SELECT EXTRACT(EPOCH FROM (now() - btrim(btrim(value #>> '{}'), '"')::timestamptz))::int
          FROM app_config WHERE key = 'billing.spend_gate_evaluated_at'), 0)::int AS n`],
    // ── shadow-usage retention ──────────────────────────────────────────────
    //
    // The retention WINDOW IN FORCE is not the configured one. It is the
    // configured one raised to two floors: the aggregator's deduplication
    // window plus a margin (a row that can still be resent must still exist),
    // and the reconciliation lookback (a period still being re-checked still
    // needs its rows). The floors are re-derived here rather than read from the
    // control plane because this cron is the thing that still reports when the
    // control plane is the component that is wedged. Over-estimating the window
    // can only make this alert LATER, never spurious.
    //
    // Both checks cost one index probe: min(delivered_at) over the partial index
    // (delivered_at) WHERE state = 'delivered'. That stays O(log n) on the
    // hundreds of millions of rows this alert exists to prevent -- a check that
    // gets more expensive as the backlog grows is a check that gets disabled on
    // the day it matters.
    ['usageExportRetentionLagSec', sql`
      WITH w AS (
        SELECT days, GREATEST(
                 days * 86400,
                 ${cfg.usageExportDedupHours} * 3600 + 2 * 86400,
                 lookback_h * 3600)::bigint AS window_s
          FROM (SELECT
            COALESCE((SELECT btrim(value #>> '{}', '"')::numeric FROM app_config
                       WHERE key = 'limits.usage_export_retention_days'), 0) AS days,
            COALESCE((SELECT btrim(value #>> '{}', '"')::numeric FROM app_config
                       WHERE key = 'limits.usage_export_reconcile_lookback_hours'), 6) AS lookback_h) c
      )
      SELECT (CASE WHEN w.days <= 0 THEN 0 ELSE GREATEST(0,
                COALESCE(EXTRACT(EPOCH FROM (now() - (SELECT min(delivered_at)
                  FROM billing_usage_outbox
                 WHERE state = 'delivered' AND delivered_at IS NOT NULL)))::bigint, 0)
                - w.window_s) END)::int AS n
        FROM w`],
    ['usageExportUnprunedAgeSec', sql`
      SELECT (CASE WHEN c.capture <> 'true' OR c.days > 0 THEN 0 ELSE
                COALESCE(EXTRACT(EPOCH FROM (now() - (SELECT min(delivered_at)
                  FROM billing_usage_outbox
                 WHERE state = 'delivered' AND delivered_at IS NOT NULL)))::bigint, 0)
              END)::int AS n
        FROM (SELECT
          COALESCE((SELECT btrim(value #>> '{}', '"') FROM app_config
                     WHERE key = 'flags.usage_export_capture_enabled'), 'false') AS capture,
          COALESCE((SELECT btrim(value #>> '{}', '"')::numeric FROM app_config
                     WHERE key = 'limits.usage_export_retention_days'), 0) AS days) c`],
    // A stop the host never finished. 2026-09-15: four sandboxes sat in
    // 'stopping' for 30+ minutes on node-4 — the host-agent's stop was queued
    // behind the previous stop's S3 push, the CP's command timed out
    // ("host-agent crash?"), and the only page was the tenant's. The state
    // has no entry timestamp (stopped_at belongs to the PREVIOUS stop and a
    // fresh stop leaves it NULL), so the age is the FIRST sandbox.stop
    // command issued after the sandbox last came up — not the newest, which
    // the reconciler re-enqueues every five minutes and would reset the clock.
    ['stuckStopping', sql`SELECT count(*)::int AS n FROM sandboxes s
        WHERE s.deleted_at IS NULL AND s.state = 'stopping'
          AND (SELECT min(c.created_at) FROM host_commands c
                WHERE c.sandbox_id = s.id AND c.op = 'sandbox.stop'
                  AND c.created_at > COALESCE((SELECT max(c2.created_at) FROM host_commands c2
                        WHERE c2.sandbox_id = s.id
                          AND c2.op IN ('sandbox.create','sandbox.start','sandbox.resume','sandbox.unarchive',
                                        'sandbox.restore','sandbox.restore_from_backup','sandbox.fetch_snap')),
                        '-infinity'::timestamptz))
              < now() - make_interval(mins => ${cfg.stuckStoppingMin})`],
    // Volumes v1. Appended last so the positional suite keeps binding every
    // earlier check to the metric it always did. Each degrades to a failed
    // check (never a page) on a database without the volume tables.
    ['volUnflushedStale', sql`SELECT count(*)::int AS n FROM volume_mounts
        WHERE state = 'unflushed' AND unmounted_at IS NULL
          AND updated_at < now() - make_interval(mins => ${cfg.volUnflushedMin})`],
    // A parked job its mount has committed again (superseded_at) is no longer
    // data at risk, and one on a deleted volume never will be.
    ['volMergeFailed', sql`SELECT count(*)::int AS n FROM volume_merge_jobs j
        WHERE j.state = 'failed' AND j.superseded_at IS NULL
          AND EXISTS (SELECT 1 FROM volumes v WHERE v.id = j.volume_id AND v.deleted_at IS NULL)`],
    // How long a volume's merge FIFO has gone without progress: since its
    // oldest waiting job was queued or its last job merged, whichever is
    // later. A busy volume that keeps merging (a job requeued because head
    // moved, a batch behind another) is not stuck; a FIFO head that fails
    // and backs off, or no gateway at all, stops every merge and still
    // counts. A deleted volume's jobs never merge and nobody waits on them.
    ['volMergeBacklogAgeSec', sql`SELECT COALESCE(max(EXTRACT(EPOCH FROM now() - GREATEST(w.oldest, d.last_done)))::int, 0) AS n
        FROM (SELECT j.volume_id, min(j.created_at) AS oldest FROM volume_merge_jobs j
               WHERE j.state IN ('pending', 'running')
                 AND EXISTS (SELECT 1 FROM volumes v WHERE v.id = j.volume_id AND v.deleted_at IS NULL)
               GROUP BY j.volume_id) w
        LEFT JOIN LATERAL (SELECT max(f.finished_at) AS last_done FROM volume_merge_jobs f
               WHERE f.volume_id = w.volume_id AND f.state = 'done' AND f.finished_at > w.oldest) d ON true`],
    ['volSweepStaleSec', sql`
      SELECT (CASE WHEN NOT EXISTS (SELECT 1 FROM volumes WHERE driver = 'vold' AND deleted_at IS NULL
                                     AND created_at < now() - make_interval(hours => ${cfg.volSweepStaleHours}))
                   THEN 0
                   ELSE COALESCE(EXTRACT(EPOCH FROM now() - to_timestamp(
                          (SELECT (value->>'lastSuccessAt')::bigint / 1000.0 FROM region_state WHERE key = 'vol.gc.block_sweep')))::bigint,
                        ${cfg.volSweepStaleHours} * 3600 * 10)
              END)::int AS n`],
    // The run's last progress: the heartbeat the running sweep writes
    // (progressAt, from its lease renewals), each org's saved shards, and the
    // last completed run. Nothing at all: as stale as the run itself.
    ['volSweepStallSec', sql`
      SELECT COALESCE(EXTRACT(EPOCH FROM now() - GREATEST(
               (SELECT to_timestamp((value->>'progressAt')::bigint / 1000.0) FROM region_state WHERE key = 'vol.gc.block_sweep'),
               (SELECT to_timestamp((value->>'lastSuccessAt')::bigint / 1000.0) FROM region_state WHERE key = 'vol.gc.block_sweep'),
               (SELECT max(updated_at) FROM region_state WHERE key LIKE 'vol.gc.block_sweep.org.%'))),
             ${cfg.volSweepStaleHours} * 3600 * 10)::bigint::int AS n`],
    ['volSweepVolumes', sql`SELECT count(*)::int AS n FROM volumes WHERE driver = 'vold' AND deleted_at IS NULL`],
    // Since the CAS sweep's last run ended. 0 before its first report: nothing to
    // be stale against, and every lane writes one within a day of deploying.
    ['casSweepStaleSec', sql`SELECT COALESCE((SELECT EXTRACT(EPOCH FROM now() - updated_at)
        FROM region_state WHERE key = 'cas.gc.sweep_report'), 0)::bigint::int AS n`],
    ['volCommitJsonLag', sql`SELECT count(*)::int AS n FROM volume_commits
        WHERE s3_written = false AND created_at < now() - interval '10 minutes'`],
    ['volSweepAborted', sql`SELECT COALESCE((SELECT (value->>'abortedCount')::int FROM region_state
        WHERE key = 'vol.gc.block_sweep'), 0) AS n`],
    // Every run records each volume it measures (swept_at), so an org whose
    // newest measurement is this old is one whose runs stopped (aborted
    // every night, or never reached): prod 2026-12-01..15, Kortix.
    ['volOrgsUnmeasured', sql`SELECT count(*)::int AS n FROM (SELECT org_id FROM volumes
        WHERE driver = 'vold' AND fs_type = 'block' AND deleted_at IS NULL
        GROUP BY org_id HAVING max(swept_at) < now() - make_interval(hours => ${cfg.volSweepStaleHours})) o`],
    ['volMetaFlushLag', sql`SELECT count(*)::int AS n FROM volume_commits
        WHERE meta_flushed = false AND created_at < now() - interval '5 minutes'`],
    ['volFastAckPendingStale', sql`SELECT count(DISTINCT volume_id)::int AS n FROM volume_pending_blocks
        WHERE lost_at IS NULL AND created_at < now() - interval '5 minutes'`],
    ['volFastAckLost', sql`SELECT count(DISTINCT commit_id)::int AS n FROM volume_pending_blocks
        WHERE lost_at > now() - interval '24 hours'`],
    // CLAIMED, NOT FINISHING. queueStalled asks whether an UP host claims work;
    // this asks whether it finishes any. 2026-09-26: sandbox.unarchive held one
    // of heavyOpsGate's two slots while asking for the other (#1290), so two
    // overlapping unarchives waited on each other for ever. Every agent kept
    // heartbeating and kept CLAIMING — 305 unarchives and 59 creates went
    // in_progress across all five hosts, queueStalled stayed 0, and nothing
    // paged for 50 minutes. Three in flight means one is waiting on a two-wide
    // gate; a host that finishes none of them in 10 minutes is wedged, not slow
    // (after the fix the same hosts drained 100-deep queues in seconds apiece).
    ['buildsWithoutHost', sql`SELECT count(*)::int AS n FROM host_commands hc JOIN hosts h ON h.id = hc.host_id
        WHERE hc.op LIKE 'template.build_from_%' AND hc.status = 'pending' AND hc.picked_at IS NULL
          AND hc.created_at < now() - interval '5 minutes' AND jsonb_exists(h.metadata, 'vmBuildV')`],
    ['heavyStalledHosts', sql`SELECT count(*)::int AS n FROM (
        SELECT c.host_id FROM host_commands c JOIN hosts h ON h.id = c.host_id
         WHERE c.status = 'in_progress' AND c.picked_at < now() - interval '10 minutes'
           AND c.op IN ('sandbox.create', 'sandbox.unarchive', 'sandbox.restore_from_backup', 'sandbox.fetch_snap', 'template.materialize')
           AND h.last_heartbeat > now() - make_interval(mins => ${cfg.hostSilentMin})
           AND NOT EXISTS (SELECT 1 FROM host_commands f
                WHERE f.host_id = c.host_id AND f.finished_at > now() - interval '10 minutes'
                  AND f.op IN ('sandbox.create', 'sandbox.unarchive', 'sandbox.restore_from_backup', 'sandbox.fetch_snap', 'template.materialize'))
         GROUP BY c.host_id HAVING count(*) >= 3) w`],
    // THE HOST CHUNK GC IS STUCK, not blipping. A cas.gc that aborts fail-closed
    // on an S3 timeout is filed warn (isTransientCasGcAbort): nothing was deleted
    // and the next run starts over. Prod 2026-09-27..30: once a night every host
    // aborted twice around 00:15Z and succeeded half an hour later. What must
    // still page is a host whose GC never gets through, because then nothing
    // reclaims its cache and the disk walks to the pressure valve. cas.gc runs
    // on every template delete, so a healthy host has successes in any 12 h
    // that has failures; three failures and no success is not one stall.
    // host_commands_cas_gc_finished_idx (partial on cas.gc, finished_at INCLUDE
    // host_id, status) answers this index-only. Without it the 12 h window was a
    // walk of every finished command, 19.8 s on prod 2026-11-03: read only those
    // columns (alert-cron.casgc-index.test.ts).
    ['casGcStuckHosts', sql`SELECT count(*)::int AS n FROM (
        SELECT c.host_id FROM host_commands c JOIN hosts h ON h.id = c.host_id
         WHERE c.op = 'cas.gc' AND h.state = 'ready'
           AND c.finished_at > now() - interval '12 hours'
         GROUP BY c.host_id
        HAVING count(*) FILTER (WHERE c.status = 'failed') >= 3
           AND count(*) FILTER (WHERE c.status = 'done') = 0) s`],
    // Publisher-side WAL held by logical slots (see Metrics.walSlotRetainedMb).
    // inactive_since is PG 17+; read through to_jsonb so the query also runs on
    // older servers (CI's postgres:16), where it is simply NULL.
    ['walSlotRetainedMb', sql`SELECT COALESCE(max(pg_wal_lsn_diff(pg_current_wal_lsn(), s.restart_lsn)) / 1048576, 0)::int AS n
        FROM pg_replication_slots s WHERE s.slot_type = 'logical'`],
    ['walSlotInactiveMin', sql`SELECT COALESCE(max(EXTRACT(EPOCH FROM now() - (to_jsonb(s)->>'inactive_since')::timestamptz) / 60)
          FILTER (WHERE NOT s.active), 0)::int AS n
        FROM pg_replication_slots s WHERE s.slot_type = 'logical'`],
    // A live single-writer disk (a root disk; an exclusive work volume) that is
    // not saving: see Metrics.volLiveSaveStalled. "Live" is the row as its host
    // holds it (mounted, or unflushed: failing, still attached or closed with
    // the only copy of its writes), whatever the box's state, because a stopped
    // box's unflushed writes are just as gone on a host reboot.
    //
    // Two ways to be stalled, both measured from the last commit that LANDED
    // (commits.ts writes last_commit_at; a no-op save writes nothing, which is
    // why bytes gate both arms):
    //   * an error with more than the thaw noise unsaved for volSaveErrorMin;
    //   * more than volSaveStalledBytes unsaved for volSaveStalledMin, error or
    //     not (a commit loop that stopped without failing).
    // dirty_bytes at or under THAW_NOISE_BYTES (8 KiB: the superblocks a thaw
    // or mount rewrites, rootDisk.ts) is an idle disk, never a stall: every
    // idle box carries 4096 of them and its last commit is hours old.
    // Partial-index scan (volume_mounts_host_idx: unmounted_at IS NULL).
    // The bounded RPO: see Metrics.volRpoBreached. unsaved_since is what the
    // host reported in its last heartbeat (hostVolSave); a mount it stops
    // listing is cleared there, so a silent host is host_silent's, not this.
    ['volRpoBreached', sql`SELECT count(*)::int AS n FROM volume_mounts m
        WHERE m.unmounted_at IS NULL AND m.read_only = false AND m.state IN ('mounted', 'unflushed')
          AND m.unsaved_since < now() - make_interval(secs => ${cfg.volRpoTargetS})`],
    ['volRpoBreachedLong', sql`SELECT count(*)::int AS n FROM volume_mounts m
        WHERE m.unmounted_at IS NULL AND m.read_only = false AND m.state IN ('mounted', 'unflushed')
          AND m.unsaved_since < now() - make_interval(secs => ${cfg.volRpoTargetS * cfg.volRpoPageX})`],
    ['volLiveSaveStalled', sql`SELECT count(*)::int AS n FROM volume_mounts m
        WHERE m.unmounted_at IS NULL AND m.state IN ('mounted', 'unflushed')
          AND m.read_only = false AND m.sub_path = '' AND (m.mount_path = '/' OR m.exclusive)
          AND EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = m.sandbox_id AND s.deleted_at IS NULL)
          AND ((btrim(COALESCE(m.error, '')) <> '' AND m.dirty_bytes > ${VOL_THAW_NOISE_BYTES}
                AND COALESCE(m.last_commit_at, m.created_at) < now() - make_interval(mins => ${cfg.volSaveErrorMin}))
            OR (m.dirty_bytes > ${cfg.volSaveStalledBytes}
                AND COALESCE(m.last_commit_at, m.created_at) < now() - make_interval(mins => ${cfg.volSaveStalledMin})))`],
    // The block sweep's pause switch (a boolean, validated on write). Prod
    // 2026-10-31: set during an incident and never unset, and the sweep's
    // stale page said "stuck" for days without naming it. app_config is the
    // global table, read here through this region's replica: the copy the
    // sweep's own config refresh reads. A failed check is 0: today's verdict.
    // A running guest the host cannot reach: see Metrics.guestUnreachable. The
    // sample must be fresh (the host is still reporting; a silent host is
    // host_silent's), and the box must have been running for two minutes, so a
    // guest that is still booting is not counted.
    // Count and evidence share one predicate and one snapshot. Do not copy the
    // metadata blob: it can contain guest text. Only probe facts leave the DB.
    ['guestUnreachable', sql`WITH affected AS (
        SELECT s.id AS "sandboxId", s.host_id AS "hostId",
               (s.metadata->'agent'->>'misses')::int AS misses,
               s.metadata->'agent'->>'at' AS "sampleAt",
               s.metadata->'agent'->>'unreadySince' AS "unreadySince"
          FROM sandboxes s
         WHERE s.deleted_at IS NULL AND s.state = 'running'
          AND s.metadata->'agent'->>'ready' = 'false'
          AND COALESCE((s.metadata->'agent'->>'misses')::int, 0) >= ${cfg.guestUnreachableMisses}
          AND (s.metadata->'agent'->>'at')::timestamptz > now() - interval '3 minutes'
          AND COALESCE(s.started_at, s.created_at) < now() - interval '2 minutes')
        SELECT count(*)::int AS n,
          CASE WHEN (SELECT value = 'true'::jsonb FROM app_config WHERE key = 'flags.guest_unreachable_evidence')
            THEN (SELECT jsonb_agg(d) FROM (SELECT * FROM affected ORDER BY misses DESC, "sandboxId" LIMIT 3) d)
          END AS evidence FROM affected`],
    ['chStuckExits', sql`SELECT COALESCE(sum(jsonb_array_length(h.metadata->'chStuckExits')), 0)::int AS n FROM hosts h
        WHERE jsonb_typeof(h.metadata->'chStuckExits') = 'array' AND h.state <> 'gone'
          AND h.last_heartbeat > now() - interval '5 minutes'`],
    ['volSweepPausedSec', sql`SELECT COALESCE((SELECT EXTRACT(EPOCH FROM now() - updated_at)::bigint FROM app_config
        WHERE key = 'vol.gc.block_sweep_paused' AND value = 'true'::jsonb), 0)::int AS n`],
    ['volSweepPausedDetail', sql`SELECT COALESCE((SELECT 'set by ' || COALESCE(updated_by, '?') || ' at '
          || to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC' FROM app_config
        WHERE key = 'vol.gc.block_sweep_paused' AND value = 'true'::jsonb), '')::text AS n`],
    // Why the last run's aborted orgs aborted (gc.ts abortedWhy), so that page
    // carries its own reason.
    ['volSweepAbortedDetail', sql`SELECT COALESCE((SELECT string_agg(w.key || ': ' || left(w.value, 200), '; ')
          FROM (SELECT key, value FROM jsonb_each_text((SELECT value->'abortedWhy' FROM region_state WHERE key = 'vol.gc.block_sweep'
                  AND jsonb_typeof(value->'abortedWhy') = 'object')) ORDER BY key LIMIT 3) w), '')::text AS n`],
    // The capacity plan the region leader stores every 5 minutes. Appended
    // last, like every new check (the suite binds scripted rows by name).
    ['capacityHostsToBuy', sql`SELECT COALESCE((SELECT sum(COALESCE((p->'buy'->>'hosts')::int, 0))
          FROM region_state, jsonb_array_elements(CASE WHEN jsonb_typeof(value) = 'array' THEN value ELSE '[]'::jsonb END) p
         WHERE key = 'capacity.plan'), 0)::int AS n`],
    ['capacityCriticalPools', sql`SELECT COALESCE((SELECT count(*) FROM region_state,
          jsonb_array_elements(CASE WHEN jsonb_typeof(value) = 'array' THEN value ELSE '[]'::jsonb END) p,
          jsonb_array_elements(CASE WHEN jsonb_typeof(p->'pools') = 'array' THEN p->'pools' ELSE '[]'::jsonb END) q
         WHERE key = 'capacity.plan' AND q->>'status' = 'critical'), 0)::int AS n`],
    ['capacityPlanAgeSec', sql`SELECT COALESCE((SELECT extract(epoch FROM now() - updated_at)::int
          FROM region_state WHERE key = 'capacity.plan'), 0)::int AS n`],
    ['capacityDetail', sql`SELECT COALESCE((SELECT string_agg((p->>'region') || ': ' || left(p->'buy'->>'summary', 400), '; ')
          FROM region_state, jsonb_array_elements(CASE WHEN jsonb_typeof(value) = 'array' THEN value ELSE '[]'::jsonb END) p
         WHERE key = 'capacity.plan' AND p->>'status' IN ('buy', 'critical')), '')::text AS n`],
    // A mount its host fenced (vold Mount.Wedge): its sandbox sees a failed
    // disk. Listed in the heartbeat's volUnflushed whatever it holds; a stale
    // heartbeat is host_silent's.
    ['volFencedMounts', sql`SELECT count(*)::int AS n FROM hosts h, jsonb_array_elements(CASE WHEN jsonb_typeof(h.metadata->'volUnflushed') = 'array' THEN h.metadata->'volUnflushed' ELSE '[]'::jsonb END) e
        WHERE jsonb_typeof(h.metadata->'volUnflushed') = 'array' AND h.state <> 'gone'
          AND h.last_heartbeat > now() - interval '5 minutes' AND e->>'fenced' = 'true'`],
    // A fence usually lifts by itself within a minute or two; one still on
    // past VOL_FENCED_CRIT_MIN is past the host's own handoff (volWedgedMax).
    // An entry without fencedSince (a control plane before it) is not long.
    ['volFencedMountsLong', sql`SELECT count(*)::int AS n FROM hosts h, jsonb_array_elements(CASE WHEN jsonb_typeof(h.metadata->'volUnflushed') = 'array' THEN h.metadata->'volUnflushed' ELSE '[]'::jsonb END) e
        WHERE jsonb_typeof(h.metadata->'volUnflushed') = 'array' AND h.state <> 'gone'
          AND h.last_heartbeat > now() - interval '5 minutes' AND e->>'fenced' = 'true'
          AND e->>'fencedSince' IS NOT NULL
          AND (e->>'fencedSince')::timestamptz < now() - make_interval(mins => ${VOL_FENCED_CRIT_MIN})`],
    // Appended last (CHECK_KEYS in alert-cron.test.ts is positional).
    // Where each host's edge takes its routes from, as the CP's edge probe saw it
    // (hostHealth.ts reconcileEdgeRouteSource). `db`: the edge refused this CP's
    // signed route hint and asked its own database, so every preview on the host
    // waits on that database. That was every prod host until 2026-11-11, when a
    // PlanetScale connection reset hung two edges for 17 min (kortix-ai/platinum#3249).
    ['edgeRoutesFromDb', sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready' AND (metadata->>'edgeRouteSource') IN ('db', 'db-unavailable')`],
    ['edgeRoutesDead', sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready' AND (metadata->>'edgeRouteSource') = 'db-unavailable'`],
    // What users got: a host edge that failed real previews for several
    // sandboxes in a minute (no response head, or route-lookup-unavailable).
    // The #3249 outage ran 17 min and was found by a user report.
    ['edgePreviewFailing', sql`SELECT count(DISTINCT host_id)::int AS n FROM host_events
        WHERE kind = 'edge_preview_failing' AND ts > now() - interval '5 minutes'`],
    // Runners (src/runners). Appended last (CHECK_KEYS in alert-cron.test.ts
    // is positional). Each reads only runner_* tables and is 0 where runners
    // are not set up. The scans of live rows ride the partial indexes in
    // migrations/2026-11-22-runner-alert-indexes.sql.
    //
    // A job is stuck when it has waited queued (since GitHub said so: seen_at)
    // past the threshold on an enabled repository. Not counted: a job whose
    // label the controller refused for its org (a runner_spawn_failures row
    // with that job_id: a size over the org's limit, an image not built),
    // which is the org's own config and shows on its dashboard. Past 24 h
    // GitHub cancels the job and the controller stops looking (QUEUE_MAX_MS).
    // A wait that began while the org was at its runner cap (a stretch in the
    // controller's cap_spans: capWatch.ts) counts from when that stretch ended,
    // or not at all while a pass saw it in the last 5 minutes. A job already
    // waiting when the cap was reached counts in full.
    ['runnerQueueStuck', sql`SELECT count(*)::int AS n FROM runner_jobs j
        JOIN runner_repos r ON r.org_id = j.org_id AND r.full_name = j.repo AND r.enabled
        WHERE j.status = 'queued' AND j.created_at > now() - interval '24 hours'
          AND COALESCE(j.seen_at, j.created_at) < now() - make_interval(mins => ${cfg.runnerQueueStuckMin})
          AND NOT EXISTS (SELECT 1 FROM runner_spawn_failures f WHERE f.org_id = j.org_id AND f.job_id = j.id)
          AND GREATEST(COALESCE(j.seen_at, j.created_at), (SELECT max(c.u) FROM (SELECT x->>'org' AS o, (x->>'since')::timestamptz AS s, CASE WHEN x->>'open' = 'true' AND (x->>'until')::timestamptz > now() - interval '5 minutes' THEN now() ELSE (x->>'until')::timestamptz END AS u FROM region_state, jsonb_array_elements(CASE WHEN jsonb_typeof(value->'cap_spans') = 'array' THEN value->'cap_spans' ELSE '[]'::jsonb END) x WHERE key = 'runners.controller') c WHERE c.o = j.org_id AND COALESCE(j.seen_at, j.created_at) >= c.s AND COALESCE(j.seen_at, j.created_at) < c.u)) < now() - make_interval(mins => ${cfg.runnerQueueStuckMin})`],
    ['runnerQueueDetail', sql`SELECT COALESCE((SELECT string_agg(x, '; ') FROM (
          SELECT j.org_id || ' ' || j.repo || ' ' || j.label || ' (' || count(*) || ' queued, oldest '
                 || floor(extract(epoch FROM now() - min(COALESCE(j.seen_at, j.created_at))) / 60)::int || 'm)' AS x
            FROM runner_jobs j
            JOIN runner_repos r ON r.org_id = j.org_id AND r.full_name = j.repo AND r.enabled
           WHERE j.status = 'queued' AND j.created_at > now() - interval '24 hours'
             AND COALESCE(j.seen_at, j.created_at) < now() - make_interval(mins => ${cfg.runnerQueueStuckMin})
             AND NOT EXISTS (SELECT 1 FROM runner_spawn_failures f WHERE f.org_id = j.org_id AND f.job_id = j.id)
          AND GREATEST(COALESCE(j.seen_at, j.created_at), (SELECT max(c.u) FROM (SELECT x->>'org' AS o, (x->>'since')::timestamptz AS s, CASE WHEN x->>'open' = 'true' AND (x->>'until')::timestamptz > now() - interval '5 minutes' THEN now() ELSE (x->>'until')::timestamptz END AS u FROM region_state, jsonb_array_elements(CASE WHEN jsonb_typeof(value->'cap_spans') = 'array' THEN value->'cap_spans' ELSE '[]'::jsonb END) x WHERE key = 'runners.controller') c WHERE c.o = j.org_id AND COALESCE(j.seen_at, j.created_at) >= c.s AND COALESCE(j.seen_at, j.created_at) < c.u)) < now() - make_interval(mins => ${cfg.runnerQueueStuckMin})
           GROUP BY j.org_id, j.repo, j.label
           ORDER BY min(COALESCE(j.seen_at, j.created_at)) LIMIT 3) s), '')::text AS n`],
    // A spawn that never produced a runner (job_id null; a label refusal
    // carries its job's id and is not a platform failure).
    ['runnerSpawnFailed', sql`SELECT count(*)::int AS n FROM runner_spawn_failures
        WHERE job_id IS NULL AND failed_at > now() - make_interval(mins => ${cfg.runnerSpawnWindowMin})`],
    // A VM still holding a sandbox (a live state, runners/vm.ts LIVE_STATES)
    // long past the controller's own age limit, or long after its job ended.
    ['runnerVmsLeaked', sql`SELECT count(*)::int AS n FROM runner_vms v
        LEFT JOIN runner_jobs j ON j.org_id = v.org_id AND j.id = v.job_id
        WHERE v.state IN ('creating', 'booting', 'idle', 'busy', 'reaping')
          AND (v.created_at < now() - make_interval(hours => ${cfg.runnerVmMaxHours})
            OR (j.status = 'completed' AND j.completed_at < now() - make_interval(mins => ${cfg.runnerVmAfterJobMin})))`],
    // Webhooks are how jobs reach us: when they stop no job is recorded, so
    // runnerQueueStuck cannot see the outage. Counts only a record silence:
    // enabled repositories exist, the last 14 days hold at least
    // runnerWebhookMinDeliveries deliveries, and the time since the newest is
    // longer than every gap between two of them. Seconds of silence, else 0.
    ['runnerWebhookSilentSec', sql`WITH d AS (
          SELECT received_at, received_at - lag(received_at) OVER (ORDER BY received_at) AS gap
            FROM runner_webhook_deliveries WHERE received_at > now() - interval '14 days')
        SELECT COALESCE((SELECT extract(epoch FROM now() - max(received_at))::int FROM d
          HAVING count(*) >= ${cfg.runnerWebhookMinDeliveries}
             AND now() - max(received_at) > COALESCE(max(gap), interval '0')
             AND EXISTS (SELECT 1 FROM runner_repos WHERE enabled)), 0)::int AS n`],
    // The runner controller (runners/controller.ts) records every pass it
    // finishes, one every 10 s on the region leader; a stale mark is a
    // controller that stopped, and queued CI jobs wait for VMs nobody starts.
    ['runnerControllerAgeSec', sql`SELECT COALESCE((SELECT extract(epoch FROM now() - (value->>'passed_at')::timestamptz)::int
          FROM region_state WHERE key = 'runners.controller' AND value->>'passed_at' IS NOT NULL), 0)::int AS n`],
    // How long jobs wait for a runner: those that started in the window
    // (created -> started) and those still queued on an enabled repository
    // (created -> now), so a queue where nothing starts still counts. Jobs
    // queued over a day are GitHub's leftovers, and refused labels are the
    // org's config: neither counts. A wait that began while its org was at
    // its runner cap counts only past the end of that stretch, as in
    // runnerQueueStuck. p90 in seconds, 0 under 3 jobs.
    ['runnerQueueP90Sec', sql`SELECT COALESCE((SELECT percentile_cont(0.9) WITHIN GROUP (ORDER BY w) FROM (
          SELECT extract(epoch FROM j.started_at - GREATEST(j.created_at, cv.u)) AS w FROM runner_jobs j
            LEFT JOIN LATERAL (SELECT max(c.u) AS u FROM (SELECT x->>'org' AS o, (x->>'since')::timestamptz AS s, CASE WHEN x->>'open' = 'true' AND (x->>'until')::timestamptz > now() - interval '5 minutes' THEN now() ELSE (x->>'until')::timestamptz END AS u FROM region_state, jsonb_array_elements(CASE WHEN jsonb_typeof(value->'cap_spans') = 'array' THEN value->'cap_spans' ELSE '[]'::jsonb END) x WHERE key = 'runners.controller') c WHERE c.o = j.org_id AND j.created_at >= c.s AND j.created_at < c.u) cv ON true
           WHERE j.started_at > now() - make_interval(mins => ${cfg.runnerQueueP90WindowMin}) AND j.started_at >= GREATEST(j.created_at, cv.u)
          UNION ALL
          SELECT extract(epoch FROM now() - GREATEST(j.created_at, cv.u)) FROM runner_jobs j
            JOIN runner_repos r ON r.org_id = j.org_id AND r.full_name = j.repo AND r.enabled
            LEFT JOIN LATERAL (SELECT max(c.u) AS u FROM (SELECT x->>'org' AS o, (x->>'since')::timestamptz AS s, CASE WHEN x->>'open' = 'true' AND (x->>'until')::timestamptz > now() - interval '5 minutes' THEN now() ELSE (x->>'until')::timestamptz END AS u FROM region_state, jsonb_array_elements(CASE WHEN jsonb_typeof(value->'cap_spans') = 'array' THEN value->'cap_spans' ELSE '[]'::jsonb END) x WHERE key = 'runners.controller') c WHERE c.o = j.org_id AND j.created_at >= c.s AND j.created_at < c.u) cv ON true
           WHERE j.status = 'queued' AND j.created_at > now() - interval '1 day'
             AND NOT EXISTS (SELECT 1 FROM runner_spawn_failures f WHERE f.org_id = j.org_id AND f.job_id = j.id)
             AND (cv.u IS NULL OR cv.u < now())
        ) x HAVING count(*) >= 3), 0)::int AS n`],
    // Orgs a pass of the controller saw at their runner cap with jobs waiting
    // in the last 5 minutes: each org carries its own sighting (seen_at), so
    // an org no pass has revisited since (a suspended org, a failing per-org
    // pass) drops out rather than being republished as current.
    ['runnerOrgsAtCap', sql`SELECT count(*)::int AS n FROM jsonb_each(COALESCE((SELECT CASE WHEN jsonb_typeof(value->'capped') = 'object' THEN value->'capped' END FROM region_state WHERE key = 'runners.controller'), '{}'::jsonb)) AS e(k, v)
          WHERE (v->>'seen_at')::timestamptz > now() - interval '5 minutes'`],
    ['runnerCapDetail', sql`SELECT COALESCE((SELECT string_agg(x, '; ') FROM (
          SELECT k || ': ' || (v->>'live') || '/' || (v->>'cap') || ' live runner VMs, ' || (v->>'waiting') || ' jobs waiting' AS x
            FROM jsonb_each(COALESCE((SELECT CASE WHEN jsonb_typeof(value->'capped') = 'object' THEN value->'capped' END FROM region_state WHERE key = 'runners.controller'), '{}'::jsonb)) AS e(k, v)
           WHERE (v->>'seen_at')::timestamptz > now() - interval '5 minutes'
           ORDER BY (v->>'waiting')::int DESC LIMIT 3) d), '') AS n`],
    // One probe of the partial lost_at index (0247): rows a check found lost.
    ['volMetaLost', sql`SELECT count(*)::int AS n FROM volume_commit_meta WHERE lost_at > now() - interval '24 hours'`],
    ['volObjectsMissing', sql`SELECT COALESCE((SELECT CASE WHEN jsonb_typeof(value->'missing') = 'array' THEN jsonb_array_length(value->'missing') END
          FROM region_state WHERE key = 'vol.scrub'), 0)::int AS n`],
    // A stuck exit is first reported 60 s after the kill (host-agent
    // chStuckExitAfter) and the orphan-device reaper usually fails its held
    // I/O within a minute or two; only one still there past
    // CH_STUCK_EXIT_CRIT_MIN is past that handoff. since is the host's UTC
    // RFC3339 string; validate without throwing (PostgreSQL 16), then compare
    // as text. Shape alone admits 2026-99-99, falsely old after a year rollover.
    ['chStuckExitsLong', sql`SELECT count(*)::int AS n FROM hosts h, jsonb_array_elements(CASE WHEN jsonb_typeof(h.metadata->'chStuckExits') = 'array' THEN h.metadata->'chStuckExits' ELSE '[]'::jsonb END) e
        WHERE jsonb_typeof(h.metadata->'chStuckExits') = 'array' AND h.state <> 'gone'
          AND h.last_heartbeat > now() - interval '5 minutes'
          AND e->>'since' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$'
          AND pg_input_is_valid(e->>'since', 'timestamp with time zone')
          AND (e->>'since') < to_char((now() - make_interval(mins => ${CH_STUCK_EXIT_CRIT_MIN})) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS".000Z"')`],
  ];
  // fleetSlots defaults to Infinity (inverted metric): a failed/malformed check
  // must degrade to "no capacity alert", never to a false critical.
  const m: Metrics = { casSweepStaleSec: 0, stuckProvisioning: 0, stuckStopping: 0, silentHosts: 0, cpSamplerStaleSec: 0, queueBacklog: 0, queueStalled: 0, failedCommands: 0, fullHosts: 0, ourDbConns: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0, edgeRoutesFromDb: 0, edgeRoutesDead: 0, edgePreviewFailing: 0, diskCritical: 0, recurringFailure: 0, readyHosts: 0, unreachableReadyHosts: 0, hostVmLoss: 0, userFacingDenials: 0, fleetSlots: Number.POSITIVE_INFINITY, failedBuilds: 0, buildsWithoutHost: 0, staleBackups: 0, restorableDestroyed: 0, diskDaysToValve: Number.POSITIVE_INFINITY, cutoverUncoveredRows: 0, cutoverStraddling: 0, segmentInvariantBreaches: 0, writerFenceHits: 0, fenceMissing: 0, billingSampleCeilingPct: 0, billingUnsettledSec: 0, billingUnsettledComputeSec: 0, billingUnsettledStorageSec: 0, spendGateStaleSec: 0, usageExportRetentionLagSec: 0, usageExportUnprunedAgeSec: 0, volUnflushedStale: 0, volMergeFailed: 0, volMergeBacklogAgeSec: 0, volSweepStaleSec: 0, volSweepStallSec: 0, volSweepVolumes: 0, volSweepPausedSec: 0, volCommitJsonLag: 0, volSweepAborted: 0, volOrgsUnmeasured: 0, volMetaFlushLag: 0, volFastAckPendingStale: 0, volFastAckLost: 0, heavyStalledHosts: 0, casGcStuckHosts: 0, walSlotRetainedMb: 0, walSlotInactiveMin: 0, volLiveSaveStalled: 0, guestUnreachable: 0, chStuckExits: 0, chStuckExitsLong: 0, capacityHostsToBuy: 0, capacityCriticalPools: 0, capacityPlanAgeSec: 0, runnerQueueStuck: 0, runnerSpawnFailed: 0, runnerVmsLeaked: 0, runnerWebhookSilentSec: 0, runnerControllerAgeSec: 0, runnerQueueP90Sec: 0, runnerOrgsAtCap: 0 };
  let diskDet = '';
  let guestEvidence: GuestProbeEvidence[] | undefined;
  let denialEvidence: DenialEvidence[] | undefined;
  const failed: CheckKey[] = [];
  let detail = '', destroyed = '', staleBk = '', sweepPaused = '', sweepAborted = '', capDetail = '', runnerQueue = '', runnerCap = '';
  // Every check shares one run budget, settled in this same tick (see run()'s
  // ordering note): a check still unanswered at the deadline is cancelled and
  // counted failed, so the rest of the run still evaluates and delivers. They
  // run CHECK_CONCURRENCY at a time, so one slow check delays only itself (#3290).
  // A reused SLOW_CHECKS member is built with the rest (construction order is the
  // test mock's key binding) and then never sent: postgres.js sends a query only
  // when it is awaited. A plain promise (tests) is marked handled in this tick.
  const skipped: CheckKey[] = [];
  const checks = all.filter(([key, q]) => {
    if (!reuse.has(key)) return true;
    skipped.push(key);
    if (typeof (q as any).execute !== 'function') Promise.resolve(q).catch(() => {});
    return false;
  });
  const startedAt = Date.now();
  const deadlineAt = startedAt + budgetMs;
  const { settled, ms } = await settleChecks(checks, deadlineAt);
  const elapsedMs = Date.now() - startedAt;
  const checkMs: Partial<Record<CheckKey, number>> = {};
  checks.forEach(([key], i) => { checkMs[key] = ms[i]; });
  settled.forEach((r, i) => {
    const key = checks[i][0];
    if (r.status === 'fulfilled') {
      // A fulfilled-but-empty rowset used to throw a TypeError right here, which
      // rejected gather(), rejected main(), exited 1 and fired NO alert at all.
      // Count it as a failed check instead of killing the run.
      const n = (r.value as any)?.[0]?.n;
      // cordonedDetail is the one STRING check: it carries 'ip (reason), …' into
      // the page body so the alert explains itself. It is kept OUT of Metrics —
      // that type is strictly numeric and the suite guards it, which is correct:
      // every other value must stay comparable against a threshold.
      if (key === 'cordonedDetail') detail = typeof n === 'string' ? n : '';
      else if (key === 'destroyedDetail') destroyed = typeof n === 'string' ? n : '';
      else if (key === 'staleBackupDetail') staleBk = typeof n === 'string' ? n : '';
      else if (key === 'diskTrendDetail') diskDet = typeof n === 'string' ? n : '';
      else if (key === 'volSweepPausedDetail') sweepPaused = typeof n === 'string' ? n : '';
      else if (key === 'volSweepAbortedDetail') sweepAborted = typeof n === 'string' ? n : '';
      else if (key === 'capacityDetail') capDetail = typeof n === 'string' ? n : '';
      else if (key === 'runnerQueueDetail') runnerQueue = typeof n === 'string' ? n : '';
      else if (key === 'runnerCapDetail') runnerCap = typeof n === 'string' ? n : '';
      // Returned as text so 'Infinity' survives the wire; a malformed value
      // degrades to Infinity, i.e. no alert.
      else if (key === 'diskDaysToValve') {
        const parsed = typeof n === 'string' ? Number(n) : Number(n);
        m.diskDaysToValve = Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
      }
      else if (typeof n === 'number') {
        m[key as keyof Metrics] = n;
        if (key === 'userFacingDenials' && Array.isArray(r.value[0]?.denial_evidence)) {
          denialEvidence = r.value[0].denial_evidence;
        }
        if (key === 'guestUnreachable' && Array.isArray((r.value as any)?.[0]?.evidence)) {
          // Creation metadata can predate the first heartbeat: a failed probe
          // carries unreadySince forward. Never export that caller text verbatim.
          const timestamp = (v: unknown) => {
            const ms = typeof v === 'string' ? Date.parse(v) : NaN;
            return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
          };
          guestEvidence = (r.value as any)[0].evidence.map((e: GuestProbeEvidence) => ({
            sandboxId: e.sandboxId, hostId: e.hostId, misses: e.misses,
            sampleAt: timestamp(e.sampleAt)!, unreadySince: timestamp(e.unreadySince),
          }));
        }
      }
      else { failed.push(key); console.error(`[alert-cron] check ${key} returned a malformed row`); }
    } else {
      failed.push(key);
      console.error(`[alert-cron] check ${key} failed:`, (r.reason as any)?.message ?? r.reason);
    }
  });
  foldDerived(m);
  return { metrics: m, failed, total: all.length, skipped, cordonedDetail: detail, destroyedDetail: destroyed, staleBackupDetail: staleBk, diskTrendDetail: diskDet, volSweepPausedDetail: sweepPaused, volSweepAbortedDetail: sweepAborted, capacityDetail: capDetail, runnerQueueDetail: runnerQueue, runnerCapDetail: runnerCap, guestEvidence, denialEvidence, keys: all.map((c) => c[0]), checkMs, elapsedMs };
}

// Where alert-cron keeps its own bookkeeping, and why it moved.
//
// Every region runs this cron against its own database. app_config is a GLOBAL
// table (db/ownership.ts): written only in the home region and replicated
// read-only everywhere else, so on us-east every write below failed with
// "permission denied for table app_config" (2026-10-02, the first day the US
// cron read its own database). The streak, the build watermark, the disk
// anchor and the re-notify state all describe THIS region's fleet, so they live
// in region_state, the regional key/value table.
//
// The home region already had all four in app_config. adoptLegacyAlertState
// copies them across exactly once (the marker row and the copy are one
// statement), so the switch neither re-pages what is firing nor restarts the
// 6-hour disk-trend anchor. A regional control plane never adopts: its
// app_config is the home region's state, not its own.
export const ALERT_STATE_KEYS = [
  'alert.fleet_breach_streak',
  'alert.build_failed_watermark',
  'alert.disk_anchor',
  'alert.last_delivered',
] as const;
export const ALERT_STATE_ADOPTED_KEY = 'alert.state_adopted';

export async function adoptLegacyAlertState(sql: postgres.Sql, home: boolean): Promise<string[]> {
  if (!home) return [];
  try {
    const rows = await sql`
      WITH marker AS (
        INSERT INTO region_state (key, value, updated_by)
        VALUES (${ALERT_STATE_ADOPTED_KEY}, jsonb_build_object('at', now()), 'alert-cron')
        ON CONFLICT (key) DO NOTHING
        RETURNING 1
      )
      INSERT INTO region_state (key, value, updated_by)
      SELECT key, value, 'alert-cron'
        FROM app_config
       WHERE key IN ${sql(ALERT_STATE_KEYS as unknown as string[])}
         AND EXISTS (SELECT 1 FROM marker)
      ON CONFLICT (key) DO NOTHING
      RETURNING key`;
    return (rows as unknown as Array<{ key: string }>).map((r) => r.key);
  } catch (e) {
    // Never throws: without adoption the state starts fresh, which costs at most
    // one repeated page and a 6h disk-trend gap, never a silent alert.
    console.error('[alert-cron] could not adopt the legacy alert state:', (e as Error)?.message ?? e);
    return [];
  }
}

// The fleet-capacity breach streak, persisted in region_state so it survives the
// stateless 2-min cron runs (and any future second CP). One upsert computes the
// new streak atomically: breached → +1, recovered → 0. On a state failure we
// return the tick threshold (fail toward alerting): a broken state row must
// degrade to the pre-persistence behavior, never to silence.
export async function bumpFleetStreak(sql: postgres.Sql, breached: boolean, cfg: Config): Promise<number> {
  try {
    const rows = await sql`INSERT INTO region_state (key, value, updated_by)
      VALUES ('alert.fleet_breach_streak', jsonb_build_object('streak', ${breached ? 1 : 0}::int), 'alert-cron')
      ON CONFLICT (key) DO UPDATE
        SET value = jsonb_build_object('streak',
              CASE WHEN ${breached} THEN COALESCE((region_state.value->>'streak')::int, 0) + 1 ELSE 0 END),
            updated_at = now(), updated_by = 'alert-cron'
      RETURNING (value->>'streak')::int AS n`;
    const n = (rows as any)?.[0]?.n;
    return typeof n === 'number' ? n : cfg.fleetBreachTicks;
  } catch (e) {
    console.error('[alert-cron] fleet streak state failed:', (e as any)?.message ?? e);
    return cfg.fleetBreachTicks;
  }
}

// ── A check that did not answer (kortix-ai/platinum#3290) ──────────────────────
//
// A failed check used to read as its default, 0 for most metrics. So for one run
// its alert vanished, the re-notify gate (decideDeliveries) forgot it, and the
// next run paged it again as new: edge_routes_from_database paged twice on
// 2026-11-12 14:18 → 14:22 that way. Worse, nothing said the checks were blind:
// gather() logged `failed=38/68` and no alert fired.
//
// Now a check that did not answer keeps its own last good value for up to
// LAST_GOOD_MAX_AGE_MS, so its alert stays exactly as it was. Past that it reads
// its default again, and by then alert_checks_blind has said which checks are
// blind and why.

/** How long a check's last good value may stand in for a run it did not answer. */
export const LAST_GOOD_MAX_AGE_MS = Number(process.env.PT_ALERT_LAST_GOOD_MAX_AGE_MS ?? 15 * 60_000);
/** Consecutive runs with a check that did not answer before alert_checks_blind fires.
 *  2, not 1: a control-plane deploy swaps the process mid-run and blinds one run. */
export const BLIND_RUNS = Math.max(1, Number(process.env.PT_ALERT_BLIND_RUNS ?? 2) || 2);

export type LastGood = Partial<Record<keyof Metrics, { v: number; at: number }>>;

/** Pure. For each failed numeric check with a last good value younger than
 *  maxAgeMs, write that value into `metrics`. Returns the keys it filled. A
 *  non-finite value (fleetSlots, diskDaysToValve default to Infinity) is never
 *  stored, so those keep their safe default. */
export function fillFromLastGood(metrics: Metrics, failed: string[], last: LastGood, nowMs: number,
                                 maxAgeMs: number = LAST_GOOD_MAX_AGE_MS): string[] {
  const filled: string[] = [];
  for (const k of failed) {
    if (!(k in metrics)) continue;                       // a detail string, not a metric
    const e = last[k as keyof Metrics];
    if (!e || typeof e.v !== 'number' || !Number.isFinite(e.v) || nowMs - e.at > maxAgeMs) continue;
    (metrics as any)[k] = e.v;
    filled.push(k);
  }
  return filled;
}

/** Pure. The next last-good map: every numeric check that answered this run, at nowMs. */
export function nextLastGood(metrics: Metrics, failed: string[], prev: LastGood, nowMs: number): LastGood {
  const out: LastGood = { ...prev };
  const bad = new Set(failed);
  for (const [k, v] of Object.entries(metrics)) {
    if (bad.has(k) || typeof v !== 'number' || !Number.isFinite(v)) continue;
    out[k as keyof Metrics] = { v, at: nowMs };
  }
  return out;
}

export async function loadLastGood(sql: postgres.Sql): Promise<LastGood> {
  try {
    const rows = await sql`SELECT value FROM region_state WHERE key = 'alert.last_good_metrics'`;
    const v = (rows as any)?.[0]?.value;
    return v && typeof v === 'object' ? v : {};
  } catch (e) {
    console.error('[alert-cron] last-good metrics unreadable, failed checks read their default:', (e as Error)?.message ?? e);
    return {};
  }
}

/** region_state key of alerting's dead-man's switch: when this region's alert-cron last
 *  completed a run. The always-running API process (status.ts checkAlertCron) reports to
 *  Better Stack when it goes stale, whatever stopped the cron: a timeout, a crash, a config
 *  error, a disabled timer. Prod us-east 2026-11-23: the cron failed about 1 run in 6 for
 *  days while nothing else noticed. */
export const RUN_HEARTBEAT_KEY = 'alert.cron_run';

/** Record a completed run. Never throws: a heartbeat that fails to write shows as stale. */
export async function recordRunHeartbeat(sql: postgres.Sql,
  info: { ms: number; alerts: number; release: string; host: string }): Promise<boolean> {
  try {
    await sql`INSERT INTO region_state (key, value, updated_by)
      VALUES (${RUN_HEARTBEAT_KEY}, ${sql.json(info as any)}, 'alert-cron')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = 'alert-cron'`;
    return true;
  } catch (e) {
    console.error('[alert-cron] could not record the run heartbeat:', (e as Error)?.message ?? e);
    return false;
  }
}

export async function saveLastGood(sql: postgres.Sql, state: LastGood): Promise<void> {
  try {
    await sql`INSERT INTO region_state (key, value, updated_by)
      VALUES ('alert.last_good_metrics', ${sql.json(state as any)}, 'alert-cron')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = 'alert-cron'`;
  } catch (e) {
    console.error('[alert-cron] could not persist last-good metrics:', (e as Error)?.message ?? e);
  }
}

/** Consecutive runs with at least one check that did not answer. Same upsert as
 *  bumpFleetStreak; on a state failure returns BLIND_RUNS, toward alerting. */
export async function bumpBlindStreak(sql: postgres.Sql, blind: boolean): Promise<number> {
  try {
    const rows = await sql`INSERT INTO region_state (key, value, updated_by)
      VALUES ('alert.checks_blind_streak', jsonb_build_object('streak', ${blind ? 1 : 0}::int), 'alert-cron')
      ON CONFLICT (key) DO UPDATE
        SET value = jsonb_build_object('streak',
              CASE WHEN ${blind} THEN COALESCE((region_state.value->>'streak')::int, 0) + 1 ELSE 0 END),
            updated_at = now(), updated_by = 'alert-cron'
      RETURNING (value->>'streak')::int AS n`;
    const n = (rows as any)?.[0]?.n;
    return typeof n === 'number' ? n : BLIND_RUNS;
  } catch (e) {
    console.error('[alert-cron] blind streak state failed:', (e as any)?.message ?? e);
    return BLIND_RUNS;
  }
}

/** Pure. alert_checks_blind once `streak` consecutive runs had a check that did
 *  not answer. Names the blind checks and the run's slowest checks, because the
 *  slow one is usually the cause and the page must say where to look. */
export function checksBlindAlert(failed: string[], total: number, streak: number, slowest: string, filled: string[],
                                 budgetMs: number = CHECK_BUDGET_MS, concurrency: number = CHECK_CONCURRENCY,
                                 runs: number = BLIND_RUNS): Alert[] {
  if (failed.length === 0 || streak < runs) return [];
  const names = failed.slice(0, 8).join(', ') + (failed.length > 8 ? `, +${failed.length - 8} more` : '');
  return [{
    key: 'alert_checks_blind', severity: 'warning', count: failed.length,
    message: `alert-cron: ${failed.length} of ${total} checks did not answer on ${streak} runs in a row (${names}). `
      + `${filled.length} of them stand in with their last good value (up to ${Math.round(LAST_GOOD_MAX_AGE_MS / 60_000)} min old); `
      + `past that they read 0 and their alerts go quiet. Slowest checks this run: ${slowest || 'none recorded'}. `
      + `Budget ${Math.round(budgetMs / 1000)} s, ${concurrency} checks at a time (PT_ALERT_CHECK_BUDGET_MS, PT_ALERT_CHECK_CONCURRENCY). `
      + `A check that is slow every run needs its query fixed (EXPLAIN ANALYZE it on this database), not a bigger budget.`,
  }];
}

// Pure: metrics + config → the alerts that should fire. fleetStreak = how many
// consecutive ticks the fleet-capacity breach has persisted (see bumpFleetStreak);
// defaults to "long enough" so callers without state keep threshold semantics.
// WAL a logical slot may hold back on the database before it warns / pages, and
// how long a slot may sit without a consumer. pt_us_east holds ~6 MB in steady
// state (2026-10-16), so 2 GB is far from noise and 5 GB is still far from full.
export const WAL_SLOT_WARN_MB = 2048, WAL_SLOT_CRIT_MB = 5120;
export const WAL_SLOT_INACTIVE_WARN_MIN = 10, WAL_SLOT_INACTIVE_CRIT_MIN = 60;

/** The gate-comparable `count` for a metric that GROWS BY ITSELF every tick
 *  while the problem merely persists: an age, or WAL piling up behind a dead
 *  consumer.
 *
 *  decideDeliveries re-pages whenever `count` rises. Fed raw seconds, an age
 *  rises on every 2-minute run, so "still broken" reads as "worse" every time
 *  and the hourly-reminder rule never gets a say. Because the message embeds the
 *  same number, Better Stack also opens a DISTINCT issue per page. 2026-11-01:
 *  US replication stalled at 04:05, the US copy of the spend heartbeat froze,
 *  and spend_gate_stale@us-east paged 326 times in 11 h — every page identical
 *  except the seconds. vol_sweep_stale already counts in hours and was held
 *  correctly through the same window.
 *
 *  Ages count in whole hours (a re-page per hour of growth, the same cadence as
 *  the reminder); sizes count in doublings. The message keeps the exact number. */
export const ageHours = (sec: number) => Math.floor(Math.max(0, sec) / 3600);
export const sizeDoublings = (mb: number) => Math.floor(Math.log2(Math.max(1, mb)));
/** runner_queue_p90's gate count: 1 while p90 is within 2x its threshold, then one more per doubling. */
export const queueP90Doublings = (sec: number, threshold: number) =>
  1 + Math.floor(Math.log2(Math.max(1, sec / Math.max(1, threshold))));

/** The fleet-capacity box, as a person reads it: '16 vCPU/64 GB/100 GB'. */
export function boxShape(cfg: Pick<Config, 'boxCpu' | 'boxRamMb' | 'boxDiskGb'>): string {
  return `${cfg.boxCpu} vCPU/${Math.round(cfg.boxRamMb / 1024)} GB/${cfg.boxDiskGb} GB`;
}

/**
 * Running guests that have sat at or past cfg.guestDiskFullPct of their own
 * disk for cfg.guestDiskFullMin. The cron is stateless between runs, so the
 * first run that sees a box full records when (region_state
 * 'alert.guest_disk_full_since', { sandboxId: iso }); a box that drops below
 * the line, stops or is deleted leaves the map on the next run. Used % is
 * diskGrow.ts guestDiskUsedPct: the bytes the guest reports (total minus
 * available) or its own usedPct, whichever is fuller. A sample older than 5
 * minutes is no evidence either way and keeps the box's earlier entry.
 * Each listed box names why autogrow left it full when that is known
 * (guestDiskReason). Never throws: a failure is no alert, logged.
 */
export async function trackGuestDiskFull(sql: postgres.Sql, cfg: Config, nowMs: number = Date.now()): Promise<{ count: number; detail: string; ids: string[] }> {
  try {
    // A box below the line is listed too while it is in the map, so the map
    // can drop it; every other box below the line is left out.
    const rows = await sql`
      SELECT id, disk_gb, used_pct, fresh, root, own_max, unsupported FROM (
        SELECT s.id, s.disk_gb,
               EXISTS (SELECT 1 FROM volume_mounts m WHERE m.sandbox_id = s.id
                         AND m.mount_path = '/' AND m.unmounted_at IS NULL) AS root,
               (s.metadata->'diskAutogrow'->>'maxGb')::int AS own_max,
               (s.metadata->'diskGrow'->>'unsupported') IS NOT NULL AS unsupported,
               GREATEST((s.metadata->'vmDisk'->>'usedPct')::int,
                 CASE WHEN (s.metadata->'vmDisk'->>'totalBytes')::bigint > 0 AND (s.metadata->'vmDisk'->>'availBytes')::bigint >= 0
                      THEN floor(((s.metadata->'vmDisk'->>'totalBytes')::bigint - (s.metadata->'vmDisk'->>'availBytes')::bigint) * 100.0
                                 / (s.metadata->'vmDisk'->>'totalBytes')::bigint)::int END) AS used_pct,
               COALESCE((s.metadata->'vmDisk'->>'at')::timestamptz > now() - interval '5 minutes', false) AS fresh
          FROM sandboxes s
         WHERE s.state = 'running' AND s.deleted_at IS NULL AND s.metadata ? 'vmDisk') g
       WHERE used_pct >= ${cfg.guestDiskFullPct}
          OR id IN (SELECT jsonb_object_keys(value) FROM region_state WHERE key = 'alert.guest_disk_full_since')` as unknown as Array<{ id: string; disk_gb: number; used_pct: number | null; fresh: boolean; root: boolean; own_max: number | null; unsupported: boolean }>;
    const prevRows = await sql`SELECT value FROM region_state WHERE key = 'alert.guest_disk_full_since'` as unknown as Array<{ value: unknown }>;
    const prev = (prevRows[0]?.value && typeof prevRows[0].value === 'object' ? prevRows[0].value : {}) as Record<string, string>;
    const next: Record<string, string> = {};
    const nowIso = new Date(nowMs).toISOString();
    for (const r of rows) {
      const full = Number(r.used_pct) >= cfg.guestDiskFullPct;
      if (r.fresh ? full : !!prev[r.id]) next[r.id] = prev[r.id] ?? nowIso;
    }
    await sql`INSERT INTO region_state (key, value, updated_by)
      VALUES ('alert.guest_disk_full_since', ${sql.json(next)}, 'alert-cron')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = 'alert-cron'`;
    const over = rows.filter((r) => next[r.id] && nowMs - Date.parse(next[r.id]) >= cfg.guestDiskFullMin * 60_000);
    const knobs = over.length ? await sql`SELECT key, value #>> '{}' AS v FROM app_config
      WHERE key IN ('limits.disk_autogrow_max_gb', 'limits.root_disk_autogrow')` as unknown as Array<{ key: string; v: string | null }> : [];
    const knob = (k: string) => knobs.find((x) => x.key === k)?.v;
    const fleetMaxGb = Number(knob('limits.disk_autogrow_max_gb') ?? 0) || 0;     // config.ts default 0 (off)
    const rootOn = knob('limits.root_disk_autogrow') !== 'false';                   // config.ts default true
    const detail = over.slice(0, 5).map((r) => {
      const why = guestDiskReason({ root: !!r.root, ownMaxGb: r.own_max == null ? null : Number(r.own_max), unsupported: !!r.unsupported, diskGb: Number(r.disk_gb) }, fleetMaxGb, rootOn);
      return `${r.id} ${r.used_pct}% of ${r.disk_gb} GB${why ? ` [${why}]` : ''}`;
    }).join(', ')
      + (over.length > 5 ? `, +${over.length - 5} more` : '');
    return { count: over.length, detail, ids: over.map((r) => r.id) };
  } catch (e) {
    console.error('[alert-cron] guest disk check failed:', (e as any)?.message ?? e);
    return { count: 0, detail: '', ids: [] };
  }
}

/**
 * Why autogrow left a full box full, when the box's own row says (null when it
 * does not: its host short of disk, a grow that did not land, a cap from its
 * plan). Mirrors config.ts diskAutogrowMaxGb, which diskGrow.ts grows to.
 * Prod 2026-11-14: three boxes paged guest_disk_full for hours with the
 * generic "at its cap, its host short of disk, autogrow off, or a grow that
 * does not land", and every one was simply the fleet-wide 0.
 */
export function guestDiskReason(
  b: { root: boolean; ownMaxGb: number | null; unsupported: boolean; diskGb: number },
  fleetMaxGb: number, rootAutogrow: boolean,
): string | null {
  if (b.unsupported) return 'its guest cannot grow its filesystem online';
  // config.ts diskAutogrowMaxGb: the box's own limit (0 = off) wins; else a root
  // volume grows to its plan cap when root autogrow is on; else the fleet limit.
  // The plan cap is not known here, so a box under an unknown cap says nothing.
  const max = b.ownMaxGb != null ? b.ownMaxGb : b.root ? (rootAutogrow ? Infinity : 0) : fleetMaxGb;
  if (!(max > 0)) {
    if (b.ownMaxGb != null) return 'autogrow off: the box turned it off (diskAutogrow.maxGb 0)';
    return b.root ? 'autogrow off: limits.root_disk_autogrow is false'
      : 'autogrow off: limits.disk_autogrow_max_gb is 0 and the box set no limit of its own';
  }
  if (Number.isFinite(max) && b.diskGb >= max) return `at its autogrow cap of ${max} GB`;
  return null;
}

/** Live volumes one PT_ALERT_VOL_SWEEP_STALE_HOURS window covers: each further block of them adds a window to the ceiling. */
export const VOL_SWEEP_VOLUMES_PER_WINDOW = 5000;

/** How to lift the block sweep's pause, for the pages that name it. */
const VOL_SWEEP_UNPAUSE = 'DELETE /internal/admin/config/vol.gc.block_sweep_paused';

/**
 * Why vol_sweep_stale pages, or null. Past PT_ALERT_VOL_SWEEP_STALE_HOURS
 * (H, 36) without a completed run:
 *
 *  - paused: vol.gc.block_sweep_paused is set. Named first: a paused sweep
 *    also makes no progress, and "stuck" sent people to the unit's logs for
 *    a switch someone left on (prod 2026-10-31 to 11-01).
 *
 *  - stuck: no progress for H/6 (6 h). The sweep beats region_state while it
 *    works (every root walked, every 1000 objects listed, every shard
 *    finished), so this is a sweep that is not running at all, or one wedged
 *    in a single step.
 *  - too slow: no completed run for H x ceil(live v1 volumes / 5000). One run
 *    covers every org in turn, so it is longer the more volumes there are; a
 *    run that keeps advancing but restarts (a restart redoes the walk) or
 *    crawls is caught here. 13.8k volumes (prod 2026-10-31): 108 h.
 *
 * A big fleet's run that is advancing takes longer than H and stays quiet
 * until the ceiling (2026-10-31: paged at 71 h on a run still finishing shards).
 */
export function volSweepVerdict(m: Pick<Metrics, 'volSweepStaleSec' | 'volSweepStallSec' | 'volSweepVolumes'> & Partial<Pick<Metrics, 'volSweepPausedSec'>>, cfg: Pick<Config, 'volSweepStaleHours'>, pausedDetail = ''): string | null {
  const base = cfg.volSweepStaleHours * 3600;
  if (!(m.volSweepStaleSec > base)) return null;
  if (Number(m.volSweepPausedSec) > 0) return `is PAUSED (vol.gc.block_sweep_paused=true${pausedDetail ? `, ${pausedDetail}` : ''}); unset it: ${VOL_SWEEP_UNPAUSE}`;
  const stall = base / 6;
  if (Number(m.volSweepStallSec) > stall) return `has made no progress for ${Math.round(m.volSweepStallSec / 3600)}h (stuck past ${Math.round(stall / 3600)}h)`;
  const windows = Math.max(1, Math.ceil((Number(m.volSweepVolumes) || 0) / VOL_SWEEP_VOLUMES_PER_WINDOW));
  const ceiling = base * windows;
  if (m.volSweepStaleSec > ceiling) return `is past its ${Math.round(ceiling / 3600)}h ceiling for ${m.volSweepVolumes} live volumes though still advancing (restarting or too slow)`;
  return null;
}

/** Minutes a fenced mount may stay fenced before vol_mount_fenced pages critical: the host's own handoff bound (volWedgedMax, vol_liveness.go). */
export const VOL_FENCED_CRIT_MIN = 10;

/** Minutes a stuck Cloud Hypervisor exit may stay present before ch_stuck_exit pages: the host reports it 60 s after the kill and the orphan-device reaper (PT_VOLD_UBLK_REAP) frees the held I/O within a minute or two. */
export const CH_STUCK_EXIT_CRIT_MIN = 5;

export function evaluate(m: Metrics, cfg: Config, fleetStreak: number = Number.MAX_SAFE_INTEGER, cordonedDetail: string = '', destroyedDetail: string = '', staleBackupDetail: string = '', diskTrendDetail: string = '', guestDiskDetail: string = '', volSweepPausedDetail: string = '', volSweepAbortedDetail: string = '', capacityDetail: string = '', runnerQueueDetail: string = '', runnerCapDetail: string = ''): Alert[] {
  const alerts: Alert[] = [];
  if (m.stuckProvisioning > 0)
    alerts.push({ key: 'stuck_provisioning', severity: 'critical', count: m.stuckProvisioning,
      message: `${m.stuckProvisioning} sandbox(es) stuck in provisioning >${cfg.stuckProvisioningMin}m (host-agent not completing spawns?)` });
  if (m.stuckStopping > 0)
    alerts.push({ key: 'stuck_stopping', severity: 'critical', count: m.stuckStopping,
      message: `${m.stuckStopping} sandbox(es) stuck in stopping >${cfg.stuckStoppingMin}m — the host has not paused the VM, ` +
        `or its 'stopped' completion was dropped. Every /start on them answers 409. On the host: ` +
        `journalctl -u platinum-host-agent | grep <sbx> — a 'cmd … op=sandbox.stop' line with no 'paused' after it is a ` +
        `stop blocked inside the agent (2026-09-15: behind the previous stop's S3 push); a 'paused+saved' line with the row ` +
        `still 'stopping' is a completion the CP dropped. Do NOT read 'host-agent crash?' on the command as the cause.` });
  // EVERY ready host silent at once is not a fleet outage — it is us.
  //
  // 2026-08-07 21:15: all 3 hosts read as silent for exactly ONE tick and were
  // back at 0 on the next, 2 minutes later. Their agents never stopped: every
  // heartbeat was 3-4s old and 46 VMs were running throughout. What actually
  // happened was a PostgresError ("canceling statement due to statement
  // timeout") six minutes earlier — the shared component stalled, every
  // last_heartbeat aged at once, and the page said "host down or not polling"
  // about three healthy machines.
  //
  // Independent machines do not fail simultaneously. When the silent count IS
  // the whole fleet, the evidence points at the control plane or its database,
  // and the page must say so — sending someone to check three hosts that are
  // fine is worse than not paging at all.
  if (m.silentHosts > 0 && m.readyHosts > 1 && m.silentHosts >= m.readyHosts)
    alerts.push({ key: 'cp_cannot_see_fleet', severity: 'critical', count: m.silentHosts,
      message: `ALL ${m.readyHosts} ready host(s) went silent at once — that is a control-plane or database problem, not ${m.readyHosts} simultaneous host failures. Check the CP's DB connectivity first (statement timeouts, pooler saturation: SELECT count(*) FROM pg_stat_activity vs max_connections), THEN the hosts` });
  else if (m.silentHosts > 0)
    alerts.push({ key: 'host_silent', severity: 'critical', count: m.silentHosts,
      message: `${m.silentHosts} ready host(s) silent >${cfg.hostSilentMin}m (no heartbeat — host down or not polling)` });
  // THE OTHER DIRECTION (prod us-east 2026-11-19, 07:01-10:11). After a provider
  // power cycle the CP's private NIC came up with no address. The host kept
  // heartbeating (host -> CP was fine), so host_silent and readyHosts stayed
  // green, but the CP could not reach it on :18048 and placed nothing for 3 h.
  // The only page was user_denied ("capacity / limits / denials"), which pointed
  // nowhere near the cause. Every ready host heartbeating AND unreachable from
  // here is a statement about this CP's network, and the page must say so.
  if (m.readyHosts > 0 && m.unreachableReadyHosts >= m.readyHosts)
    alerts.push({ key: 'no_placeable_host', severity: 'critical', count: m.unreachableReadyHosts,
      message: `no placeable host: all ${m.readyHosts} ready host(s) are heartbeating but this control plane cannot reach them on :18048, so every create, start, exec and file call fails. The hosts are fine; this CP's path to them is not. Check the CP's private interface still has its address (ip -br addr; a VPS power cycle can rename the NIC), its route to the hosts, and the hosts' :18048 allow-list` });
  // The CP stopped writing its own heartbeat. 180s = three missed 60s samples,
  // so one slow tick or a blue-green swap never trips it, but a genuine freeze
  // pages in ~3 minutes instead of the THIRTEEN it took a customer to notice on
  // 2026-08-08.
  if (m.cpSamplerStaleSec >= 180)
    alerts.push({ key: 'cp_sampler_stale', severity: 'critical', count: Math.round(m.cpSamplerStaleSec),
      message: `the control plane has not written a status sample for ${Math.round(m.cpSamplerStaleSec)}s — the CP process itself is wedged or dead, NOT the fleet. Hosts will look healthy because they are. Check the CP: pool saturation ([pool:req]/[pool:ctl] SATURATED), memory pressure ([mem] rss= on the CP journal), then systemctl status platinum-control-plane@*` });
  // Fire on the WEDGE, not the depth. See the queueStalled query for the
  // 2026-09-24 page this replaces. The depth still rides along in the message,
  // because it is the first thing an operator wants once the alert is real.
  if (m.queueStalled > 0)
    alerts.push({ key: 'queue_backlog', severity: 'warning', count: m.queueStalled,
      message: `${m.queueStalled} command(s) pending >${cfg.queueBacklogMin}m on host(s) that are UP but have claimed nothing in that window `
        + `(total backlog ${m.queueBacklog}). This is a wedged or orphaned queue, not a throttle — a host draining a capped `
        + `op (sandbox.archive is 4 in flight per host) keeps claiming work and does not appear here.` });
  if (m.heavyStalledHosts > 0)
    alerts.push({ key: 'heavy_ops_wedged', severity: 'critical', count: m.heavyStalledHosts,
      message: `${m.heavyStalledHosts} host(s) are UP with 3+ creates/unarchives/restores in flight >10m and finished NONE of them in that `
        + `window — the host-agent's heavy-ops gate is wedged, not slow (2026-09-26, #1290). SIGQUIT the agent for a goroutine dump before `
        + `restarting it. SELECT host_id, op, count(*), min(picked_at) FROM host_commands WHERE status = 'in_progress' GROUP BY 1, 2` });
  if (m.casGcStuckHosts > 0)
    alerts.push({ key: 'cas_gc_stuck', severity: 'warning', count: m.casGcStuckHosts,
      message: `${m.casGcStuckHosts} host(s) have failed cas.gc 3+ times in 12h with no success: the local chunk cache is not being `
        + `reclaimed (fail-closed, so nothing was deleted). SELECT host_id, status, left(error_message, 160), finished_at FROM host_commands `
        + `WHERE op = 'cas.gc' AND finished_at > now() - interval '12 hours' ORDER BY finished_at DESC` });
  // A slot that holds WAL back grows until the database disk is full: with
  // max_slot_wal_keep_size = -1 (prod) nothing caps it. Warn early, page before
  // a few GB, and say how to stop the bleed (dropping the slot loses that
  // subscription's position: it must be re-seeded, but the database survives).
  const walFix = `SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained, `
    + `to_jsonb(s)->>'inactive_since' AS inactive_since FROM pg_replication_slots s WHERE slot_type = 'logical'. Fix the subscriber; `
    + `if it cannot catch up, SELECT pg_drop_replication_slot('<slot>') (then re-seed that subscription).`;
  if (m.walSlotRetainedMb >= WAL_SLOT_CRIT_MB)
    alerts.push({ key: 'wal_slot_retention', severity: 'critical', count: sizeDoublings(m.walSlotRetainedMb),
      message: `a logical replication slot holds back ${m.walSlotRetainedMb} MB of WAL on this database (max_slot_wal_keep_size is unlimited): `
        + `the disk fills until every write fails. ${walFix}` });
  else if (m.walSlotRetainedMb >= WAL_SLOT_WARN_MB)
    alerts.push({ key: 'wal_slot_retention', severity: 'warning', count: sizeDoublings(m.walSlotRetainedMb),
      message: `a logical replication slot holds back ${m.walSlotRetainedMb} MB of WAL and growing means its subscriber is not consuming. ${walFix}` });
  if (m.walSlotInactiveMin >= WAL_SLOT_INACTIVE_CRIT_MIN)
    alerts.push({ key: 'wal_slot_inactive', severity: 'critical', count: ageHours(m.walSlotInactiveMin * 60),
      message: `a logical replication slot has had no consumer for ${m.walSlotInactiveMin} min: its subscriber is down and the slot is retaining WAL. ${walFix}` });
  else if (m.walSlotInactiveMin >= WAL_SLOT_INACTIVE_WARN_MIN)
    alerts.push({ key: 'wal_slot_inactive', severity: 'warning', count: ageHours(m.walSlotInactiveMin * 60),
      message: `a logical replication slot has had no consumer for ${m.walSlotInactiveMin} min. ${walFix}` });
  if (m.failedCommands >= cfg.failedCountThreshold)
    alerts.push({ key: 'failed_commands', severity: 'warning', count: m.failedCommands,
      message: `${m.failedCommands} host command(s) failed in the last ${cfg.failedWindowMin}m` });
  // 94 now (was 34), and still not a percentage.
  //
  // History, because this number has broken twice: 16 was right for a POOLED
  // connection (8+8 client connections multiplexed onto ~5 server backends);
  // on 2026-08-12 prod moved to a DIRECT connection, every client connection
  // became a backend, and 34 = 4×pool + 2 was set for 16 healthy / ~32 mid-swap.
  //
  // On 2026-12 the CP grew dedicated clients outside request+control (sweep,
  // status, billing, admin, prewarm, catalog, usage, spend guard, retention,
  // vol loops, live relay, background, request settlement, blockers = 30), so
  // one colour's budget is 8 + 8 + 30 = 46 rather than 16. Dev paged at 40–46
  // with no leak. The threshold is now derived from that budget in poolSize.ts:
  // 2 × 46 + 2 = 94 (two full colours mid-swap, plus 2). A leaked colour
  // (~138) is still well past it; a healthy swap (92) is not.
  //
  // Deliberately NOT a percentage of max_connections: that version paged
  // continuously because the provider holds connections at rest, making the
  // healthy baseline ~84%. An alert that fires on the steady state is the noise
  // that trains people to ignore the channel — which is exactly what the stale
  // 16 (and then 34) became the moment the architecture moved beneath it.
  if (m.ourDbConns >= cfg.dbConnLeakAt)
    alerts.push({ key: 'db_conn_leak', severity: 'critical', count: m.ourDbConns,
      message: `${m.ourDbConns} database connections held by OUR processes (direct :5432, so normal is ~${(cfg.dbConnLeakAt - 2) / 2}, ~${cfg.dbConnLeakAt - 2} mid-deploy). `
        + `A colour that leaked its pools exhausts the server, and exhaustion is silent: PgBouncer loses its `
        + `auth connection and serves the READ-ONLY REPLICA, so every write fails with SQLSTATE 25006 while `
        + `pg_is_in_recovery() still says primary and /health stays green. `
        + `Check pg_stat_activity by application_name for a platinum-cp-<pid> whose process is gone.` });
  if (m.fullHosts > 0)
    alerts.push({ key: 'host_disk', severity: 'warning', count: m.fullHosts,
      message: `${m.fullHosts} ready host(s) at >=${cfg.diskFullPct}% disk USED (real filesystem usage, not allocation)` });
  // Thresholds hardcoded (not knobs): a single host with ≥8 error events in 5m is
  // a meltdown, and ANY cordoned/disk-critical host warrants eyes. These are the
  // two that would have paged within ~1 min on 2026-07-21 instead of 90 min late.
  // >3 cleanly separates a crash from noise: prod's two real host resets
  // orphaned 13 and 10 VMs in one minute, while the only benign event in 7 days
  // was a single stray. Deliberately independent of heartbeat state — that is
  // the whole point, since the heartbeat gap is too brief to sample reliably.
  if (m.hostVmLoss > 3)
    alerts.push({ key: 'host_vm_loss', severity: 'critical', count: m.hostVmLoss,
      message: `a single host lost ${m.hostVmLoss} running sandboxes in one minute (phantom_reaped burst — host hard-reset/crash; survivors rolled back to their last backup)` });
  if (m.hostErrorSpike >= 8)
    alerts.push({ key: 'host_error_spike', severity: 'critical', count: m.hostErrorSpike,
      message: `a single host emitted ${m.hostErrorSpike} error events in 5m (host melting down — e.g. an archive/backup storm; check host_events)` });
  if (m.recurringFailure >= cfg.recurringFailureCount)
    alerts.push({ key: 'recurring_failure', severity: 'warning', count: m.recurringFailure,
      message: `one error class repeated ${m.recurringFailure}× in the last hour fleet-wide — a slow bleed the 5m spike check cannot see; run: SELECT left(message,60), count(*) FROM host_events WHERE severity='error' AND ts > now() - interval '1 hour' GROUP BY 1 ORDER BY 2 DESC LIMIT 5` });
  if (m.edgePreviewFailing > 0)
    alerts.push({ key: 'edge_preview_failing', severity: 'critical', count: m.edgePreviewFailing,
      message: `${m.edgePreviewFailing} host edge(s) failing real previews across several sandboxes in the last 5 min (no response head, or 503 route-lookup-unavailable). `
        + `The host's edge watchdog restarts a hung edge on its own; if this repeats: journalctl -u platinum-edge-proxy -u platinum-edge-watchdog on the host, then infra/restart-edge-proxy.sh. host_events kind=edge_preview_failing names the host` });
  if (m.edgeRoutesDead > 0)
    alerts.push({ key: 'edge_routes_dead', severity: 'critical', count: m.edgeRoutesDead,
      message: `${m.edgeRoutesDead} host(s): the edge refuses the CP's route hint AND its database lookup gives no answer — every preview there answers 503 route-lookup-unavailable. `
        + `Check host_events kind=edge_hints_refused; compare EDGE_HMAC_SECRET (and EDGE_HINT_SECRET) between the CP and /etc/platinum/edge-proxy.env` });
  else if (m.edgeRoutesFromDb > 0)
    alerts.push({ key: 'edge_routes_from_database', severity: 'warning', count: m.edgeRoutesFromDb,
      message: `${m.edgeRoutesFromDb} host(s): the edge refuses the CP's route hint, so every preview there waits on a database query from the host (the #3249 outage shape). `
        + `Compare EDGE_HMAC_SECRET (and EDGE_HINT_SECRET) between the CP and /etc/platinum/edge-proxy.env, then roll the host's edge` });
  if (m.cordonedOrDiskCrit > 0)
    alerts.push({ key: 'host_cordoned', severity: 'critical', count: m.cordonedOrDiskCrit,
      message: `${m.cordonedOrDiskCrit} host(s) cordoned — not taking new work: ${cordonedDetail || 'reason unavailable'}`
        + ` (a cordon self-heals for slow_boot/disk_pressure/edge_down; host_reset and probation need an operator)` });
  if (m.diskCritical > 0)
    alerts.push({ key: 'host_disk_critical', severity: 'critical', count: m.diskCritical,
      message: `${m.diskCritical} host(s) above 92% disk — placement refused and builds will ENOSPC` });
  // INVERTED metric (smaller = worse). A failed query leaves it at the Infinity
  // default rather than 0, so a broken check can never fire a false critical.
  // count is the DEFICIT (how far below the warn line), not the slot count.
  // The gate compares counts to decide whether a repeat is worse, and this is
  // the one INVERTED metric — pushing the raw slot number made recovery look
  // like deterioration (3 slots → 8 re-paged) and deterioration look like
  // recovery. The human-readable message still carries the real slot number;
  // only the machine-comparable field is normalised. Note this is also emitted
  // as the Better Stack `count` extra and the webhook field.
  const fleetDeficit = Math.max(0, cfg.fleetSlotsWarn - m.fleetSlots);
  if (cfg.fleetCheckEnabled && m.fleetSlots < cfg.fleetSlotsCrit && fleetStreak >= cfg.fleetBreachTicks)
    alerts.push({ key: 'fleet_capacity_low', severity: 'critical', count: fleetDeficit,
      message: `fleet can place only ${m.fleetSlots} more ${boxShape(cfg)} box(es) (ready+uncordoned general hosts, by CPU, RAM and disk allocation) — the next new window gets refused; add a host NOW (infra/host-install.sh)` });
  else if (cfg.fleetCheckEnabled && m.fleetSlots < cfg.fleetSlotsWarn && fleetStreak >= cfg.fleetBreachTicks)
    alerts.push({ key: 'fleet_capacity_low', severity: 'warning', count: fleetDeficit,
      message: `fleet placement headroom is down to ${m.fleetSlots} × ${boxShape(cfg)} boxes (warn <${cfg.fleetSlotsWarn}) — capacity is thinning; plan a host add before the next burst` });
  if ((m.guestDiskFull ?? 0) > 0)
    alerts.push({ key: 'guest_disk_full', severity: 'warning', count: m.guestDiskFull!,
      message: `${m.guestDiskFull} running box(es) at >=${cfg.guestDiskFullPct}% of their own disk for over ${cfg.guestDiskFullMin}m`
        + `${guestDiskDetail ? ` (${guestDiskDetail})` : ''}: autogrow did not help (the reason is in brackets where the box's row says; otherwise its host short of disk or a grow that does not land); `
        + `the guest is about to ENOSPC. Check the box's host_events (vm_disk_grown, vm_disk_pressure) and metadata.diskGrow` });
  // DISK EQUILIBRIUM. Every other disk check is a level; this is the slope.
  // On 2026-08-17 the fleet sat at 63/62/52% — every level check green — while
  // filling at a measured ~1.3 TiB/day, which was 4 days of headroom. Nobody was
  // told until a human asked. A capacity problem you learn about at 92% is a
  // capacity problem you learn about too late.
  //
  // WARNING, not critical, and deliberately: nothing is broken yet and there is
  // by construction more than a week to act. Making it critical would put a
  // page with no immediate action next to the ones that mean data is at risk.
  //
  // `> 0` is load-bearing, not defensive noise. An all-zero Metrics object is
  // this file's own sentinel for "NOTHING was measured" — the db_unreachable
  // alert says exactly that — so a check whose zero value means "no days left"
  // would page catastrophically on the one run that measured nothing at all.
  // The query never emits 0 either (see worst_headroom above), so 0 here can
  // only be the sentinel.
  if (Number.isFinite(m.diskDaysToValve) && m.diskDaysToValve > 0 && m.diskDaysToValve < DISK_DAYS_WARN)
    alerts.push({ key: 'disk_equilibrium', severity: 'warning', count: Math.floor(m.diskDaysToValve),
      message: `host disk reaches the 85% reclaim valve in ~${m.diskDaysToValve.toFixed(1)} days at the growth `
        + `measured over the last ${DISK_ANCHOR_MIN_H}h+ — this is the SLOPE, not a level; every level check is still green. `
        + `${diskTrendDetail || 'per-host detail unavailable'}. `
        + `Reclaim (cas-gc sweep, orphaned warm replicas) or add a host before the valve starts evicting.` });
  if (m.failedBuilds >= cfg.buildFailThreshold)
    alerts.push({ key: 'build_failed', severity: 'critical', count: m.failedBuilds,
      message: `${m.failedBuilds} template build(s) FAILED in the last ${cfg.buildWindowMin}m — check templates.build_logs for the reason` });
  if (m.buildsWithoutHost > 0)
    alerts.push({ key: 'builds_without_host', severity: 'critical', count: m.buildsWithoutHost,
      message: `${m.buildsWithoutHost} template build(s) have waited over 5m for a host that builds in VMs. Their region uses no other, and they fail after 30m. `
        + `Look at the hosts with metadata.vmBuildV: silent, vmBuildV 0 (the agent's log says what it lacks) or full. A dead one leaves the count when it is drained` });
  // ONE is enough. This counts running sandboxes whose only copy is the local
  // disk of one machine, and the fleet loses a host to a hard reset every 7-10
  // days — so the count is how many customers lose their work when it happens
  // next. Everything else on this page is recoverable; this one is not.
  if (m.staleBackups > 0)
    alerts.push({ key: 'backup_stale', severity: 'critical', count: m.staleBackups,
      // The wording tracks the clock. It used to say "no off-host backup newer
      // than 6h", which was true of a box that had been stopped for 11 of those
      // hours and running for 112 seconds — the 2026-08-17 12:02:02Z page. What
      // the alert can actually claim is UNPROTECTED RUNNING TIME, so it says
      // that. Rewording changes the Better Stack fingerprint and re-pages once;
      // worth it, because the old sentence described something the query no
      // longer measures.
      message: `${m.staleBackups} RUNNING sandbox(es) have been running more than ${BACKUP_STALE_MIN / 60}h `
        + `(or ${BACKUP_STALE_INTERVAL_MULTIPLE}× their own backup_interval_min, whichever is longer) since their last off-host copy — that much work is lost if the host is. `
        + `Normal per-host lag is ~1.9h, so this is not the backup deficit. `
        // NAMED, not a query to run later. The ten firings on 2026-08-16 each
        // shipped a SELECT instead of an answer, and the answer expires: the two
        // real sandboxes behind the 13:33:56Z page had stopped by 13:35. Worse,
        // that SELECT filters state='running' AS IT IS NOW, so running it late
        // returns nothing and a TRUE page reads as a false one.
        + `Unprotected now: ${staleBackupDetail || 'detail unavailable'}.`
        + ` They are still running — back them up or stop them; once one stops, the exposure ends but so does the evidence.`
        + ` Where a reason is shown it is the host's last verdict on that sandbox: an integrity-gate refusal of a FROZEN capture is real guest filesystem damage no retry heals (stop and fsck, or delete, the sandbox); a headroom deferral means the host's data disk is at the floor.` });
  // ONE is the threshold, and it is not a judgement call: this counts sandboxes
  // whose data the platform destroyed while a restore would have worked. Six in
  // the twelve days the ledger has existed, none in the last 24 hours — this is
  // not a noisy signal that needs smoothing, and a "2 or more" version of it
  // would have stayed silent for the 2026-08-12 incident, which was one.
  //
  // The message states exactly what was measured and nothing wider: the count,
  // which sandbox and org, the recorded cause, that a COMPLETED backup existed
  // at the moment of deletion, the command that undoes it, and the deadline
  // after which it cannot be undone. An operator should never have to open psql
  // to find out whether this page is urgent.
  if (m.restorableDestroyed > 0)
    alerts.push({ key: 'restorable_destroyed', severity: 'critical', count: m.restorableDestroyed,
      message: `${m.restorableDestroyed} sandbox(es) DESTROYED BY THE PLATFORM in the last 60m while a COMPLETED backup existed`
        + ` — recoverable customer data we deleted, not a user delete: ${destroyedDetail || 'detail unavailable'}.`
        + ` Restore each NOW with POST /v1/sandboxes/:id/restore-from-backup.`
        + ` RECOVERY IS TIME-LIMITED: the reconciler purge reaps the S3 objects 90 days after the tombstone, and then it is permanent.` });
  // ── the compact-read boundary ────────────────────────────────────────────
  //
  // ONE IS THE THRESHOLD on all three, and none of them is a judgement call.
  // Each counts usage that is already being billed wrongly: not a resource
  // running low, not a retry that might succeed, but money moved against a
  // number no reader can reproduce. There is no benign version of any of them
  // — the writer's parity with the raw rows is exact by construction while both
  // are written — so smoothing them would only delay a wrong invoice.
  //
  // Zero unless a boundary is set, so a fleet that has not cut over cannot
  // produce any of these, and the re-notify gate already stops a standing
  // condition paging every two minutes.
  if (m.cutoverUncoveredRows > 0)
    alerts.push({ key: 'billing_uncovered_usage', severity: 'critical', count: m.cutoverUncoveredRows,
      message: `${m.cutoverUncoveredRows} metered uptime row(s) in the last 30m sit ABOVE the compact-read boundary with no segment covering them`
        + ` — a control plane WITHOUT the segment writer is still settling. Above the boundary nothing reads raw rows and there is no segment to read instead,`
        + ` so this usage is counted by NEITHER representation while the wallet is still debited for it: invoices and spend limits are silently short.`
        + ` The cutover pre-flight cannot prevent this (fleet readiness is evidence, not proof — an OLD control plane that was idle during the check passes it).`
        + ` Find the process: SELECT sandbox_id, max(ts) FROM billing_events WHERE event_type='sandbox.uptime' AND ts > now() - interval '30 minutes' GROUP BY 1 ORDER BY 2 DESC;`
        + ` then drain it. The rows are append-only, so nothing is lost — but nothing counts them until the gap is repaired either.` });
  if (m.cutoverStraddling > 0)
    alerts.push({ key: 'billing_boundary_straddle', severity: 'critical', count: m.cutoverStraddling,
      message: `${m.cutoverStraddling} usage segment(s) span the compact-read boundary and absorbed more than one settlement`
        + ` — the seconds below the boundary are counted as raw rows AND inside the segment, so those customers are billed TWICE for them, in every report from now on.`
        + ` Zero is the only acceptable value (GET /internal/admin/billing/cutover/verify).` });
  if (m.segmentInvariantBreaches > 0)
    alerts.push({ key: 'billing_segment_invariant', severity: 'critical', count: m.segmentInvariantBreaches,
      message: `${m.segmentInvariantBreaches} usage segment(s) breach a writer invariant every reader's apportionment rests on`
        + ` (more than one open segment for a resource, a close misaligned with its own settled_through, more seconds billed than the segment spans, or wall-clock lost without a cap).`
        + ` Past the cutover the segments ARE the usage record, so this is not a reporting artefact — it is the number the invoice is built from.`
        + ` GET /internal/admin/billing/reconcile names the rows.` });
  // Same threshold of one, and for a stronger reason than the three above: this
  // is not a count of wrong numbers, it is a count of times the DATABASE had to
  // stop a control plane from taking money for usage it could not record. The
  // money itself is safe — a refused settlement writes nothing and leaves the
  // watermark open, so the next compatible settlement bills the interval in full
  // — which is exactly why this must page: nothing else will ever notice, and the
  // offending process keeps metering into a void until somebody drains it.
  if (m.usageExportRetentionLagSec > cfg.usageExportLagSec)
    alerts.push({ key: 'usage_export_retention_behind', severity: 'warning',
      count: Math.round(m.usageExportRetentionLagSec / 3600),
      message: `shadow usage retention is ${Math.round(m.usageExportRetentionLagSec / 3600)}h behind its own cutoff — `
        + `billing_usage_outbox is growing faster than the pruner removes it, and the pruner will keep reporting `
        + `successful runs the whole way down. This is the billing_events growth incident in a second table. `
        + `Check platinum_usage_export_retention_drained (0 = every run is stopping on its budget) and `
        + `platinum_usage_export_retention_lag_s on the leader, then raise `
        + `limits.usage_export_retention_run_budget_ms or lower limits.usage_export_retention_busy_interval_seconds. `
        + `Nothing here is lost usage: pending, delivering and quarantined rows are never pruned` });
  if (m.usageExportUnprunedAgeSec > cfg.usageExportNoRetentionDays * 86400)
    alerts.push({ key: 'usage_export_retention_off', severity: 'warning',
      count: Math.round(m.usageExportUnprunedAgeSec / 86400),
      message: `shadow usage capture is ON with NO retention window, and the oldest delivered row is `
        + `${Math.round(m.usageExportUnprunedAgeSec / 86400)} days old — billing_usage_outbox is append-only and `
        + `nothing is removing it. limits.usage_export_retention_days is 0, which is the shipped default, so this `
        + `state is reached by enabling capture and changing nothing else. Set a retention window` });
  if (cfg.guestUnreachableCheckEnabled && m.guestUnreachable > 0)
    alerts.push({ key: 'guest_unreachable', severity: 'critical', count: m.guestUnreachable,
      message: `${m.guestUnreachable} running sandbox(es) have not answered their host for over `
        + `${cfg.guestUnreachableMisses * 30}s: exec, terminals and links fail, and a root disk stops saving (its freeze needs the guest). `
        + `The guest may well be running: first check its Cloud Hypervisor (host-diagnostics.yml sandbox=<id>: ch_fd_table, ch.log; `
        + `2026-11-02 it was out of file descriptors; 2026-11-04 a freeze storm: vold's journal "guest writing hard" / "an earlier thaw never answered"). `
        + `PTXP boxes restart by themselves after PT_BOX_HEAL_AFTER_S (boxRestart.ts, a ptxp.box.healed event); a stop is safe: the host keeps unsaved writes and the box starts only once its disk has saved. `
        + `SELECT id, host_id, metadata->'agent' FROM sandboxes WHERE deleted_at IS NULL AND state = 'running' `
        + `AND metadata->'agent'->>'ready' = 'false' ORDER BY (metadata->'agent'->>'misses')::int DESC` });
  if ((m.chStuckExitsLong ?? 0) > 0)
    alerts.push({ key: 'ch_stuck_exit', severity: 'critical', count: m.chStuckExitsLong!,
      message: `${m.chStuckExitsLong} Cloud Hypervisor process(es) were killed and have not exited for over ${CH_STUCK_EXIT_CRIT_MIN} min: a task in uninterruptible I/O holds each `
        + `(2026-10-30 .126: io_uring workers in submit_bio_wait on a ublk device no vold served). Its box is listed wedged and starts elsewhere; `
        + `vold's orphan-device reaper (PT_VOLD_UBLK_REAP) fails the held I/O within a minute or two, which lets the process exit. If one stays: `
        + `host-diagnostics.yml hosts=<ip> (uninterruptible_tasks, ublk_devices). Never reboot a host for it without draining. `
        + `SELECT id, metadata->'chStuckExits' FROM hosts WHERE jsonb_typeof(metadata->'chStuckExits') = 'array'` });
  // ── Volumes v1 ───────────────────────────────────────────────────────────
  const rpoSql = `SELECT m.id, m.sandbox_id, m.host_id, m.mount_path, m.dirty_bytes, m.backpressure, now() - m.unsaved_since AS unsaved_for, m.error FROM volume_mounts m `
    + `WHERE m.unmounted_at IS NULL AND m.read_only = false AND m.unsaved_since IS NOT NULL ORDER BY m.unsaved_since LIMIT 20`;
  if ((m.volRpoBreachedLong ?? 0) > 0)
    alerts.push({ key: 'vol_rpo_breach_sustained', severity: 'critical', count: m.volRpoBreachedLong!,
      message: `${m.volRpoBreachedLong} live disk(s) have writes unsaved for over ${cfg.volRpoPageX * cfg.volRpoTargetS} s, ${cfg.volRpoPageX}x the ${cfg.volRpoTargetS} s RPO. `
        + `Their host has already slowed the writers and saved without the guest, so the commit path itself is failing (object storage, the control plane, or that host's credentials): `
        + `a host loss now loses those minutes of work. The error on the row says why. ${rpoSql}` });
  else if ((m.volRpoBreached ?? 0) > 0)
    alerts.push({ key: 'vol_rpo_breach', severity: 'warning', count: m.volRpoBreached!,
      message: `${m.volRpoBreached} live disk(s) are past the ${cfg.volRpoTargetS} s RPO: writes older than that are not saved yet (a host loss would lose them). `
        + `The host slows their writers and saves crash-consistently on its own; this pages if it lasts ${cfg.volRpoPageX}x the target. ${rpoSql}` });
  if (m.volLiveSaveStalled > 0)
    alerts.push({ key: 'vol_live_save_stalled', severity: 'critical', count: m.volLiveSaveStalled,
      message: `${m.volLiveSaveStalled} live root or work disk(s) are not saving: a commit error for over ${cfg.volSaveErrorMin}m, or over `
        + `${Math.round(cfg.volSaveStalledBytes / 1024)} KiB unsaved with no commit for ${cfg.volSaveStalledMin}m. Those writes exist only on one host's disk: `
        + `a stop that cannot save them, or a host reboot, loses them (2026-10-27: 14.6 GB). The box keeps running; do NOT stop or migrate it until a save lands. `
        + `The error says why (tree_too_large: the guest must delete files; S3 errors: that host's storage credentials). `
        + `SELECT m.id, m.sandbox_id, m.host_id, m.mount_path, m.state, m.dirty_bytes, m.last_commit_at, m.error FROM volume_mounts m `
        + `WHERE m.unmounted_at IS NULL AND m.state IN ('mounted','unflushed') AND (m.mount_path = '/' OR m.exclusive) AND m.dirty_bytes > ${VOL_THAW_NOISE_BYTES} `
        + `ORDER BY COALESCE(m.last_commit_at, m.created_at)` });
  if ((m.volFencedMounts ?? 0) > 0) {
    // Warning on sight: most fences lift once the slow state write ends.
    // Critical once one has held past VOL_FENCED_CRIT_MIN.
    const long = m.volFencedMountsLong ?? 0;
    alerts.push({ key: 'vol_mount_fenced', severity: long > 0 ? 'critical' : 'warning', count: m.volFencedMounts!,
      message: `${m.volFencedMounts} volume mount(s) fenced by their host${long > 0 ? `, ${long} for over ${VOL_FENCED_CRIT_MIN}m` : ''}: the mount's state lock stayed held for minutes, so its I/O fails `
        + `(the sandbox sees a failed disk) while the daemon serves every other mount. The fence lifts once the lock frees; one still stuck `
        + `10 minutes later hands the daemon off. SELECT h.id, e FROM hosts h, jsonb_array_elements(h.metadata->'volUnflushed') e `
        + `WHERE jsonb_typeof(h.metadata->'volUnflushed') = 'array' AND e->>'fenced' = 'true'` });
  }
  if (m.volUnflushedStale > 0)
    alerts.push({ key: 'vol_unflushed', severity: 'critical', count: m.volUnflushedStale,
      message: `${m.volUnflushedStale} volume mount(s) unflushed for over ${cfg.volUnflushedMin}m: their final commit keeps failing and the `
        + `uncommitted data exists only on that host's disk (lost if the host dies). Usually S3 credentials or the bucket policy on that host. `
        + `SELECT m.id, m.host_id, m.volume_id, m.error, m.updated_at FROM volume_mounts m WHERE m.state = 'unflushed' AND m.unmounted_at IS NULL ORDER BY m.updated_at` });
  if (m.volMergeFailed > 0)
    alerts.push({ key: 'vol_merge_failed', severity: 'critical', count: m.volMergeFailed,
      message: `${m.volMergeFailed} volume merge job(s) parked as failed: committed data that is not on its volume's head. `
        + `The side commits are pinned, and a mount that is still live commits the same changes again on its own (which clears this). `
        + `The rest are from mounts that are gone. Read the reason (SELECT id, volume_id, error FROM volume_merge_jobs WHERE state = 'failed' `
        + `AND superseded_at IS NULL), fix it, then POST /internal/admin/vol/merge-jobs/<id>/retry (it merges onto the current head, so its `
        + `files overwrite newer versions of the same paths)` });
  if (m.volMergeBacklogAgeSec > cfg.volMergeBacklogMin * 60)
    alerts.push({ key: 'vol_merge_backlog', severity: 'warning', count: Math.round(m.volMergeBacklogAgeSec / 60),
      message: `a volume's merges have made no progress for ${Math.round(m.volMergeBacklogAgeSec / 60)}m: writers on that volume do not see each other's commits. `
        + `A lost gateway host is reassigned within a minute, so this is a batch failing and backing off (volume_merge_jobs.error) or no healthy vol-capable host` });
  const sweep = volSweepVerdict(m, cfg, volSweepPausedDetail);
  if (sweep)
    alerts.push({ key: 'vol_sweep_stale', severity: 'warning', count: ageHours(m.volSweepStaleSec),
      message: `the volume block sweep has not completed for ${Math.round(m.volSweepStaleSec / 3600)}h and ${sweep}: volume unique_bytes `
        + `(the bill) is stale and deleted data is not reclaimed. Check 'journalctl -u platinum-vol-sweep' on the CP box (or the CP's `
        + `'[vol-gc]' lines where the unit is not installed) and region_state 'vol.gc.block_sweep%'` });
  // Paused long enough to matter, before the stale page would say so (H/6,
  // the same bound as a stall). Only when vol_sweep_stale is quiet: that page
  // already names the pause.
  else if (Number(m.volSweepPausedSec) > cfg.volSweepStaleHours * 3600 / 6)
    alerts.push({ key: 'vol_sweep_paused', severity: 'warning', count: ageHours(m.volSweepPausedSec),
      message: `the volume block sweep has been PAUSED for ${Math.floor(m.volSweepPausedSec / 3600)}h (vol.gc.block_sweep_paused=true`
        + `${volSweepPausedDetail ? `, ${volSweepPausedDetail}` : ''}). The switch is global: no region sweeps, so volume unique_bytes (the bill) `
        + `and the reclaim of deleted data are frozen everywhere. A run's finished shards are kept while it is paused. Unset it: ${VOL_SWEEP_UNPAUSE}` });
  if (m.volCommitJsonLag > 0)
    alerts.push({ key: 'vol_commit_json_lag', severity: 'warning', count: m.volCommitJsonLag,
      message: `${m.volCommitJsonLag} volume commit(s) have no commit.json in S3 after 10 minutes: the bucket alone cannot rebuild those heads. `
        + `The CP retries every minute; persistent lag means the CP cannot write to the volume bucket` });
  // cas.gc.behind is judged at the end of a run, so it cannot see the runs stopping:
  // a timer that went quiet, a tick that never fires. One a day and a 12 h cap
  // leave a report no more than ~24 h old, so this is two runs missed.
  if (m.casSweepStaleSec > cfg.casSweepStaleHours * 3600)
    alerts.push({ key: 'cas_sweep_stale', severity: 'warning', count: ageHours(m.casSweepStaleSec),
      message: `no CAS chunk sweep run has finished for ${Math.round(m.casSweepStaleSec / 3600)}h, so nothing is reclaiming dead chunks from S3. `
        + 'Check systemctl list-timers platinum-cas-gc.timer and journalctl -u platinum-cas-gc-tick; a timer stuck in "running" needs systemctl restart. '
        + `region_state 'cas.gc.sweep_report' holds the last run.` });
  // Louder than an aborted run: these orgs' stored-bytes estimates are not
  // measured, so their volume writes are judged on a capped guess (vol/service.ts
  // staleCapped) and their storage is not billed.
  if (m.volOrgsUnmeasured > 0)
    alerts.push({ key: 'vol_org_unmeasured', severity: 'critical', count: m.volOrgsUnmeasured,
      message: `${m.volOrgsUnmeasured} org(s) have had no volume measured by the block sweep for over ${cfg.volSweepStaleHours}h: their storage is not billed `
        + `and their volume budgets are judged on an estimate. region_state 'vol.gc.block_sweep' -> abortedWhy says why; repair that, the estimate is not a steady state` });
  if (m.volSweepAborted > 0)
    alerts.push({ key: 'vol_sweep_aborted', severity: 'warning', count: m.volSweepAborted,
      message: `the last volume block sweep aborted for ${m.volSweepAborted} org(s): their unique_bytes (the bill) was not refreshed and `
        + `nothing of theirs was reclaimed.${volSweepAbortedDetail ? ` ${volSweepAbortedDetail}.` : ''} region_state 'vol.gc.block_sweep' -> abortedOrgs and abortedWhy name them; 'journalctl -u platinum-vol-sweep' on the CP box `
        + `(or the CP's '[vol-gc]' lines where the unit is not installed) says why` });
  // The capacity plan. Production only (fleetCheckEnabled): dev and staging
  // fleets are toys packed with test junk. The plan already caps every org's
  // demand at its limit, so "buy" means the limits in force do not fit the
  // hardware at the measured use, not that one org ran away.
  if (cfg.fleetCheckEnabled && m.capacityCriticalPools > 0)
    alerts.push({ key: 'capacity_critical', severity: 'critical', count: m.capacityCriticalPools,
      message: `${m.capacityCriticalPools} host pool(s) are at or past their allocatable capacity: new creates are being or will be refused. `
        + `${capacityDetail || 'See the admin Capacity page.'} Add hosts (infra/host-install.sh) or lower the tiers that drive the peak.` });
  else if (cfg.fleetCheckEnabled && m.capacityHostsToBuy > 0)
    alerts.push({ key: 'capacity_buy', severity: 'warning', count: m.capacityHostsToBuy,
      message: `the capacity plan says buy ${m.capacityHostsToBuy} host(s): ${capacityDetail || 'see the admin Capacity page'}` });
  if (m.capacityPlanAgeSec > 1800)
    alerts.push({ key: 'capacity_plan_stale', severity: 'warning', count: Math.round(m.capacityPlanAgeSec / 60),
      message: `the capacity plan is ${Math.round(m.capacityPlanAgeSec / 60)} minutes old (refreshed every 5): the region leader's planner is not running. `
        + `Its '[capacity]' log lines on the leader CP say why; the admin Capacity page and the buy alert are stale until it runs` });
  if (m.runnerControllerAgeSec > 600)
    alerts.push({ key: 'runner_controller_stale', severity: 'warning', count: ageHours(m.runnerControllerAgeSec),
      message: `the runner controller last finished a pass ${Math.round(m.runnerControllerAgeSec / 60)} minutes ago (one every 10 s on the region leader): `
        + `queued CI jobs get no runner VM. region_state 'runners.controller' holds its last error; its '[runners]' log lines on the leader CP say more` });
  if (m.volMetaFlushLag > 0)
    alerts.push({ key: 'vol_meta_flush_lag', severity: 'warning', count: m.volMetaFlushLag,
      message: `${m.volMetaFlushLag} volume commit(s) still hold their inline metadata only in Postgres after 5 minutes (the CP flushes it `
        + `to S3 at 30 s): their commit.json waits, and past an hour the block sweep stops for that org. The CP leader's '[vol] metadata flush' `
        + `lines say why; usually the CP cannot write to the volume bucket. SELECT id, volume_id, created_at FROM volume_commits WHERE meta_flushed = false` });
  if ((m.volMetaLost ?? 0) > 0)
    alerts.push({ key: 'vol_meta_lost', severity: 'critical', count: m.volMetaLost!,
      message: `object storage lost ${m.volMetaLost} volume metadata object(s) it had acknowledged (map segments, index pages, image.json or `
        + `index.bin) in the last 24 h. The CP wrote each back from its held copy (volume_commit_meta) when it could; the leader's '[vol] held metadata LOST' `
        + `lines name every key and whether it was restored. Other objects written at the same time may be gone too and have no held copy: `
        + `check the provider's status. SELECT org_id, volume_id, commit_id, kind, sha, lost_at, checks FROM volume_commit_meta `
        + `WHERE lost_at > now() - interval '24 hours'` });
  if ((m.volObjectsMissing ?? 0) > 0)
    alerts.push({ key: 'vol_object_missing', severity: 'critical', count: m.volObjectsMissing!,
      message: `the volume scrub found ${m.volObjectsMissing} object(s) a live commit references missing from object storage, with no held copy `
        + `to write back: those commits do not read. The leader's '[vol-scrub] MISSING' lines name each key; a host's map cache `
        + `(/var/platinum/data/vol/maps, images) or its L1 may still hold one. SELECT value->'missing' FROM region_state WHERE key = 'vol.scrub'` });
  if (m.volFastAckPendingStale > 0)
    alerts.push({ key: 'vol_fast_ack_pending_age', severity: 'warning', count: m.volFastAckPendingStale,
      message: `${m.volFastAckPendingStale} volume(s) have fast-acked blocks that are not in S3 after 5 minutes: they exist only on the writing `
        + `host's NVMe and the L2 node. A silent writer is covered by volume.flush_l2 on another host; this means S3 is failing or no vol_v>=2 host `
        + `can run it. SELECT volume_id, host_id, l2_node, count(*), min(created_at) FROM volume_pending_blocks WHERE lost_at IS NULL GROUP BY 1, 2, 3` });
  if (m.volFastAckLost > 0)
    alerts.push({ key: 'vol_fast_ack_lost', severity: 'critical', count: m.volFastAckLost,
      message: `${m.volFastAckLost} fast-acked volume commit(s) were LOST in the last 24h: the writing host and the L2 node both lost the blocks `
        + `before they reached S3. Each volume's head was rewound to its last durable commit (a restore commit) and the writer's mounts were `
        + `marked lost. SELECT DISTINCT volume_id, commit_id, host_id, l2_node, lost_at FROM volume_pending_blocks WHERE lost_at IS NOT NULL` });
  if (m.writerFenceHits > 0)
    alerts.push({ key: 'billing_writer_fenced', severity: 'critical', count: m.writerFenceHits,
      message: `${m.writerFenceHits} settlement(s) in the last 30m were REFUSED by the database billing fence`
        + ` — a control plane that advances the billing watermark WITHOUT writing a segment is live and settling above the compact-read boundary.`
        + ` In 'accumulators' mode that process would debit wallets while recording the interval neither as a raw row nor as a segment, which no other check can see:`
        + ` it leaves nothing behind to be found. The intervals are retained (the watermark stays open and the next compatible settlement bills them in full), so this is not lost revenue — it is an incompatible build that must be drained.`
        + ` Name it: SELECT application, client_addr, backend_pid, count(*), max(refused_at) FROM billing_writer_fence_hits WHERE refused_at > now() - interval '30 minutes' GROUP BY 1,2,3 ORDER BY 4 DESC;` });
  // NOT A COUNT OF ANYTHING GOING WRONG -- a count of the thing that would tell
  // us. Above the boundary the fence is the only check that can see an
  // 'accumulators'-mode offender, because that offender leaves nothing behind for
  // the other checks to find. So its absence is silent by construction:
  // billing_writer_fenced stays at zero precisely because nothing is refusing.
  if (m.fenceMissing > 0)
    alerts.push({ key: 'billing_fence_missing', severity: 'critical', count: m.fenceMissing,
      message: `the database billing writer fence is MISSING, DISABLED or not ENABLE ALWAYS while the compact-read boundary is set`
        + ` — the one check that can see a control plane advancing the billing watermark without writing a segment is not there.`
        + ` billing_writer_fenced will read zero for as long as this lasts, because a fence that does not exist refuses nothing.`
        + ` Restore it: bun run db:migrate (migrations 0082-0085), then verify:`
        + ` SELECT tgname, tgenabled FROM pg_trigger WHERE tgname = 'trg_billing_refuse_unstamped_settlement'; -- expect tgenabled = 'A'` });
  // ── the uptime sampler's own budget ──────────────────────────────────────
  //
  // Two checks, one condition seen from both ends. The ceiling is the cause and
  // arrives with lead time; the watermark age is the consequence and also fires
  // for a sampler that is not running at all. Neither can be inferred from any
  // other check here: every host stays healthy, every command succeeds, and the
  // only symptom is that some customers are billed later than others — or, in
  // the shape this replaces, not at all.
  if (m.billingSampleCeilingPct >= cfg.billingCeilingCritPct)
    alerts.push({ key: 'billing_sample_ceiling', severity: 'critical', count: m.billingSampleCeilingPct,
      message: `billable sandboxes are at ${m.billingSampleCeilingPct}% of the uptime sampler's per-cycle scan budget (${SAMPLE_CEILING} candidates)`
        + ` — every cycle now stops early and part of the fleet is settled on a LATER cycle, so settlement latency is a multiple of 60s and climbing with the fleet.`
        + ` Nothing is lost (the watermark advances only to the instant billed), but the backlog compounds and MAX_SAMPLE_SECS bounds what one cycle can drain.`
        + ` Confirm: platinum_billing_sample_batch_stops_total is increasing. Fix by shrinking the candidate set (finalize watermarks for dead sandboxes) or raising the sampler's budget deliberately.` });
  else if (m.billingSampleCeilingPct >= cfg.billingCeilingWarnPct)
    alerts.push({ key: 'billing_sample_ceiling', severity: 'warning', count: m.billingSampleCeilingPct,
      message: `billable sandboxes are at ${m.billingSampleCeilingPct}% of the uptime sampler's per-cycle scan budget (${SAMPLE_CEILING} candidates)`
        + ` — at 100% the cycle starts stopping early and settlement latency stops being 60s. This is the lead time; there is none after the cliff.` });
  if (m.billingUnsettledSec >= cfg.billingUnsettledCritSec)
    alerts.push({ key: 'billing_unsettled_age', severity: 'critical', count: ageHours(m.billingUnsettledSec),
      message: `the oldest unsettled billing watermark is ${m.billingUnsettledSec}s old`
        + ` — usage is metered but not settled, and past billing.max_arrears_secs the excess is WRITTEN OFF rather than billed.`
        + ` Either the sampler is not running (check the leader and platinum_billing_sample_cycles_total), or it is running and cannot keep up (check platinum_billing_sample_batch_stops_total).`
        + ` Name the laggards: SELECT w.sandbox_id, s.state, w.billed_through FROM sandbox_billing_watermark w JOIN sandboxes s ON s.id = w.sandbox_id WHERE w.finalized_at IS NULL AND s.deleted_at IS NULL ORDER BY w.billed_through LIMIT 20;` });
  else if (m.billingUnsettledSec >= cfg.billingUnsettledWarnSec)
    alerts.push({ key: 'billing_unsettled_age', severity: 'warning', count: ageHours(m.billingUnsettledSec),
      message: `the oldest unsettled billing watermark is ${m.billingUnsettledSec}s old, past MAX_SAMPLE_SECS`
        + ` — one cycle can no longer settle it in full, so the backlog has started to compound rather than clear.` });
  // NOT a warning. Once the verdicts have expired the platform is not enforcing
  // spend limits at all, and the customers it is not enforcing them on are by
  // construction the ones spending the most. Nothing else here can see it: the
  // gate, its cache and its fail-open all live inside a process.
  if (m.spendGateStaleSec >= cfg.spendGateStaleSec)
    alerts.push({ key: 'spend_gate_stale', severity: 'critical', count: ageHours(m.spendGateStaleSec),
      message: `the spend-limit evaluator last completed a sweep ${m.spendGateStaleSec}s ago (limit ${cfg.spendGateStaleSec}s)`
        + ` — cached verdicts expire after 10 minutes and the gate then answers NOT-OVER-LIMIT for every org, so hard usage limits are no longer being enforced.`
        + ` The per-org month-to-date read grows with the period, so this is reached by ordinary growth late in the month.`
        + ` Check platinum_spend_gate_failopen_total on each control plane; billing.spend_limit_stale_policy=last_known keeps the last verdict instead of forgetting it.` });
  // Runners. Quiet wherever no runner rows exist.
  if (m.runnerQueueStuck > 0)
    alerts.push({ key: 'runner_queue_stuck', severity: 'critical', count: m.runnerQueueStuck,
      message: `${m.runnerQueueStuck} GitHub Actions job(s) queued over ${cfg.runnerQueueStuckMin}m on a runner label their org can run: `
        + `nothing is starting runners for them.${runnerQueueDetail ? ` ${runnerQueueDetail}.` : ''} The leader CP's '[runners]' lines say why `
        + `(controller not running, spawns failing). A wait that began while its org was at its runner cap counts only from when the cap ended: runner_org_at_cap reports the cap. SELECT org_id, repo, label, count(*), min(seen_at) FROM runner_jobs `
        + `WHERE status = 'queued' GROUP BY 1, 2, 3` });
  if (m.runnerSpawnFailed >= cfg.runnerSpawnFailCount)
    alerts.push({ key: 'runner_spawn_failed', severity: 'warning', count: m.runnerSpawnFailed,
      message: `${m.runnerSpawnFailed} runner spawn(s) failed in the last ${cfg.runnerSpawnWindowMin}m (label refusals not counted). `
        + `SELECT org_id, label, reason, count(*) FROM runner_spawn_failures WHERE job_id IS NULL `
        + `AND failed_at > now() - interval '${cfg.runnerSpawnWindowMin} minutes' GROUP BY 1, 2, 3 ORDER BY 4 DESC` });
  if (m.runnerVmsLeaked > 0)
    alerts.push({ key: 'runner_vm_leaked', severity: 'warning', count: m.runnerVmsLeaked,
      message: `${m.runnerVmsLeaked} runner VM(s) still live over ${cfg.runnerVmMaxHours}h after creation, or over ${cfg.runnerVmAfterJobMin}m `
        + `after their job completed: each holds a sandbox and a slot under its org's runner cap. SELECT sandbox_id, org_id, state, created_at, reason `
        + `FROM runner_vms WHERE state IN ('creating', 'booting', 'idle', 'busy', 'reaping') ORDER BY created_at` });
  if (cfg.runnerWebhookSilentCheckEnabled && m.runnerWebhookSilentSec >= cfg.runnerWebhookSilentMin * 60)
    alerts.push({ key: 'runner_webhooks_silent', severity: 'critical', count: ageHours(m.runnerWebhookSilentSec),
      message: `no runner webhook delivery for ${Math.floor(m.runnerWebhookSilentSec / 60)}m, longer than any gap in the last 14 days, `
        + `with repositories enabled: queued jobs are not reaching the controller, so runner_queue_stuck cannot see them. `
        + `Check the GitHub App's Recent Deliveries (a 401 is a webhook secret mismatch) and the CP's runner webhook logs` });
  // count is how many times over the threshold p90 has doubled (1 = up to 2x,
  // 2 = up to 4x, ...), not raw seconds: a p90 that wanders 449 -> 452 -> 461 s
  // while the backlog persists is the same incident, and raw seconds re-paged it
  // (and, with the seconds in the message, opened a new issue) on every 2-minute run.
  if (m.runnerQueueP90Sec > cfg.runnerQueueP90Sec)
    alerts.push({ key: 'runner_queue_p90', severity: 'warning', count: queueP90Doublings(m.runnerQueueP90Sec, cfg.runnerQueueP90Sec),
      message: `runner jobs wait ${m.runnerQueueP90Sec}s for a runner at p90 over the last ${cfg.runnerQueueP90WindowMin}m `
        + `(threshold ${cfg.runnerQueueP90Sec}s; a wait that began while its org was at its runner cap counts only from when the cap ended): runners start, but slowly. The leader CP's '[runners]' lines show spawn times; `
        + `SELECT label, count(*), percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM started_at - created_at)) FROM runner_jobs `
        + `WHERE started_at > now() - interval '${cfg.runnerQueueP90WindowMin} minutes' GROUP BY 1` });
  // An org at its own runner cap: its jobs start as its runners free up. Not a
  // slow start (runner_queue_p90 leaves out the waits that began at cap) and not broken; the
  // remedy is the org's maxRunners or its CI load. count = orgs at cap, so the
  // gate pages once per org that hits it, not on every tick of the backlog.
  if (m.runnerOrgsAtCap > 0)
    alerts.push({ key: 'runner_org_at_cap', severity: 'warning', count: m.runnerOrgsAtCap,
      message: `${m.runnerOrgsAtCap} org(s) at their runner cap: as many live runner VMs (creating, booting, idle, busy or reaping) as the cap allows, and jobs still waiting`
        + `${runnerCapDetail ? `: ${runnerCapDetail}` : ''}. Jobs start as runners free up. Raise the org's maxRunners `
        + `(limits.org_overrides[org].maxRunners) if the hosts have room, or cut its CI load. Waits that began at cap are left out of runner_queue_p90 and runner_queue_stuck` });
  if (m.userFacingDenials >= cfg.denialCountThreshold)
    alerts.push({ key: 'user_denied', severity: 'critical', count: m.userFacingDenials,
      message: `${m.userFacingDenials} user request(s) REFUSED in the last ${cfg.denialWindowMin}m (capacity / limits / denials) — customers are seeing failures; run: SELECT action, count(*) FROM audit_events WHERE status IN ('error','denied') AND created_at > now() - interval '${cfg.denialWindowMin} minutes' GROUP BY 1 ORDER BY 2 DESC` });
  return alerts;
}

/**
 * The region these alerts describe: the database this run read. Every region
 * runs its own alert-cron against its own database, and all of them page the
 * same channel, so an alert has to say which fleet it is about. PT_REGION comes
 * from node.env on a regional control plane (see platinum-alert-cron.service).
 * `home` is true for a single-region lane and for the home region.
 */
export function alertRegion(env: Record<string, string | undefined> = process.env): { region: string | null; home: boolean } {
  const region = env.PT_REGION?.trim() || null;
  const homeRegion = env.PT_HOME_REGION?.trim() || null;
  return { region, home: !region || !homeRegion || region === homeRegion };
}

export function formatPayload(alerts: Alert[], hostname: string, iso: string, region: string | null = null) {
  const worst: Severity = alerts.some(a => a.severity === 'critical') ? 'critical' : 'warning';
  return {
    text: `🚨 Platinum ${region ? `${region} ` : ''}${worst} alert (${alerts.length}): ` + alerts.map(a => a.message).join(' | '),
    severity: worst,
    host: hostname,
    ...(region ? { region } : {}),
    at: iso,
    alerts,
  };
}

/** The Better Stack message, which is also its grouping fingerprint. A
 *  non-home region gets its own fingerprint so a US alert never folds into the
 *  open EU issue with the same key; the home region keeps the historical
 *  fingerprint so its existing issues keep grouping. */
export function alertFingerprint(a: Alert, scope: { region: string | null; home: boolean }): string {
  const where = scope.region && !scope.home ? `@${scope.region}` : '';
  return `[alert:${a.key}${where}] ${a.message}`;
}

// One Better Stack event PER ALERT: the message is the fingerprint, so each
// alert key groups into its own issue instead of one churning blob.
export async function raiseAlerts(alerts: Alert[], scope = alertRegion()): Promise<boolean> {
  if (!observabilityEnabled()) return false;
  for (const a of alerts) {
    captureMessage(alertFingerprint(a, scope), a.severity === 'critical' ? 'error' : 'warning', {
      alertKey: a.key,
      count: a.count,
      severity: a.severity,
      source: 'alert-cron',
      ...(a.evidence ? { evidence: a.evidence } : {}),
      ...(a.denialEvidence ? { denialEvidence: a.denialEvidence } : {}),
      ...(scope.region ? { region: scope.region } : {}),
    });
  }
  await flushSentry(5000);
  return true;
}

async function postAlerts(url: string, payload: unknown): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`webhook POST ${res.status}`);
}

// ── This control-plane node's own root disk ──────────────────────────────────
// 2026-10-27: pt-cp's 17 GB root reached 98% (394 MB free) and nothing paged.
// The upload spool refuses below 1 GiB free (fileUploadSpool.ts), so every
// PUT /v1/sandboxes/:id/files answered 503 disk-short for every customer, and a
// deploy writing onto that disk could have taken the API down. Every check
// above reads the database; this one reads the node, so it is evaluated on
// every tick, including one where the database is unreachable.
const GiB = 1024 ** 3;
export const CP_DISK_WARN_FREE_PCT = 15;
export const CP_DISK_CRIT_FREE_PCT = 8;
/** Under this the upload spool (min free 1 GiB) is about to refuse uploads. */
export const CP_DISK_CRIT_FREE_BYTES = 1.5 * GiB;

export interface RootDisk { path: string; totalBytes: number; freeBytes: number }

export function readRootDisk(path = '/'): RootDisk | null {
  try {
    const s = statfsSync(path);
    return { path, totalBytes: Number(s.blocks) * Number(s.bsize), freeBytes: Number(s.bavail) * Number(s.bsize) };
  } catch (e) {
    console.error(`[alert-cron] statfs ${path} failed:`, (e as Error)?.message ?? e);
    return null;
  }
}

export function cpRootDiskAlerts(
  disk: RootDisk | null,
  host: string,
  env: Record<string, string | undefined> = process.env,
): Alert[] {
  if (!disk || !(disk.totalBytes > 0)) return [];
  const pct = (name: string, d: number) => {
    const v = Number(env[name]);
    return Number.isFinite(v) && v > 0 && v < 100 ? v : d;
  };
  const warnPct = pct('PT_ALERT_CP_DISK_WARN_FREE_PCT', CP_DISK_WARN_FREE_PCT);
  const critPct = Math.min(warnPct, pct('PT_ALERT_CP_DISK_CRIT_FREE_PCT', CP_DISK_CRIT_FREE_PCT));
  const freePct = (disk.freeBytes / disk.totalBytes) * 100;
  const critical = freePct < critPct || disk.freeBytes < CP_DISK_CRIT_FREE_BYTES;
  if (!critical && freePct >= warnPct) return [];
  const usedPct = Math.round(100 - freePct);
  const gb = (b: number) => (b / GiB).toFixed(1);
  return [{
    // Per node: two nodes of one region share the delivery state, and each
    // disk fills on its own.
    key: `cp_root_disk:${host}`,
    severity: critical ? 'critical' : 'warning',
    // Used %, so the re-notify gate re-pages when it gets worse.
    count: usedPct,
    message: `control-plane node ${host}: ${disk.path} is ${usedPct}% used (${gb(disk.freeBytes)} GiB free of ${gb(disk.totalBytes)} GiB). `
      + `File uploads refuse with 503 disk-short below 1 GiB free and a deploy needs room to write. `
      + `Run cp-maintenance.yml (report, then apply) for this environment; grow the volume if the report shows live data.`,
  }];
}

export interface RunDeps {
  post: (url: string, payload: unknown) => Promise<void>;
  // Raise into Better Stack. Returns false when error tracking isn't configured,
  // so the caller can say "journal-only" rather than pretending it delivered.
  raise?: (alerts: Alert[]) => Promise<boolean>;
  now?: () => Date;
  host?: () => string;
  /** Region label for the payload; defaults to alertRegion() of the process env. */
  region?: string | null;
  /** Whether this run reads the home region's database; defaults to alertRegion().home. */
  home?: boolean;
  // Injected only so the tests do not have to wait out the real retry backoff.
  sleep?: (ms: number) => Promise<void>;
  /** This node's root disk (main() passes statfs('/')); unset = not checked. */
  rootDisk?: () => RootDisk | null;
  /** The inference vendor checks (main() passes inferenceVendorCheck); unset = not checked. */
  inference?: (sql: postgres.Sql, cfg: { windowMin: number; unservedMin: number }) => Promise<Alert[]>;
  /** The shared-volume checks (main() passes sharedfsHealthCheck); unset = not checked. */
  sharedfs?: (sql: postgres.Sql) => Promise<Alert[]>;
  /** Global-table replication into this region (main() passes globalReplicationCheck); unset = not checked. */
  replication?: (sql: postgres.Sql) => Promise<Alert[]>;
  /** The volume S3 API / shared volume file API counters (main() passes volApiHealthCheck); unset = not checked. */
  volApi?: (sql: postgres.Sql, limits: VolApiLimits) => Promise<Alert[]>;
  /** This node's control plane's global-database breaker and the settlement/audit outboxes (main() passes globalDbCheck); unset = not checked. */
  globalDb?: (sql: postgres.Sql) => Promise<Alert[]>;
  /** The database's connection slots and CPU (main() passes dbCapacityCheck); unset = not checked. */
  dbCapacity?: (sql: postgres.Sql, cfg: Config) => Promise<Alert[]>;
}

/** Stamp cordonAlertedAt on every ready+cordoned host that has not been
 *  announced yet, so the cordon page fires ONCE per episode instead of every
 *  ~2 minutes until a person acts.
 *
 *  Called only AFTER delivery succeeds: if Better Stack or the webhook rejects
 *  the post, nothing is stamped and the next run tries again. Silence must
 *  never be bought by a failed delivery.
 *
 *  Never throws — a marker that fails to write costs a duplicate page, which is
 *  strictly better than an exception killing the run after the alert was sent.
 */
export async function markCordonsAnnounced(sql: postgres.Sql, at: Date): Promise<number> {
  try {
    const rows = await sql`
      UPDATE hosts
         SET metadata = COALESCE(metadata, '{}'::jsonb)
                        || jsonb_build_object('cordonAlertedAt', ${at.toISOString()}::text)
       WHERE state = 'ready'
         AND (metadata->>'cordoned') = 'true'
         AND (metadata->>'cordonAlertedAt') IS NULL
       RETURNING id`;
    return rows.length;
  } catch (e) {
    console.error('[alert-cron] could not stamp cordonAlertedAt (will re-page):', (e as Error)?.message ?? e);
    return 0;
  }
}

/** Stamp only when a cordon page actually went out. */
async function announceCordons(sql: postgres.Sql, alerts: Alert[], deps: RunDeps): Promise<void> {
  if (!alerts.some((a) => a.key === 'host_cordoned')) return;
  const at = (deps.now ?? (() => new Date()))();
  const n = await markCordonsAnnounced(sql, at);
  if (n > 0) console.log(`[alert-cron] cordon announced for ${n} host(s) — will not re-page until the cordon lifts`);
}

/** Same rule for build failures: announce the batch once, not every tick for
 *  the whole window. */
async function announceBuildFailures(sql: postgres.Sql, alerts: Alert[], cfg: Config): Promise<void> {
  if (!alerts.some((a) => a.key === 'build_failed')) return;
  if (await markBuildFailuresAnnounced(sql, cfg.buildWindowMin)) {
    console.log('[alert-cron] build failures announced — the same failures will not re-page');
  }
}

/** Advance the build-failure watermark to the newest failure inside the alert
 *  window, so the SAME failures are never paged twice.
 *
 *  Called only AFTER delivery succeeds. Deliberately set from the data
 *  (max(created_at) of failures in-window) rather than now(): a build that
 *  fails between the count and this update is still newer than the watermark
 *  and pages on the next tick, so nothing can slip through the gap.
 *
 *  Never throws — a watermark that fails to advance costs a duplicate page,
 *  which is strictly better than an exception after the alert was sent.
 */
export async function markBuildFailuresAnnounced(sql: postgres.Sql, windowMin: number): Promise<boolean> {
  try {
    const rows = await sql`
      INSERT INTO region_state (key, value, updated_by)
      SELECT 'alert.build_failed_watermark', jsonb_build_object('ts', max(created_at)), 'alert-cron'
        FROM templates
       WHERE state = 'failed'
         AND created_at > now() - (${windowMin}::int * interval '1 minute')
      HAVING max(created_at) IS NOT NULL
      ON CONFLICT (key) DO UPDATE
        SET value = EXCLUDED.value, updated_at = now(), updated_by = 'alert-cron'
      RETURNING 1 AS n`;
    return rows.length > 0;
  } catch (e) {
    console.error('[alert-cron] could not advance the build watermark (will re-page):', (e as Error)?.message ?? e);
    return false;
  }
}

/** Roll the disk anchor forward once it has been used for a rate.
 *
 *  The anchor is one fixed-size region_state row, not a samples table: a disk
 *  time series does not exist anywhere (host_events holds discrete events), and
 *  a growing samples table would become its own retention incident — which is
 *  exactly how billing_events reached 999 MB.
 *
 *  Written unconditionally when absent, and re-anchored only once it is older
 *  than DISK_ANCHOR_MIN_H, so the measured rate is always a 6h+ trailing
 *  average rather than one backup landing. Never throws: a stale anchor costs a
 *  slightly older slope, which is strictly better than an exception in the
 *  alerting path.
 */
export async function rollDiskAnchor(sql: postgres.Sql): Promise<boolean> {
  try {
    const rows = await sql`
      INSERT INTO region_state (key, value, updated_by)
      SELECT 'alert.disk_anchor',
             jsonb_build_object('ts', now(), 'used',
               SUM((metadata->'diskUsage'->>'fsTotalBytes')::numeric
                   - (metadata->'diskUsage'->>'fsAvailBytes')::numeric),
               'fleet', md5(string_agg(id || ':' || (metadata->'diskUsage'->>'fsTotalBytes')::numeric::text, ',' ORDER BY id))),
             'alert-cron'
        FROM hosts
       WHERE state = 'ready'
         AND metadata->'diskUsage'->>'fsTotalBytes' IS NOT NULL
         AND (metadata->'diskUsage'->>'fsTotalBytes')::numeric > 0
      HAVING SUM((metadata->'diskUsage'->>'fsTotalBytes')::numeric) > 0
      ON CONFLICT (key) DO UPDATE
        SET value = EXCLUDED.value, updated_at = now(), updated_by = 'alert-cron'
      WHERE (region_state.value->>'ts')::timestamptz
              < now() - (${DISK_ANCHOR_MIN_H}::int * interval '1 hour')
      RETURNING 1 AS n`;
    return rows.length > 0;
  } catch (e) {
    console.error('[alert-cron] could not roll the disk anchor (slope will use the older sample):',
      (e as Error)?.message ?? e);
    return false;
  }
}

/** The re-notify gate. EVERY alert passes through here before delivery.
 *
 *  The per-check watermarks (cordonAlertedAt, the build-failure watermark) stop
 *  a stale condition being COUNTED. This is the backstop that stops any alert —
 *  including checks added years from now, by someone who never read this file —
 *  from paging the same thing over and over. Two independent layers, because a
 *  new check will inevitably forget the first.
 *
 *  An alert is delivered when it is genuinely new information:
 *    - its key is not currently firing (first sighting of this episode), or
 *    - it got WORSE (count increased — 3 failed builds becoming 40 matters), or
 *    - REMIND_AFTER_MS has passed, so a problem nobody fixed still nags, at
 *      roughly hourly rather than every 2 minutes.
 *
 *  When a key stops firing its record is dropped, so the next occurrence pages
 *  immediately — a resolved-then-recurring problem is always news.
 *
 *  Fails OPEN: any error here delivers everything. Alerting must never go quiet
 *  because its own bookkeeping broke.
 */
const REMIND_AFTER_MS = 60 * 60_000;

const SEVERITY_RANK: Record<string, number> = { warning: 1, critical: 2 };

export function decideDeliveries(
  alerts: Alert[],
  prev: Record<string, { at: number; count: number; severity?: string }>,
  nowMs: number,
): { send: Alert[]; next: Record<string, { at: number; count: number; severity?: string }> } {
  const send: Alert[] = [];
  const next: Record<string, { at: number; count: number; severity?: string }> = {};
  for (const a of alerts) {
    const p = prev[a.key];
    const worse = p !== undefined && a.count > p.count;
    // ESCALATION, independent of count. Without this the gate silences the one
    // moment that matters most, because a key can get WORSE while its count
    // goes DOWN. fleet_capacity_low is exactly that: the metric is inverted and
    // fleetSlotsCrit(4) < fleetSlotsWarn(12), so EVERY warning→critical
    // transition carries a strictly lower count. Traced through the real
    // evaluate(): 11,10,9,8,6,3,2 slots delivered ONE warning at 9 — then 3, 1
    // and 0 slots were all held for the full hour. The check exists to warn
    // BEFORE customers are refused; holding the critical hands that job to
    // user_denied, which only fires after they already have been.
    //
    // Counts are normalised below so "worse" means worse, but this stays as the
    // backstop: any future inverted or non-monotonic metric is covered without
    // its author having to know this rule exists.
    const escalated = p !== undefined
      && (SEVERITY_RANK[a.severity] ?? 0) > (SEVERITY_RANK[p.severity ?? ''] ?? 0);
    const stale = p !== undefined && nowMs - p.at >= REMIND_AFTER_MS;
    if (p === undefined || worse || escalated || stale) {
      send.push(a);
      next[a.key] = { at: nowMs, count: a.count, severity: a.severity };
    } else {
      // Still true, still known. Keep the ORIGINAL announcement time so the
      // hourly reminder is measured from when we first said it, not from the
      // last tick — otherwise the reminder never arrives. Carry the severity
      // forward too, so a de-escalation cannot be replayed as an escalation.
      next[a.key] = { ...p, severity: p.severity ?? a.severity };
    }
  }
  return { send, next };
}

export async function loadDeliveryState(sql: postgres.Sql): Promise<Record<string, { at: number; count: number }>> {
  try {
    const rows = await sql`SELECT value FROM region_state WHERE key = 'alert.last_delivered'`;
    const v = (rows as any)?.[0]?.value;
    return v && typeof v === 'object' ? v : {};
  } catch (e) {
    console.error('[alert-cron] delivery state unreadable — delivering everything:', (e as Error)?.message ?? e);
    return {};
  }
}

export async function saveDeliveryState(sql: postgres.Sql, state: Record<string, { at: number; count: number }>): Promise<void> {
  try {
    await sql`INSERT INTO region_state (key, value, updated_by)
      VALUES ('alert.last_delivered', ${sql.json(state as any)}, 'alert-cron')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = 'alert-cron'`;
  } catch (e) {
    console.error('[alert-cron] could not persist delivery state (may re-page):', (e as Error)?.message ?? e);
  }
}

/** The phase the run is in, with each phase's duration so far. The fatal handler and
 *  the deadline name it, so a failed run says where it died. Prod us-east
 *  2026-11-23: platinum-alert-cron "entered failed state" on boring-tesla 2,000
 *  times in Better Stack, and the only record of why was the CP's own journal. */
export const runPhase: { name: string; startedAt: number; ms: Record<string, number> } =
  { name: 'start', startedAt: Date.now(), ms: {} };
/** Back to 'start' with no time recorded: once per process (main), and in tests. */
export function resetPhases(now: number = Date.now()): void {
  runPhase.name = 'start'; runPhase.startedAt = now; runPhase.ms = {};
}
export function enterPhase(name: string, now: number = Date.now()): void {
  runPhase.ms[runPhase.name] = (runPhase.ms[runPhase.name] ?? 0) + (now - runPhase.startedAt);
  runPhase.name = name;
  runPhase.startedAt = now;
}
/** One line for the journal: total and per-phase seconds, slowest first. */
export function phaseSummary(now: number = Date.now()): string {
  const ms: Record<string, number> = { ...runPhase.ms };
  ms[runPhase.name] = (ms[runPhase.name] ?? 0) + (now - runPhase.startedAt);
  const total = Object.values(ms).reduce((a, b) => a + b, 0);
  const parts = Object.entries(ms).filter(([, v]) => v >= 50).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${(v / 1000).toFixed(1)}s`);
  return `${(total / 1000).toFixed(1)} s (${parts.join(' ') || 'all phases < 0.05 s'})`;
}

/** The unit's TimeoutStartSec is 110 s. Past this the run reports where it is and exits
 *  itself, so a hang becomes a named event instead of a bare systemd 'timeout'. */
export const RUN_DEADLINE_MS = Number(process.env.PT_ALERT_RUN_DEADLINE_MS ?? 100_000);

export interface FatalDeps {
  enabled: () => boolean;
  capture: (message: string, level: 'error' | 'warning', context?: Record<string, unknown>) => void;
  flush: (timeoutMs: number) => Promise<void>;
  host: () => string;
}
const fatalDeps: FatalDeps = { enabled: () => observabilityEnabled(), capture: captureMessage as FatalDeps['capture'],
  flush: (ms) => flushSentry(ms), host: () => os.hostname() };

/** Report a run that cannot finish: to the journal always, and to Better Stack (the same
 *  DSN as every other Platinum error) with the cause in the message. Before this the
 *  only signal was onfailure-alert.sh's "entered failed state", which carries no cause.
 *  Never throws. */
export async function reportFatal(what: string, err: unknown, deps: FatalDeps = fatalDeps): Promise<string> {
  const e = err as { message?: unknown; stack?: unknown } | undefined;
  const raw = err === undefined ? '' : String(e?.message ?? err);
  // unfiltered(): Sentry drops a message containing ECONNREFUSED, ETIMEDOUT and the like,
  // and a crash on a DB connection is exactly the one that must arrive.
  const first = unfiltered(raw.split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 160));
  const message = `platinum-alert-cron ${what} in phase ${runPhase.name}${first ? `: ${first}` : ''}`;
  console.error(`[alert-cron] FATAL ${message} (${phaseSummary()})`);
  try {
    if (deps.enabled()) {
      deps.capture(message, 'error', { host: deps.host(), phase: runPhase.name, phases: phaseSummary(),
        error: raw.slice(0, 2000), stack: typeof e?.stack === 'string' ? e.stack.slice(0, 4000) : undefined });
      await deps.flush(3000);
    }
  } catch { /* the report must never be the thing that fails */ }
  return message;
}

export async function run(sql: postgres.Sql, cfg: Config, deps: RunDeps): Promise<Alert[]> {
  let alerts: Alert[];
  const probe = () => (deps.sleep ? probeDbWithRetry(sql, 3, 2000, deps.sleep) : probeDbWithRetry(sql));
  // Probe FIRST, strictly BEFORE the checks array is built. The ordering is
  // load-bearing: checks[] holds live `sql` tagged templates, and they are
  // constructed and handed to settleChecks in the SAME tick. If an await (the
  // probe or a retry sleep) were ever inserted between construction and
  // settleChecks, a rejection could be unhandled for a tick, Bun would treat
  // that as fatal, and the run would die with exit 1 and zero alerts: strictly
  // worse than the bug being fixed. Never reorder these. (settleChecks marks
  // every plain promise handled in that tick and sends a postgres.js query only
  // when a slot frees, so a waiting query cannot reject at all.)
  enterPhase('probe');
  if (!(await probe())) {
    alerts = [dbUnreachableAlert('select 1 failed on 3 attempts over ~4s')];
  } else {
    const adopted = await adoptLegacyAlertState(sql, deps.home ?? alertRegion().home);
    if (adopted.length) console.log(`[alert-cron] adopted legacy alert state from app_config: ${adopted.join(', ')}`);
    // Read before gather(): it decides which SLOW_CHECKS this run reuses (#3290).
    // gather() builds and settles its checks in its own tick, so this await sits
    // outside the ordering constraint above. Unreadable state reuses nothing.
    enterPhase('state-read');
    const lastGood = await loadLastGood(sql);
    const reuse = slowChecksToReuse(lastGood, (deps.now ?? (() => new Date()))().getTime());
    enterPhase('checks');
    const { metrics, failed, total, skipped, cordonedDetail, destroyedDetail, staleBackupDetail, diskTrendDetail, volSweepPausedDetail, volSweepAbortedDetail, capacityDetail, runnerQueueDetail, runnerCapDetail, guestEvidence, denialEvidence, checkMs, elapsedMs } = await gather(sql, cfg, CHECK_BUDGET_MS, new Set(reuse));
    const slowest = slowestChecks(checkMs);
    // Unconditional, and BEFORE any early return: the anchor has to be written
    // on the very first tick or no slope is ever computable, and it must keep
    // rolling on ticks that raise nothing — which is most of them. Placing it
    // behind an alert (the way the cordon/build watermarks sit) would mean the
    // disk trend is only measurable once it is already firing.
    enterPhase('state-write');
    if (await rollDiskAnchor(sql)) {
      console.log(`[alert-cron] disk anchor re-based (slope is measured over >=${DISK_ANCHOR_MIN_H}h)`);
    }
    console.log(`[alert-cron] metrics=${JSON.stringify(metrics)} failed=${failed.length}/${total}`);
    // Every run, so the next slow query has a name before it blinds anything (#3290).
    console.log(`[alert-cron] checks took ${(elapsedMs / 1000).toFixed(1)} s of ${(CHECK_BUDGET_MS / 1000).toFixed(0)} s, `
      + `${CHECK_CONCURRENCY} at a time, ${skipped.length} slow check(s) reused; slowest: ${slowest || 'none'}`);
    if (failed.length > 0 && !(await probe())) {
      // The DB died / failed over MID-RUN: the checks in flight reject and the
      // ones still waiting are never sent. A count-based "all failed" test would
      // misclassify this as a partial degrade.
      alerts = [dbUnreachableAlert(`${failed.length}/${total} checks rejected and the DB is no longer answering`)];
    } else {
      const nowMs = (deps.now ?? (() => new Date()))().getTime();
      // A check that did not answer keeps its last good value (bounded), so its
      // alert neither vanishes nor pages again on the next run. See fillFromLastGood.
      const reused = fillFromLastGood(metrics, skipped, lastGood, nowMs);
      if (reused.length) console.log(`[alert-cron] slow checks not sent, measured every ${SLOW_CHECK_EVERY_MS / 1000} s: `
        + reused.map((k) => `${k}=${metrics[k as keyof Metrics]} (${Math.round((nowMs - (lastGood[k as keyof Metrics]?.at ?? nowMs)) / 1000)} s old)`).join(', '));
      const filled = fillFromLastGood(metrics, failed, lastGood, nowMs);
      if (filled.length) console.log(`[alert-cron] ${filled.length} check(s) did not answer; their last good value stands in: ${filled.join(', ')}`);
      foldDerived(metrics);
      // A reused value keeps the time it was measured, or it would never be sent again.
      await saveLastGood(sql, nextLastGood(metrics, [...failed, ...skipped], lastGood, nowMs));
      const blindStreak = await bumpBlindStreak(sql, failed.length > 0);
      const streak = await bumpFleetStreak(sql, metrics.fleetSlots < cfg.fleetSlotsWarn, cfg);
      const guestDisk = await trackGuestDiskFull(sql, cfg, nowMs);
      metrics.guestDiskFull = guestDisk.count;
      alerts = evaluate(metrics, cfg, streak, cordonedDetail, destroyedDetail, staleBackupDetail, diskTrendDetail, guestDisk.detail, volSweepPausedDetail, volSweepAbortedDetail, capacityDetail, runnerQueueDetail, runnerCapDetail);
      const guestAlert = alerts.find((a) => a.key === 'guest_unreachable');
      if (guestAlert && guestEvidence?.length) guestAlert.evidence = guestEvidence;
      const deniedAlert = alerts.find((a) => a.key === 'user_denied');
      if (deniedAlert && denialEvidence?.length) deniedAlert.denialEvidence = denialEvidence;
      alerts.push(...checksBlindAlert(failed, total, blindStreak, slowest, filled));
    }
  }
  enterPhase('node-checks');
  // The node's own disk, whatever the database said.
  alerts.push(...cpRootDiskAlerts(deps.rootDisk?.() ?? null, (deps.host ?? (() => os.hostname()))()));
  // Inference vendors (2026-11-11: four vendors failed in two weeks and none
  // paged). Needs the database for the traffic checks, so only on a tick where
  // it answered. Never throws: each part degrades on its own.
  if (deps.inference && cfg.inferenceCheckEnabled && !alerts.some((a) => a.key === 'db_unreachable')) {
    try {
      alerts.push(...await deps.inference(sql, { windowMin: cfg.inferenceWindowMin, unservedMin: cfg.inferenceUnservedMin }));
    } catch (e) {
      console.error('[alert-cron] inference vendor check failed:', (e as Error)?.message ?? e);
    }
  }
  // Shared volumes (src/sharedfsHealth.ts): the hosts' heartbeats and, where
  // PT_ALERT_SHAREDFS_METAD_STATS names them, each metad's /stats. Its baseline
  // lives in region_state, so only on a tick where the database answered.
  if (deps.sharedfs && !alerts.some((a) => a.key === 'db_unreachable')) {
    try {
      alerts.push(...await deps.sharedfs(sql));
    } catch (e) {
      console.error('[alert-cron] sharedfs check failed:', (e as Error)?.message ?? e);
    }
  }
  // Global-table replication into a regional database (src/replicationAlert.ts):
  // 2026-12-10 the home database lost us-east's slot and nothing paged for 12 h.
  // Its streak lives in region_state, so only on a tick where the database answered.
  if (deps.replication && !alerts.some((a) => a.key === 'db_unreachable')) {
    try {
      alerts.push(...await deps.replication(sql));
    } catch (e) {
      console.error('[alert-cron] replication check failed:', (e as Error)?.message ?? e);
    }
  }
  // The volume S3 API and the shared volume file API, as the control planes
  // count them (src/vol/volApiStats.ts): 5xx share, small-object p95, failed
  // and busy file API calls. The counters live in region_state.
  if (deps.volApi && !alerts.some((a) => a.key === 'db_unreachable')) {
    try {
      alerts.push(...await deps.volApi(sql, cfg.volApi));
    } catch (e) {
      console.error('[alert-cron] volume API check failed:', (e as Error)?.message ?? e);
    }
  }
  // The global database as this node's control plane sees it, and the outboxes that
  // carry this region's money and audit rows to it (src/globalDbAlert.ts). Prod us-east
  // 2026-12-29: 2 h 46 min of refused global calls and a 3.2 h settlement backlog paged
  // nobody. Only on a tick where this region's database answered.
  if (deps.globalDb && !alerts.some((a) => a.key === 'db_unreachable')) {
    enterPhase('global-db');
    try {
      alerts.push(...await deps.globalDb(sql));
    } catch (e) {
      console.error('[alert-cron] global database check failed:', (e as Error)?.message ?? e);
    }
  }
  // The database's own capacity (src/dbCapacityAlert.ts): connection slots in use, and
  // backends on CPU against its vCPUs. Prod 2026-12-29: us-east's database refused a
  // connection for want of slots, and the global one had sat at 97% CPU for 72 h; neither
  // was measured. Its windows live in region_state, so only on a tick where it answered.
  if (deps.dbCapacity && !alerts.some((a) => a.key === 'db_unreachable')) {
    enterPhase('db-capacity');
    try {
      alerts.push(...await deps.dbCapacity(sql, cfg));
    } catch (e) {
      console.error('[alert-cron] database capacity check failed:', (e as Error)?.message ?? e);
    }
  }
  if (alerts.length === 0) return alerts;

  enterPhase('deliver');
  // The re-notify gate. db_unreachable bypasses it deliberately: if the DB is
  // unreachable the state cannot be read or written anyway, and that alert must
  // never be suppressed by bookkeeping that depends on the thing that is down.
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const bypass = alerts.filter((a) => a.key === 'db_unreachable');
  if (bypass.length === 0) {
    const prev = await loadDeliveryState(sql);
    const { send, next } = decideDeliveries(alerts, prev, nowMs);
    await saveDeliveryState(sql, next);
    const held = alerts.length - send.length;
    if (held > 0) {
      console.log(`[alert-cron] ${held} alert(s) already announced and unchanged — not re-paging `
        + `(${alerts.filter((a) => !send.includes(a)).map((a) => a.key).join(', ')})`);
    }
    if (send.length === 0) return [];
    alerts = send;
  }

  const payload = formatPayload(
    alerts,
    (deps.host ?? (() => os.hostname()))(),
    (deps.now ?? (() => new Date()))().toISOString(),
    deps.region !== undefined ? deps.region : alertRegion().region,
  );
  if (!cfg.webhookUrl) {
    console.log(`[alert-cron] ${alerts.length} alert(s) (${payload.severity}):`);
    console.log(`[alert-cron] payload ${JSON.stringify(payload)}`); // one line: indented JSON was one log event per line
    // Platinum runs Better Stack, not a Slack webhook. With no webhook set, the
    // alerts go where every other Platinum error already goes — same DSN, same
    // dashboard — instead of requiring a second integration nobody maintains.
    // (The prod CP had a REVOKED Slack hook here for who knows how long; every
    // alert 404'd and, before #254, was destroyed by the throw.)
    if (deps.raise && await deps.raise(alerts)) {
      console.log(`[alert-cron] raised ${alerts.length} alert(s) in Better Stack`);
      await announceCordons(sql, alerts, deps);
      await announceBuildFailures(sql, alerts, cfg);
    } else {
      console.warn('[alert-cron] no webhook AND no PT_SENTRY_DSN — alerts are journal-only');
    }
    return alerts;
  }
  // ALWAYS print the findings BEFORE attempting delivery. Found on prod
  // 2026-07-25: PT_ALERT_WEBHOOK_URL pointed at a revoked Slack hook returning
  // 404, postAlerts threw, main() exited 1 — and the alert content was never
  // written anywhere. Every alert this cron raised was destroyed by its own
  // delivery failure, which is precisely why the 2026-07-21 storm and the
  // multi-day transfer/S3 bleeds paged nobody. The journal is the floor: a
  // dead webhook must degrade alerting to "logged", never to "lost".
  console.log(`[alert-cron] ${alerts.length} alert(s) (${payload.severity}):`);
  console.log(`[alert-cron] payload ${JSON.stringify(payload)}`); // one line: indented JSON was one log event per line
  try {
    await deps.post(cfg.webhookUrl, payload);
    console.log(`[alert-cron] delivered ${alerts.length} alert(s) (${payload.severity})`);
    await announceCordons(sql, alerts, deps);
    await announceBuildFailures(sql, alerts, cfg);
  } catch (e) {
    // Loud, and distinguishable from "no alerts": an operator grepping for
    // UNDELIVERED sees both the failure and the payload above it. Rethrow so
    // systemd marks the unit failed and OnFailure= still fires — but only
    // AFTER the findings are safely in the journal.
    console.error(`[alert-cron] UNDELIVERED — webhook rejected the post: ${(e as Error)?.message ?? e}. `
      + 'The alerts above were NOT delivered; check PT_ALERT_WEBHOOK_URL is still valid.');
    throw e;
  }
  return alerts;
}

// PT_SOURCE_VERSION reaches this unit through /etc/platinum.env, which the
// deploy stamps on every roll. A CP the deploy has never touched has no stamp,
// and "unstamped" in the release is exactly the signal an operator needs then.
export function alertCronRelease(sourceVersion: string | undefined): string {
  const v = sourceVersion?.trim();
  return `alert-cron+${v || 'unstamped'}`;
}

// The alerting cannot see the DB for a config reason. Same failure class as the
// DB being down, so it gets the same alert, and it must never be masked by a
// webhook error.
async function emitConfigFailure(cfg: Config, detail: string): Promise<void> {
  await reportFatal('cannot start (config)', new Error(detail));
  const payload = formatPayload([dbUnreachableAlert(detail)], os.hostname(), new Date().toISOString(), alertRegion().region);
  if (!cfg.webhookUrl) {
    console.error('[alert-cron] PT_ALERT_WEBHOOK_URL unset — findings (dry-run):');
    console.error(`[alert-cron] payload ${JSON.stringify(payload)}`);
    return;
  }
  try { await postAlerts(cfg.webhookUrl, payload); }
  catch (e: any) { console.error('[alert-cron] failed to post config failure:', e?.message ?? e); }
}

async function main() {
  // FIRST, so even a config failure (exit 2) reaches Better Stack with its cause. In
  // main(), not at import, so the DSN is read after the env files are loaded.
  // The release carries the deployed build. It used to be the bare constant
  // 'alert-cron', so an alert could not say which code raised it. PROD
  // 2026-09-27: us-cp was not yet in CP_HOSTS, so it was still running a
  // pre-#1256 checkout, and it paged queue_backlog on an archive throttle that
  // main already ignores. The event looked like a live queue fault, and nothing
  // in it pointed at the stale box.
  initObservability({ release: alertCronRelease(process.env.PT_SOURCE_VERSION) });
  resetPhases();
  const startedAt = Date.now();
  // A run must end before systemd's TimeoutStartSec (110 s) kills it with nothing said.
  const deadline = setTimeout(() => {
    void reportFatal(`overran its ${Math.round(RUN_DEADLINE_MS / 1000)} s deadline`, undefined)
      .finally(() => process.exit(1));
  }, RUN_DEADLINE_MS);
  (deadline as any).unref?.();
  const cfg = readConfig();
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    // platinum-alert-cron.service loads DATABASE_URL with EnvironmentFile=-, so
    // a renamed/lost /etc/platinum.env made alerting exit 2 forever, silently.
    // The webhook URL comes from the OTHER env file, so it is still usable here.
    await emitConfigFailure(cfg, 'DATABASE_URL is not set');
    process.exit(2);
  }
  let sql: postgres.Sql;
  try {
    // statement_timeout makes a pathologically slow (but reachable) DB degrade
    // deterministically into the failed[] path instead of hanging past the next
    // timer tick.
    // statement_timeout is NOT a PgBouncer-tracked startup parameter, so passing
    // it under connection{} makes prod's transaction pooler reject the handshake
    // ("unsupported startup parameter"). Every probe would then fail and this
    // cron would page a false db_unreachable CRITICAL every tick while the seven
    // real checks stayed blind. Invisible on dev/CI, which talk to Postgres
    // directly. It goes through `options` instead, which IS tracked.
    // NO statement_timeout in the startup packet. The prod DB sits behind a
    // PgBouncer TRANSACTION pooler which rejects it — verified live on prod
    // 2026-07-25: `unsupported startup parameter in options: statement_timeout`
    // on every connection, while the same URL connects fine without it. So this
    // cron could NEVER query prod: every run alerted db_unreachable, and the
    // dead webhook then destroyed even that. It is the same failure the CP's own
    // db/client.ts documents from the 2026-06-18 bring-up incident, repeated
    // here because the CI guard only scanned db/client.ts + db/migrate.ts.
    // Per-query caps belong server-side (`ALTER ROLE … SET statement_timeout`);
    // this script is read-only counting queries with a connect timeout anyway.
    // max = CHECK_CONCURRENCY: one connection per check slot (#3290).
    sql = postgres(dbUrl, { max: CHECK_CONCURRENCY, prepare: false, connect_timeout: 5, idle_timeout: 5,
                            connection: { application_name: 'platinum-alert-cron' } as any });
  } catch (e: any) {
    // postgres() was OUTSIDE the try before: a malformed DATABASE_URL threw
    // straight past every alerting path to the fatal handler below.
    await emitConfigFailure(cfg, `DATABASE_URL is malformed: ${e?.message ?? e}`);
    process.exit(2);
  }
  try {
    const raised = await run(sql, cfg, { post: postAlerts, raise: raiseAlerts, rootDisk: () => readRootDisk('/'), inference: inferenceVendorCheck, sharedfs: (s) => sharedfsHealthCheck(s, { kv: { commitMs: cfg.sharedfsKvCommitMs, grvMs: cfg.sharedfsKvGrvMs } }), replication: (s) => globalReplicationCheck(s), volApi: (s, l) => volApiHealthCheck(s, l), globalDb: (s) => globalDbCheck(s), dbCapacity: (s, c) => dbCapacityCheck(s, { vcpus: c.dbVcpus }) });
    enterPhase('heartbeat');
    await recordRunHeartbeat(sql, { ms: Date.now() - startedAt, alerts: raised.length,
      release: alertCronRelease(process.env.PT_SOURCE_VERSION), host: os.hostname() });
  }
  // A throw from sql.end() must not discard a successful run's result.
  finally {
    enterPhase('disconnect');
    try { await sql.end({ timeout: 5 }); } catch {}
    clearTimeout(deadline);
  }
  // Every run: how long it took and where, so the next creep toward the limit is visible.
  console.log(`[alert-cron] run took ${phaseSummary()}`);
}

// Only run when executed directly (not when imported by the test).
//
// Exit explicitly once the run is done. A returned main() is not the end of the
// process: anything an import leaves on the event loop keeps it alive until systemd's
// TimeoutStartSec kills it and marks the run failed. Prod us-east from 2026-11-28:
// inferenceVendorCheck imports src/config, which imports db/client, and with
// PT_DB_POOL_MIN set (us-east's node.env) the pool floor pings its connections every
// 15 s, so they never go idle and never close. Every run finished its work in about
// 3 s, then sat until the 110 s timeout and ended in 'timeout': about 26 failed runs
// an hour, each one an "entered failed state" page. vol-sweep.ts exits the same way.
// (The floor is the API server's only since 2026-12-30, db/client.ts startPoolFloor;
// the explicit exit stays, since any other handle an import leaves open would do the same.)
if (import.meta.main) {
  main().then(async () => {
    // Events captured outside raiseAlerts (which flushes its own) must not be lost to the exit.
    try { await flushSentry(3000); } catch {}
    process.exit(0);
  }, async (e) => {
    console.error('[alert-cron] fatal:', e);
    await reportFatal('crashed', e);
    process.exit(1);
  });
}
