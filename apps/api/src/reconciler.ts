import { juicefsNamespace } from './juicefsEnvironment';
// Reconciliation worker — runs in the control plane every 10s.
//
// Reconciles drift between DB state and the world. The model is causal,
// not time-based: sandbox state follows the terminal status of its driving
// host_command. If the host-agent's completion stateUpdate is lost (CP
// restart race, network blip), the next reconcile cycle reads the cmd's
// terminal status and propagates it to the sandbox row.
//
// Concrete checks:
//
//   1) Causal state propagation: if a 'provisioning' sandbox's latest
//      creating cmd is terminal (done/failed/timeout/cancelled) → mark
//      failed-start. If a 'snapshotBuilder' sandbox's latest snapshot
//      cmd is terminal → mark deleted. Either case releases capacity
//      and enqueues a sandbox.delete to reap any stray CH on the host.
//
//   2) Phantom running: state='running' but invm-agent doesn't answer
//      ping on the recorded internal_ip for >2 consecutive probes. Mark
//      failed-start and release capacity.
//
//   3) Host-loss auto-failover: if a host has been state='lost' for
//      >grace-period AND a sandbox on it has backup_s3_key set, schedule
//      onto a fresh host + queue sandbox.restore_from_backup. Else mark
//      failed-start. Heartbeat-period based by definition.
//
//   4) Lifecycle: auto-stop, auto-archive, auto-delete per row's policy.
//
// Each pass is idempotent and logs what it changed.

// Reserved control-loop pool: the reconciler is the loop whose delay turns a
// request flood into 'hosts lost'. It must never queue behind request traffic.
import { dbControl as db } from './db/client';
import { dbGlobal } from './db/global';
import { isHomeRegion } from './cpRegion';
import { s3Cfg, peerS3Cfg, makeClient } from './s3';
import { reapExpiredHostCommands } from './hostCommandReaper';
import { dispatchDeletedSandboxJuicefsDetaches, JuicefsOperationRecoveryError, resumeJuicefsHostJoin } from './juicefsOperationRecovery';
import { hasUnmaterializedCreateDependencies, safeUnmaterializedCreateResult } from './juicefsUnmaterializedCreate';
import { sandboxes, hostCommands, volumes, volumeAttachments, volumeSnapshots, sharedVolumeUsageReconciliation, hosts, auditEvents, sandboxReplicas, juicefsVolumeOperations, juicefsFilesystemBootstraps, juicefsFilesystemRecoveryEpochs, juicefsHostEnrollments, juicefsGitProjects, juicefsGitWorkspaces, juicefsGitCheckpoints, juicefsGitMerges } from './db/schema';
import { sql, eq, and, or, inArray, isNull, lt, ne, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { regionScope } from './regionSql';
import { myDatacenters, normalizeToPublicRegion } from './regions';
import { pingInvm, hasInFlightExec, type PingResult } from './invmAgent';
import { BACKUP_ELIGIBLE_RUNTIMES } from './runtimes';
import { TEMPLATE_RECOVERABLE_RUNTIMES } from './cellStorage';
import { BUILDER_ORG_ID, inflightBuilders } from './seedBaker';
import { releaseCapacity, requiredSecretPolicyVForSandbox } from './scheduler';
import { configuredSharedVolumeFingerprint } from './sharedVolumeHostCapability';
import { findVolumeMountPathCollision } from './volumeMountPaths';
import { reconcileVolumeBarriers } from './volumeDurability';
import { enqueueHostCommand, LIVE_BACKUP_CMDS } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { claimAndEnqueueSandboxStop } from './sandboxStopAdmission';
import {
  BUILD_PRODUCING_OPS_SQL,
  BUILD_SECRET_PAYLOAD_FIELDS,
  safeIntEnv,
  safeBoolEnv,
} from './buildOps';
import { cfgBool, cfgNumber, cfgJson, orgLimits, setConfig, K, sharedVolumeLimits, juicefsBillingEvidenceEnabled, juicefsVolumeGrantsActive, billingSinks } from './config';
import { SANDBOX_PINS_TEMPLATE } from './templatePins';
import { auditRaw } from './audit';
import { finalizeInterval, isComputeState, noteDeferredSettlement, noteFailedSettlement } from './billingFinalize';
// Re-exported, not redefined: the counters moved to billingFinalize.ts so every
// call site of the flush can reach them (see the comment there), and server.ts's
// /metrics keeps importing the same name from the same module it always has.
export { transitionSettlementLosses } from './billingFinalize';
import { closeOpenSegments } from './billingSegmentWriter';
import { lit } from './billingAccumulator';
import type { GateFlags } from './billingGate';
import { sweepTierUpgrades } from './tierUpgrade';
import { RESTORABLE } from './destruction';
import { openSharedVolumeStorage } from './sharedVolumeStorage';
import {
  dispatchPendingSharedVolumeAttachments,
  moveSharedVolumeAttachmentsToHost,
  repairLegacySharedVolumeReplayAttachments,
  sharedVolumeAttachmentManifest,
} from './sharedVolumeAttachmentDispatch';
import { revokeOrphanedOpeningSharedVolumeGateways } from './sharedVolumeWriteGateway';
import { dispatchPendingJuicefsAttachments, reconcileJuicefsEmergencyWriteLock, reconcileJuicefsManualAttachTransportFences, MANUAL_ATTACH_TRANSPORT_FENCE_ERROR, lockJuicefsAttachmentOrgsForSandbox, moveJuicefsVolumeAttachmentsToHost } from './juicefsAttachmentDispatch';
import { dispatchPendingJuicefsCheckpoints } from './juicefsCheckpointDispatch';
import { validJuicefsCheckpointDrain } from './juicefsCheckpointProtocol';
import { dispatchPendingJuicefsGitWorkspaceCreates, dispatchPendingJuicefsGitWorkspaceDeletes, reconcileJuicefsGitProjectUsage, reconcileJuicefsGitWorkspaceRetention } from './api/juicefsGitWorkspaces';
import { readyJuicefsConfigFingerprint, hostSupportsJuicefs, hostSupportsJuicefsBootstrap, hostSupportsJuicefsSnapshots, hostSupportsJuicefsUsageBatch, juicefsBootstrapHostSqlGate, juicefsHostSqlGate, juicefsSnapshotHostSqlGate, juicefsUsageBatchHostSqlGate, JUICEFS_USAGE_BATCH_WIRE_VERSION } from './juicefsHostCapability';
import { getOrCreateJuicefsOperation, JuicefsFilesystemRecoveryFenceError, juicefsHostStageOperationId } from './juicefsVolumeOperations';
import {
  JUICEFS_OPERATION_MAX_ATTEMPTS, JUICEFS_RETRY_BASE_SECONDS, JUICEFS_RETRY_MAX_SECONDS,
  JUICEFS_RETRY_JITTER_SECONDS, JUICEFS_UNCERTAIN_STUCK_AFTER_MS, JUICEFS_RETRY_PENDING_ERROR, JUICEFS_PRECONDITION_RETRY_PENDING_ERROR,
  JUICEFS_RETRY_EXHAUSTED_ALERT_KEY, JUICEFS_RETRY_STUCK_ALERT_KEY, JUICEFS_RETRY_EXHAUSTED_ERROR,
  JUICEFS_RETRY_EXHAUSTED_RESOLUTION, juicefsFailureRetryDecision,
} from './juicefsOperationRetry';
import { captureMessage } from './observability';
import { markJuicefsEvidenceCleanupConfirmed, reconcileJuicefsUsageEvidenceOutbox, recordVerifiedJuicefsUsageEvidence } from './juicefsUsageEvidence';
import { markJuicefsGitEvidenceCleanupConfirmed, reconcileJuicefsGitUsageEvidenceOutbox, recordVerifiedJuicefsGitUsageEvidence } from './juicefsGitUsageEvidence';
import { lockJuicefsVolumeOrgInTransaction } from './juicefsVolumeQuota';
import { advanceJuicefsFilesystemRecoveryReattach, advanceJuicefsFilesystemRecoveryRootFencing, dispatchPendingJuicefsFilesystemRecoveryIncidentAcks, dispatchPendingJuicefsGitProjectQuotaRecovery, dispatchPendingJuicefsQuotaRecovery, dispatchPendingJuicefsRootRecoveryAcks, finalizeJuicefsFilesystemRecoveryEpoch, releaseQuotaRecoveryAttachmentLeases } from './juicefsQuotaRecovery';
import { advanceJuicefsQuotaRecoveryHandoffs } from './juicefsQuotaRecoveryHandoff';
import { dispatchJuicefsTransportClosure, reconcileJuicefsTransportClosure } from './juicefsTransportClosure';
import { purgeCasTierStats } from './hostCasTierStats';

/**
 * Settle the interval a reconciler transition just ended.
 *
 * Every pass in this file that moves a sandbox out of a COMPUTE state — the
 * phantom reaper, the stuck-'stopping' converge, the host-loss failover — used
 * to write the new state and stop there. The residual since the last 60 s sample
 * was simply lost, and lost permanently: the sampler floors the compute base at
 * started_at, which the next /start re-stamps, so no later cycle can ever reach
 * those seconds again. The deleted-watermark close-out (§3.53) is not a net for
 * this either — it only ever looks at rows with deleted_at set, and none of
 * these transitions tombstones anything.
 *
 * `endAt` and `computeUntil` are the caller's CAPTURED transition facts, from
 * the same statement that wrote the state. Re-reading them here is the over-bill
 * finalizeInterval was written to make impossible.
 *
 * Never terminal: every state these passes converge to is recoverable, so the
 * watermark stays open. Re-settling is safe regardless — the compare-and-swap
 * means a second call over an already-settled interval writes nothing.
 */
async function settleTransition(args: {
  id: string; orgId: string; userId: string | null;
  cpu: number; ramMb: number; diskGb: number;
  endAt: Date; computeUntil: boolean; label: string;
  /**
   * Platform inventory. `pool:true` is the one and only row the sampler
   * excludes, by exactly this predicate (billing.ts candidate query:
   * `(s.metadata->>'pool')::text IS DISTINCT FROM 'true'`), so a pool VM's
   * watermark has never moved and a flush here would book its whole life.
   */
  pool?: boolean;
  /** An open transaction to settle inside, so the claim and its bill are one commit. */
  tx?: any;
}): Promise<void> {
  // Two skips, and they do NOT share a justification — the earlier wording said
  // the sampler excluded both, and it does not:
  //   pool:true      — genuinely invisible to the sampler (the predicate above),
  //                    so its watermark still sits at creation and one flush
  //                    would bill the whole life of the box in a single row.
  //   BUILDER_ORG_ID — SAMPLED, like any other org. The candidate query filters
  //                    on `pool` and nothing else, so a builder-org VM that is
  //                    not marked pool:true is metered on the normal 60 s
  //                    cadence and its watermark does advance. Skipping it here
  //                    therefore drops only the residual since the last sample,
  //                    which is accepted because the org is our own — not
  //                    because the sampler had already excluded it.
  if (args.pool || args.orgId === BUILDER_ORG_ID) return;
  try {
    const res = await finalizeInterval({
      spec: { sandboxId: args.id, orgId: args.orgId, userId: args.userId,
              cpu: args.cpu, ramMb: args.ramMb, diskGb: args.diskGb },
      endAt: args.endAt,
      computeUntil: args.computeUntil,
      terminal: false,
      tx: args.tx,
    });
    // A deferral is a lost interval, not an ordinary "nothing to bill" — see
    // noteDeferredSettlement, which every call site of the flush now shares.
    if (res.deferred) {
      noteDeferredSettlement(args.id, args.label);
    } else if (res.billed) {
      console.log(`[billing] ${args.label} flush ${args.id}: compute=${res.computeSecs}s storage=${res.storageSecs}s ` +
                  `micros=${Math.round(res.micros)} debited=${res.debitedMicros}`);
    }
  } catch (e: any) {
    noteFailedSettlement();
    // Logged, never rethrown. A convergence that cannot be billed must still
    // converge — a row wedged in a transient state accrues far more than the
    // residual is worth. The savepoint rolled the claim back, so the interval
    // stays claimable, but nothing else will come for it: say so loudly.
    console.error(`[billing] ${args.label} flush FAILED for ${args.id} — residual unbilled: ${e?.message ?? e}`);
  }
}

const CYCLE_MS = 10_000;   // 10s cycle. Capacity recompute needs to be fast under churn —
                            // 30s left a 503 window between bursts in the burst-e2e test.
const ORPHAN_CMD_AGE_MS = 10 * 60 * 1000;
// Object storage deletion is intentionally bounded. A control-plane reaper
// must never turn one tenant's huge prefix into an unbounded request or hold
// the 10-second fleet reconciliation loop hostage.
export const SHARED_VOLUME_REAP_OBJECTS_PER_PAGE = 100;
export const SHARED_VOLUME_REAP_VOLUMES_PER_PASS = 2;
let sharedVolumeReapRunning = false;
let sharedVolumeUsageReconcileRunning = false;
let lastSharedVolumeUsageReconcileAt = 0;
const SHARED_UPLOAD_STALE_MS = 60 * 60_000;
// Host-loss grace period: a host must be state='lost' (itself gated on >5 min
// no heartbeat, set at the top of cycle()) for a FURTHER 10 min before we treat
// whatever it was doing as unrecoverable and fail it over. Intentionally longer
// than the 5-min "mark lost" threshold so a brief network blip never trips a
// destructive failover. Module-level (not local to one reaper) because it's the
// SAME threshold both host-loss reapers key off: §1.5 (sandbox failover, below)
// and reconcileWedgedTemplateBuilds (§1.55, the template.build_* analogue) —
// one named constant, one grace period, no drift between the two.
const HOST_LOST_GRACE_MS = 10 * 60 * 1000;
// How long after creation a running sandbox waits for its FIRST off-host backup.
//
// THE INCIDENT (node-2, hard reset): 10 running sandboxes died with the host and
// only 4 were restorable. The rest had never been backed up — not because backup
// was off, but because the due-predicate was
//
//     COALESCE(last_backup_at, created_at) < NOW() - backup_interval_min
//
// which makes a brand-new sandbox wait a FULL interval (default 60 min) for its
// first copy. For that hour the host's local disk is the only copy in existence,
// so any host loss is unrecoverable data loss, and the sandboxes MOST likely to
// be lost are the newest ones. The steady-state interval is a tuning knob; the
// first copy is a durability floor, so it is deliberately not the same number.
export const FIRST_BACKUP_AFTER_MIN = 3;

// The ceiling on how long a FAILED backup keeps its sandbox out of the claim.
//
// THE INCIDENT (prod, 2026-08-29). sbx_01M12R2XWZNZSJHTTF09Y279D1 produced 475
// failed sandbox.backup commands across 1,425 attempts in 9.4 hours — a fresh
// chain roughly every 64 seconds — and 1,428 Better Stack pages with it. Nothing
// was wrong with the claim's arithmetic: last_backup_at is stamped ONLY on a
// 'done' completion, so a sandbox whose backup fails for a REASON THAT WILL NOT
// GO AWAY never advances that timestamp and is therefore due on every single
// cycle, forever. The retry budget bounds one chain (max_attempts=3); it does
// nothing about the next chain 64 seconds later.
//
// So a terminally-failed backup chain now consumes the interval it failed in,
// capped here. A sandbox on the default 60-minute interval retries in an hour
// instead of in a minute; a sandbox on a 24-hour interval retries in 6 hours
// rather than waiting a day, because the failure may well have been transient
// and durability is the thing this whole subsystem exists for. 360 min is the
// compromise: long enough that a permanently-broken box costs ~4 chains a day
// instead of ~1,350, short enough that a genuine outage's recovery is measured
// in hours, not days.
export const BACKUP_FAILURE_BACKOFF_MAX_MIN = 360;

// How many backups may be IN FLIGHT on one host before this cycle stops adding
// more. Equal to the host-agent's archiveGate capacity (hosts/host-agent/cmd/
// host-agent/buildio.go), which is the number the host can actually RUN at once
// — a backup beyond that does not start, it blocks on the gate.
//
// WHY THIS EXISTS AT ALL. The comment below used to claim "DISTINCT ON (host_id)
// plus the pending/in_progress exclusion caps it at one IN FLIGHT per host". It
// does not. DISTINCT ON caps NEW CLAIMS at one per host PER CYCLE, and the
// pending/in_progress exclusion is per SANDBOX — so every cycle picks a
// DIFFERENT sandbox on the same host and the in-flight count grows without
// limit. Measured on prod 2026-08-13, host_64C819… (pt-host-ams-1):
//
//   16:27 UTC   9 sandboxes at backup_state='pending' on that one host,
//               5 sandbox.backup commands unfinished at once, oldest 1,179 s
//   16:44 UTC   6 unfinished at once — still climbing while this was written
//
// The host ran 2 of those; the rest were goroutines parked on archiveGate. They
// cost no disk, but the CP counts them as in-flight work and every consumer of
// that count (offered load, cordons, stuck-command reapers) reads a host that
// looks 3x busier than it is.
//
// The guard was named for a bound it never enforced — the whole class of defect
// this repo keeps finding.
//
// WHERE THE COUNT COMES FROM. LIVE_BACKUP_CMDS (hostCommandPolicy.ts), the same
// definition that answers "is THIS sandbox's backup in flight", grouped by host
// instead of matched by sandbox. Not from sandboxes.backup_state: that column is
// cleared only by the host's completion callback, so two lost callbacks would
// pin a host at the cap and stop every backup on it permanently and silently —
// the per-host form of the wedge LIVE_BACKUP_CMDS exists to kill.
//
// WHY 2 AND NOT 1. The host runs 2 concurrently regardless (archiveGate), so
// capping the CP at 2 costs ZERO throughput — it only stops queueing work the
// host cannot start. Capping at 1 WOULD cost throughput, and prod cannot pay it.
// Measured over 6 h on 2026-08-13 (host_commands, picked_at→finished_at):
//
//   host              running sbx   demand/h   achieved/h   mean    p50    max
//   ams-1 (.121)          28          28.0        23.5      205 s  104 s  1793 s
//   ams-3 (.125)          35          35.0        35.0       93 s   60 s   866 s
//   ams-2 (.124)          24          24.0        24.7      207 s  115 s  1080 s
//
// (demand = running sandboxes ÷ backup_interval_min 60 min, which is every
// sandbox on the fleet.) Serialising to 1 halves the achievable rate to
// ~3600/205 = 17.6/h on ams-1 against 28/h of demand — backups would fall
// permanently behind and sandboxes would go without an off-host copy, which is
// the node-2 data-loss incident that FIRST_BACKUP_AFTER_MIN above exists for.
// A bound that starves backups is not a safer bound, it is a different outage.
//
// NOTE ams-1 is ALREADY behind at 23.5/h vs 28/h of demand. This cap does not
// fix that and is not meant to; see the throughput note on the query below.
//
// WHY 4 SINCE 2026-09-24. Demand doubled and the gate did not. That evening
// hosts ran 49-60 sandboxes (demand 49-60/h) and achieved 22.7-26.0/h, and 12
// running sandboxes crossed the 6 h backup_stale line at once. archiveGate went
// to 4 in the same change (buildio.go has the measurement); this stays equal to
// it for the reason above.
export const BACKUP_INFLIGHT_PER_HOST = 4;

/**
 * When staleness beats novelty.
 *
 * "Never backed up first" is a durability floor, not a preference: the node-2
 * incident lost the newest sandboxes because they had waited a full interval
 * for their first copy, which is why FIRST_BACKUP_AFTER_MIN exists. It is
 * right. What it must not be is UNCONDITIONAL.
 *
 * MEASURED ON PROD 2026-09-23, host_SW2ZMSRPPY:
 *
 *     new sandboxes arriving   63/h
 *     backup claims available  31/h
 *     claims that were a NEW box's first backup   26 of 62 over 2 h (42%)
 *
 * Arrivals exceed the entire claim rate. Every one of them is due three
 * minutes after creation and sorts ahead of every box that already has a copy,
 * so the never-backed-up queue never drains and a box WITH a copy is served
 * only in the gaps. Seven of them passed the six-hour backup_stale line that
 * day, oldest copy 8.5 h, while the host looked like it rotated every 2 h.
 *
 * So novelty wins until a copy goes critically stale, and then age wins. This
 * multiple is the alert's own threshold (BACKUP_STALE_INTERVAL_MULTIPLE in
 * scripts/alert-cron.ts): the claim now guarantees exactly what the alert
 * measures, instead of the two disagreeing while the queue grows.
 */
export const BACKUP_CRITICAL_INTERVAL_MULTIPLE = 6;

/**
 * Claim the sandboxes due for a backup this cycle, flipping them to
 * backup_state='pending' so the next cycle can't claim them twice.
 *
 * Five rules beyond "is it due", two of which are ONE fact asked twice:
 *   • per host per cycle, claim only as many as archiveGate has FREE SLOTS:
 *     BACKUP_INFLIGHT_PER_HOST minus what is already in flight. This used to be
 *     DISTINCT ON (host_id) — exactly one — which is not the same bound and was
 *     the one that actually bound. Measured on prod 2026-09-23, the gap between
 *     consecutive claims was 117-137 s on EVERY host regardless of its load (49
 *     running sandboxes and 23 got claims at the same rate), i.e. one per
 *     reconciler cycle, ~30/host/h. The NIC guard the old rule cited is
 *     BACKUP_INFLIGHT_PER_HOST itself — archiveGate's real capacity — so
 *     filling to it cannot start 25 at once; it starts at most that many.
 *   • this SANDBOX has no backup in flight. That exclusion used to read
 *     backup_state, which is cleared only by the host's completion callback, so
 *     one lost completion removed a running customer sandbox from backup FOR
 *     EVER — 12 of them on prod, worst 4.81 days.
 *   • this HOST has fewer than BACKUP_INFLIGHT_PER_HOST in flight, because that
 *     is what the host can actually run at once (archiveGate); beyond it the CP
 *     is only growing a queue it then reads back as load.
 *
 *     Both are LIVE_BACKUP_CMDS (hostCommandPolicy.ts) — the same rows grouped
 *     two ways, not two hand-written windows that can drift apart. It matters
 *     that it is one definition: the per-host count and the per-sandbox test
 *     disagreeing about whether a command is live is exactly how one of them
 *     starts counting something that never expires, and BOTH failure modes are
 *     permanent-wedge failure modes. The window self-expires, so neither a lost
 *     callback nor a stuck command can wedge a sandbox, or a whole host, out of
 *     backups. Starvation is impossible by construction, not by a reaper that
 *     also has to work.
 *   • a backup chain that recently EXHAUSTED ITS RETRY BUDGET backs this sandbox
 *     off for the interval it failed in (capped at
 *     BACKUP_FAILURE_BACKOFF_MAX_MIN). last_backup_at moves only on 'done', so
 *     without this a permanently-failing sandbox is permanently due: 475 failed
 *     commands / 1,425 attempts in 9.4 h and 1,428 pages from ONE box on prod,
 *     2026-08-29. Like the in-flight window it is a fact that expires on its own
 *     — finished_at is written once and never refreshed — so no state has to be
 *     cleared for a healthy sandbox to resume. attempts >= max_attempts is what
 *     keeps it off the failures the platform does NOT call failures: a benign
 *     one (the auto-stop race, "not running on this host") is finalized on
 *     attempt 1 by design and must never cost a stopped-then-restarted sandbox
 *     its first off-host copy.
 *   • never-backed-up sandboxes are claimed FIRST. The old ordering sorted on
 *     COALESCE(last_backup_at, created_at), which ranks a sandbox that has NO
 *     copy anywhere (recent created_at) BELOW one that already has an hour-old
 *     copy — exactly backwards, since only the former is destroyed by host loss.
 *     The in-flight cap is what makes that ordering REACH THE DISK. It only ever
 *     ordered the CLAIM: a never-backed-up sandbox was still enqueued first, then
 *     sat behind the 8 commands already parked on the host's archiveGate, which
 *     is FIFO and knows nothing about priority. Holding the queue at 2 means the
 *     cycle that picks it is at most one backup away from running it.
 *
 * WHAT THIS DOES NOT FIX. A host whose backup demand exceeds what it can drain
 * stays behind — ams-1 above is short ~4.5 backups/h, and the deficit shows up
 * as a growing set of overdue sandboxes, not as an error. Gating the producer
 * cannot create throughput. That is a capacity/interval question (fewer or
 * smaller sandboxes per host, a longer backup_interval_min, or a cheaper capture
 * than reflink+tar+upload of a whole rootfs), and it is tracked separately.
 *
 * THE HEALER. There is no separate remediation for the 12 wedged rows and no
 * migration: this query IS the healer. A wedged row is exactly a row this
 * predicate now claims, it is claimed oldest-copy-first, and re-running it is
 * harmless because a row that got its command is excluded by that command. An
 * UPDATE that reset backup_state would be a one-shot clean-up of a bug that
 * would recur on the next lost completion.
 *
 * Exported so the integration test drives the real query rather than a copy of
 * it that can silently drift back to the broken predicate.
 */
/**
 * Hosts whose phantom_reaped history looks like an actual hard reset.
 *
 * Exported so the integration test drives THIS query rather than a copy of it
 * that can silently drift back to the count-only predicate that cordoned a
 * healthy host on 2026-09-23.
 */
export async function findHardResetHosts(): Promise<any[]> {
    const RESET_BURST_MIN_VMS = 4;
    // A RESET TAKES THE WHOLE HOST. The count alone cannot tell a hard reset
    // from an agent restart or one slow presence report, and on prod it never
    // has: both bursts in the 30-day window were the latter.
    //
    // 2026-09-23 18:32:15 — host_A3Z35W12 cordoned for "losing 9 running
    // sandboxes in one minute" while it was running 39 and still is. Its
    // heartbeat never gapped, agent_version never changed, no silent_host
    // event, and all 9 phantom_reaped rows landed inside FOUR MILLISECONDS
    // (.649 to .653) — one reconciler sweep marking rows, not a minute of VMs
    // dying. Two were running again immediately and restore_retry pulled one
    // back from backup within a second. The host was out of placement on a
    // fleet of five, during a day that had already refused customers for
    // capacity.
    //
    // phantom_reaped means "the host did not report ownership for >60 s". A
    // healthy host with one partial presence report produces it, in bulk, and
    // an absolute threshold of 4 turns that into "hardware fault suspected".
    //
    // So the burst must also be MOST of what the host was carrying. A sandbox
    // that predates the burst and is still live on that host is proof the host
    // did not reset — silicon does not take a quarter of the VMs and leave the
    // rest serving.
    const RESET_BURST_MIN_FRACTION = 0.8;
  const rows = await db.execute(sql`
      WITH bursts AS (
        SELECT e.host_id, date_trunc('minute', e.ts) AS minute, count(*) AS lost
          FROM host_events e
         WHERE e.kind = 'phantom_reaped'
           AND e.ts > NOW() - INTERVAL '30 days'
           -- An operator who has examined the host clears the cordon through
           -- POST /v1/admin/hosts/:id/uncordon, which stamps the burst's events
           -- acknowledged. Without this filter the metadata clear was undone by
           -- the very next cycle (prod 2026-09-16 16:5x: cleared twice, re-derived
           -- twice), and there was no other way out but editing rows by hand.
           AND COALESCE((e.context->>'acknowledged')::boolean, false) = false
         GROUP BY 1, 2
        HAVING count(*) >= ${RESET_BURST_MIN_VMS}
      ), sized AS (
        -- Survivors: sandboxes on that host that PREDATE the burst and are
        -- still live on it. A hard reset leaves none.
        SELECT b.host_id, b.minute, b.lost,
               (SELECT count(*) FROM ${sandboxes} sv
                 WHERE sv.host_id = b.host_id
                   AND sv.created_at < b.minute
                   AND sv.deleted_at IS NULL
                   AND sv.state IN ('running', 'stopping', 'archiving'))::int AS survivors
          FROM bursts b
      ), resets_only AS (
        SELECT host_id, minute, lost FROM sized
         WHERE lost::numeric >= ${RESET_BURST_MIN_FRACTION}::numeric * (lost + survivors)::numeric
      ), agg AS (
        SELECT host_id, count(*)::int AS resets, max(minute) AS last_reset, max(lost)::int AS worst
          FROM resets_only GROUP BY 1
      )
      SELECT h.id, agg.resets, agg.last_reset, agg.worst, h.state,
             h.metadata->>'autoDrainedAt' AS auto_drained_at,
             COALESCE(h.metadata->>'cordonReason', '') AS cordon_reason,
             (SELECT count(*) FROM hosts p
               WHERE p.id <> h.id AND p.state = 'ready'
                 AND COALESCE(p.metadata->>'cordoned', '') <> 'true'
                 AND p.family = h.family
                 AND p.last_heartbeat > NOW() - INTERVAL '90 seconds')::int AS healthy_peers
        FROM agg JOIN hosts h ON h.id = agg.host_id
       WHERE h.state IN ('ready', 'draining')
         AND ${regionScope(sql`h.region`)}
    `);
  return rows as any[];
}

export async function claimDueBackups(): Promise<{ id: string; host_id: string }[]> {
  const rows = await db.execute(sql`
    WITH live AS (${LIVE_BACKUP_CMDS}),
    inflight AS (SELECT host_id, count(*) AS n FROM live GROUP BY host_id),
    due AS (
      SELECT id, host_id FROM (
      SELECT id, host_id,
             -- Oldest copy first WITHIN each host, which is the order the old
             -- DISTINCT ON already imposed; the rank is what lets more than the
             -- first one through.
             row_number() OVER (PARTITION BY s.host_id
                                -- 1. anything past the critical line, oldest first;
                                -- 2. then never-backed-up (the node-2 floor);
                                -- 3. then oldest copy.
                                ORDER BY (s.last_backup_at IS NULL
                                          OR s.last_backup_at >= NOW() - make_interval(
                                               mins => s.backup_interval_min * ${BACKUP_CRITICAL_INTERVAL_MULTIPLE})),
                                         (s.last_backup_at IS NOT NULL),
                                         COALESCE(s.last_backup_at, s.created_at) ASC) AS rn,
             COALESCE((SELECT n FROM inflight i WHERE i.host_id = s.host_id), 0) AS busy
        FROM ${sandboxes} s
       WHERE state = 'running'
         AND backup_interval_min > 0
         -- Only runtimes that declare the snapshot capability.
         -- backup_interval_min defaults to 60 for EVERY sandbox, so without
         -- this the sweep backs up any runtime that exists -- including a cell,
         -- which declares snapshot:false and has the API gate /snapshots and
         -- /archive on exactly that. An automatic VM-image backup is that
         -- capability model being contradicted by a cron, and it duplicates,
         -- hourly and per sandbox, state LTX already replicates to orgs/<org>/.
         AND s.runtime IN (${sql.join(BACKUP_ELIGIBLE_RUNTIMES.map(r => sql`${r}`), sql`, `)})
         AND NOT EXISTS (SELECT 1 FROM live l WHERE l.sandbox_id = s.id)
         AND host_id IS NOT NULL
         AND COALESCE((SELECT n FROM inflight i WHERE i.host_id = s.host_id), 0)
             < ${BACKUP_INFLIGHT_PER_HOST}
         AND deleted_at IS NULL
         AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
         AND EXISTS (SELECT 1 FROM ${hosts} rh WHERE rh.id = host_id AND ${regionScope(sql`rh.region`)})
         AND (CASE WHEN last_backup_at IS NULL
                   THEN created_at     < NOW() - make_interval(mins => ${FIRST_BACKUP_AFTER_MIN})
                   ELSE last_backup_at < NOW() - (backup_interval_min || ' minutes')::INTERVAL
              END)
         -- A backup chain that EXHAUSTED ITS RETRY BUDGET consumes the interval
         -- it failed in, capped at BACKUP_FAILURE_BACKOFF_MAX_MIN. A failure the
         -- retry machinery itself declined to retry is not one — see the
         -- attempts/max_attempts note below.
         --
         -- last_backup_at only advances on a 'done' completion, so a sandbox
         -- whose backup fails for a reason that will not go away is due on
         -- EVERY cycle for ever. Prod 2026-08-29,
         -- sbx_01M12R2XWZNZSJHTTF09Y279D1: 475 failed sandbox.backup commands
         -- over 1,425 attempts in 9.4 h (one chain per ~64 s) and 1,428 pages.
         -- max_attempts bounds a chain; it says nothing about the next chain a
         -- minute later. This is the only thing between the two.
         --
         -- IT EXPIRES BY ITSELF, which is the requirement LIVE_BACKUP_CMDS
         -- (hostCommandPolicy.ts) states at length and the reason backup_state
         -- was removed as a claim gate: a fact that stays true until someone
         -- remembers to clear it IS the wedge, and the next clearer can be
         -- forgotten exactly as the last one was. There is no new column and no
         -- clearer here. finished_at on a failed row is written ONCE — by the
         -- finalize in api/hosts.ts or by the visibility reaper (§3.1) — and is
         -- never refreshed, so the exclusion decays monotonically from the
         -- instant it is created and cannot be extended by anything. A chain
         -- that stops failing writes a 'done' row instead, last_backup_at
         -- advances, and this predicate stops mattering at all.
         --
         -- Fail-open in both directions: the 7-day host_commands purge can only
         -- SHORTEN a backoff (a deleted row excludes nothing), and the window is
         -- LEAST(interval, cap) so it can never exceed the interval the sandbox
         -- already agreed to wait.
         --
         -- NOT EXISTS, never "id NOT IN (…)": sandbox_id is nullable, and one
         -- NULL makes NOT IN answer NULL for every row — the claim would match
         -- nothing at all, fleet-wide. See the caller note on LIVE_BACKUP_CMDS.
         --
         -- LIVE_BACKUP_CMDS is deliberately NOT changed to carry this. It is
         -- shared with the manual POST /:id/backup claim site — a user who
         -- explicitly asks for a backup must never be refused because an
         -- automatic one failed — and with the per-host in-flight count, where a
         -- finished command must stop occupying an archiveGate slot immediately.
         --
         -- WHICH FAILURES COUNT, AND WHY THE TEST IS THE RETRY COUNTER.
         --
         -- status='failed' alone is far too wide, because this platform
         -- deliberately routes non-failures through that same terminal status.
         -- The expensive one is the auto-stop race: backup_interval_min=60 and
         -- the auto-stop reaper at 60 min collide deterministically, the host
         -- answers "not running on this host", and api/hosts.ts files that as
         -- backup_state='none' — "not a backup failure — the box is simply no
         -- longer running". Prod over 7 days: 26 such failures, 25 of them
         -- against a box already stopped or deleted. Backing THOSE off would
         -- mean a sandbox that stopped and restarted goes up to a whole interval
         -- (6 h at the cap) with no off-host copy and never reaches
         -- FIRST_BACKUP_AFTER_MIN — the node-2 data-loss shape, reintroduced by
         -- the fix for a paging storm.
         --
         -- attempts vs max_attempts separates the two with no new state and no
         -- text matching, because the retry machinery ALREADY encodes the
         -- distinction on this very row:
         --
         --   • isBenignCommandFailure (buildRetry.ts), consulted at
         --     api/hosts.ts §complete, SHORT-CIRCUITS the retry — "there is
         --     nothing a retry can do except send the host another no-op". A
         --     benign backup failure therefore finalizes on attempt 1 of 3.
         --   • every other failure reaches status='failed' only by running out
         --     of budget: the completion path retries while
         --     attempts+1 < max_attempts, and the visibility reaper (§3.1)
         --     re-enqueues on exactly the same test before its sibling UPDATE
         --     marks the survivor failed with attempts+1.
         --
         -- The benign short-circuit is the ONLY early-terminal path a
         -- sandbox.backup has (it is not a build op, so the classified
         -- build-terminal arm cannot fire, and the orphan sweep at §3 only
         -- touches commands whose sandbox is already deleted — rows this claim
         -- excludes anyway). So attempts >= max_attempts IS "the system tried
         -- everything it knows and the copy still does not exist".
         --
         -- The incident matches it exactly: 1,425 attempts across 475 commands
         -- on 2026-08-29 is 3.0 attempts per chain — every single one of them
         -- exhausted. Nothing this predicate needs to catch is lost.
         --
         -- ONE MECHANISM, NOT A DENYLIST, and deliberately not a second one.
         -- The unfrozen-capture refusal (isSelfHealingCaptureRefusal, whose
         -- observed 2026-08-21/22 cases uploaded clean on retry within ~2
         -- minutes) and errReflinkBusy ("saturated, not broken ... retry
         -- elsewhere") both KEEP their retry budget on purpose, so they only
         -- ever produce a row this clause sees after failing three times in a
         -- row — which is no longer the self-healing case and is worth an
         -- interval's pause either way, especially for a saturated host where
         -- re-queueing adds queue to the thing that is queue-bound. Matching
         -- their message text here would mean a copy of the host's exact wording
         -- living inside a SQL template literal that no compiler checks, going
         -- stale the day the host rewords it, and the failure mode of that drift
         -- is silent. The host-side isDeferredNotFailed is sandbox.delete-only
         -- and cannot reach this op; isSubjectGoneFailure is the host's mirror
         -- of the same "not running" wording the benign short-circuit above
         -- already handles. One rule covers all of them.
         --
         -- THIS IS NOT backup_state-AS-A-GATE COMING BACK — read the
         -- LIVE_BACKUP_CMDS note (hostCommandPolicy.ts) in full. What wedged 12
         -- running prod sandboxes out of backup for up to 4.81 days was an
         -- exclusion keyed on a COLUMN WITH NO CLOCK ON IT, cleared by exactly
         -- one code path, so one lost completion excluded a sandbox for ever.
         -- Neither half of this clause is that. attempts/max_attempts live on
         -- the same immutable failed row as finished_at, are never touched again
         -- once it is terminal, and are not a status anything has to reset; and
         -- the TIME clause, not the counter, is still the only thing that
         -- decides when the exclusion ENDS. The counter can only ever NARROW the
         -- excluded set — it cannot exclude a row the interval was not already
         -- excluding — so the worst it can do is back a failing box off LESS.
         AND NOT EXISTS (
           SELECT 1 FROM ${hostCommands} f
            WHERE f.sandbox_id = s.id
              AND f.op = 'sandbox.backup'
              AND f.status = 'failed'
              AND f.attempts >= f.max_attempts
              AND f.finished_at > NOW() - make_interval(
                    mins => LEAST(s.backup_interval_min, ${BACKUP_FAILURE_BACKOFF_MAX_MIN}))
         )
      ) ranked
       -- FILL the host to archiveGate capacity, do not top it up by one.
       -- busy is this cycle's snapshot of LIVE_BACKUP_CMDS for the host, so
       -- BACKUP_INFLIGHT_PER_HOST - busy is exactly the free slot count and the
       -- rank can never overshoot it. When busy >= the cap this is <= 0 and the
       -- host is skipped, which is the same outcome the in-flight predicate
       -- above already produces — kept in both places because that predicate is
       -- one of the five documented rules and should not become load-bearing by
       -- accident.
       WHERE rn <= ${BACKUP_INFLIGHT_PER_HOST} - busy
    )
    -- The due CTE is a statement snapshot. A user DELETE can commit after that scan
    -- but before this UPDATE obtains the row lock; re-check the terminal fence
    -- here so PostgreSQL's EvalPlanQual sees the committed tombstone rather
    -- than publishing a backup command from the stale candidate list.
    UPDATE ${sandboxes} SET backup_state = 'pending'
     WHERE id IN (SELECT id FROM due)
       AND state = 'running'
       AND deleted_at IS NULL
    RETURNING id, host_id
  `);
  return rows as any[];
}

const CREATE_OPS_SQL = sql`('sandbox.create','sandbox.restore_clone','sandbox.restore_from_backup','sandbox.fork')`;
const TERMINAL_STATUS_SQL = sql`('done','failed','timeout','cancelled')`;
// 'sandbox.clone' covers /clone and /fork: both insert a NEW sandbox row in
// state='resuming' and enqueue sandbox.clone. Without it here the stuck-transition
// reaper's JOIN found no driving cmd, so a clone/fork whose completion was lost
// stranded in 'resuming' forever and pinned the reserved capacity — the same
// 7-day leak class already fixed for 'starting'. The reaper's new-sandbox logic
// (failed → failed-start + release + delete) is correct for clone/fork.
// 'sandbox.restore' (in-place snapshot restore) IS included, but with revert-to-
// STOPPED semantics, never failed-start+delete: a failed/lost restore left the
// row stuck 'resuming' — invisible to this reaper when restore wasn't a tracked
// op (no driving lifecycle cmd in the JOIN), OR, if an older 'done' lifecycle cmd
// existed, mis-reaped down the guest-dead path to failed-start AND enqueued
// sandbox.delete — destroying intact rootfs+snapshot. The reaper now branches on
// cmd_op: a stuck restore reverts to 'stopped' (disk/snapshot intact, user can
// retry), capacity reconciled from row state by reconcileHostCapacity.
// NOT included: 'migrating' (rare CP-death mid-migration; adding it risks racing
// a live migration).
const LIFECYCLE_OPS_SQL = sql`('sandbox.stop','sandbox.start','sandbox.resume','sandbox.resize_boot','sandbox.clone','sandbox.restore')`;

// The subset of LIFECYCLE_OPS that can put a row into 'starting'/'resuming'.
// Everything else in that list is a STOP, and a row in 'starting' whose latest
// lifecycle command is a stop has no start in existence to be stuck in.
// See reconcileStuckTransitions for the 2026-08-12 deletion this encodes.
export const START_OPS = new Set(['sandbox.start', 'sandbox.resume', 'sandbox.resize_boot', 'sandbox.clone', 'sandbox.restore']);

// A transition claim is committed before its host command is inserted.  During
// that narrow hand-off, the latest terminal lifecycle command can still be the
// stop that preceded the claim.  Do not use last_activity_at (guest traffic can
// move it) or started_at (it is the actual-boot/billing anchor): this timestamp
// is written atomically with every start-like claim and nowhere else.
// The longest pre-command branch fetches stop-snap refs inline (45s). Keep
// enough margin for that legitimate hand-off; anything beyond this is an
// abandoned claim that the reconciler must recover.
export const START_CLAIM_GRACE_MS = 90_000;

export function shouldRevertStartWithoutCommand(row: {
  state: unknown;
  cmd_op: unknown;
  claim_fresh: unknown;
}): boolean {
  const startLike = row.state === 'starting' || row.state === 'resuming';
  return startLike && !START_OPS.has(String(row.cmd_op))
    && row.claim_fresh !== true;
}

// ── PROOF, NOT SUSPICION ────────────────────────────────────────────────────
// #606 ("a host going quiet must not schedule the destruction of intact customer
// data") generalised, after 2026-08-13: automation may FREE RESOURCES on
// suspicion; it may only DESTROY DATA on proof. The asymmetry is the argument —
// a retained jaildir costs disk, a deleted sandbox costs the customer their work.
//
// The only proof available to the CP that destroying a row costs nothing is that
// the row never held anything: it never booted AND nothing was ever captured off
// it. Anything else — a stale backup, an unreachable host, a command our own
// visibility timer force-failed — is suspicion, and every one of them was
// observed being read as proof. So this is the gate on stamping deleted_at and
// on enqueueing sandbox.delete (host-side removeSandboxLocalArtifacts unlinks
// vms/, snapshots/, snap-upload/, archive/<id>.tar.zst and backups/<id>.tar.zst).
const NEVER_HELD_DATA_SQL = sql`(started_at IS NULL AND backup_s3_key IS NULL AND archive_s3_key IS NULL AND snap_refs_rootfs_key IS NULL)`;
/** Row-level twin of NEVER_HELD_DATA_SQL. Columns must be SELECTed snake_case. */
export function neverHeldData(row: {
  started_at?: unknown; backup_s3_key?: unknown; archive_s3_key?: unknown; snap_refs_rootfs_key?: unknown;
}): boolean {
  return row.started_at == null && row.backup_s3_key == null
    && row.archive_s3_key == null && row.snap_refs_rootfs_key == null;
}

// The marks that mean "we released the resource on suspicion" — every automation
// path that now stops short of destroying. restorePhantomReaped walks these back
// (req. 4: a destructive-turned-retentive path with no walk-back is just a slower
// deletion). Kept as one list so a new mark cannot silently escape the recovery.
const RECOVERABLE_MARKS_SQL = sql`(
     s.error_message LIKE 'reaped: VM not in host ownedSandboxes%'
  OR s.error_message LIKE 'host hardware unreachable%'
  OR s.error_message LIKE 'backup too stale to restore%'
)`;

// Bound on what "keep the data" retains. failed-start rows that never held data
// keep the 24 h TTL below; rows that DID hold data are retained until the same
// 30-day horizon the tombstone sweep already uses — not a new number — and no
// more than FAILED_START_KEEP_MAX of them at once, oldest destroyed first.
// Derivation, measured 2026-08-13 against the sandbox_deletions ledger (#604,
// covering 2026-08-01→2026-08-13): 74 automation-caused tombstones in 13 days =
// 5.7/day, so 30 days of retention is ~171 rows. 200 is the round number above
// that. Prod currently holds 0 failed-start rows, so this starts from empty.
// Exhaustion warns at half the cap, BEFORE anything is destroyed, and again per
// row when the bound finally drops one.
const FAILED_START_KEEP_DAYS = 30;
const FAILED_START_KEEP_MAX = 200;

// Per-sandbox consecutive-failure counter so a single transient ping miss
// doesn't trip a reconcile.
const phantomMisses = new Map<string, number>();
let phantomTickCounter = 0;
// Consecutive cycles in which EVERY pinged candidate on a host returned
// 'guest-dead' — feeds the mass-guest-dead circuit breaker below.
const hostAllDeadStreak = new Map<string, number>();

let started = false;
// Last run of the 24h idempotency-key sweep (see the TTL block in cycle()).
let lastIdemPurgeAt = 0;
// Last run of the hourly host_cas_tier_hourly retention purge.
let lastCasTierPurgeAt = 0;

// Fire-and-forget S3 object delete via Bun's built-in S3 client. Called from
// the 30 d soft-deleted-sandbox purge step to reap orphan archive/backup
// objects whose source sandbox row is about to disappear. If S3 creds aren't
// configured (dev) this is a no-op. Errors are logged, never thrown — the
// reconciler must not crash because S3 had a hiccup; an operator can re-run
// infra/scripts/cleanup-orphan-s3.sh against any objects we miss.
export type S3Ref = { key: string; bucket: string | null };

/**
 * Group objects by the bucket their row named and delete each group with a
 * client for THAT bucket. `bucket: null` is a row written before the columns
 * existed and means this control plane's own bucket, as before. A bucket this
 * control plane has no credentials for is logged and left alone — never
 * "deleted" against the wrong bucket, which is a 404 that reads as success and
 * a leak nobody sees. Exported so the grouping is testable without S3.
 */
export function groupS3RefsByBucket(refs: S3Ref[], ownBucket: string | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of refs) {
    const b = r.bucket ?? ownBucket;
    if (!b) continue;
    const list = out.get(b) ?? [];
    list.push(r.key);
    out.set(b, list);
  }
  return out;
}

async function reapS3Objects(refs: S3Ref[]): Promise<void> {
  const own = s3Cfg();
  const peer = peerS3Cfg();
  if (!own && !peer) return;                       // dev: no object storage, nothing to reap
  const groups = groupS3RefsByBucket(refs, own?.bucket ?? null);
  for (const [bucket, keys] of groups) {
    const cfg = [own, peer].find((c) => c && c.bucket === bucket);
    if (!cfg) {
      console.warn(`[reconciler] s3-reap: ${keys.length} object(s) live in bucket ${bucket}, which this control plane has no credentials for — left in place (the region that owns that bucket reaps them)`);
      continue;
    }
    // Bun.S3Client is the built-in. Avoids pulling @aws-sdk for a single op.
    const s3 = makeClient(cfg);
    let ok = 0, fail = 0;
    for (const key of keys) {
      try { await s3.delete(key); ok++; }
      catch (e: any) { fail++; console.warn(`[reconciler] s3-reap ${bucket}/${key}: ${e?.message ?? e}`); }
    }
    if (ok || fail) console.log(`[reconciler] s3-reap ${bucket}: ${ok} ok, ${fail} failed`);
  }
}

// ── The purge must not outrun recovery ───────────────────────────────────────
//
// On 2026-08-12 09:31:34 the stuck-starting reaper tombstoned
// sbx_01KZP370WDB8DGYNAQM1B875VR while it held a COMPLETED 4.87 GB backup
// (prod/backups/…, taken 07:48:13, still in S3 on 08-13). The row is fully
// recoverable — POST /v1/sandboxes/:id/restore-from-backup puts it back — but
// only until purgeSoftDeletedSandboxes() below reaps the object at 30 days. At
// that moment a recoverable incident becomes a permanent one, and NOTHING in
// the purge ever looked at backup_s3_key.
//
// So a tombstone the PLATFORM wrote keeps its S3 objects for 90 days instead of
// 30. Deliberately not "exempt everything": that is an unbounded storage leak.
// The exemption is bounded three ways, all measured read-only on prod
// 2026-08-13 16:45 UTC:
//
//   1. 3× the normal window, not forever. 90 days, then the row purges exactly
//      as it does today.
//   2. Only SYSTEM-destroyed rows (below), never a user delete or a
//      customer-configured retention: 78 of 2 698 soft-deleted rows.
//   3. Only rows that still hold something a restore could use: 2 of those 78.
//      The other 76 carry no completed backup and no archive — creates that
//      never booted. Retaining those buys nothing and costs storage.
//
// Retained set at that moment: 2 rows, 1 923 MB, against the 2 421 GB held by
// all soft-deleted rows. The stable figure is the ledger's, because it is
// append-only and does not move while a recovery is in flight: 6 qualifying
// tombstones in the twelve days sandbox_deletions has existed, 0.60/day, so a
// 90-day window steady-states around 54 rows — ≤265 GB at the size of the
// incident's own backup, and that rate is the PRE-FIX one. Counted and logged
// every pass so the number stays visible instead of becoming a slow leak.

/** Objects a restore could still use: a completed backup, or an archive — the
 *  archived rootfs lives ONLY in S3, so reaping it is the same permanent loss.
 *  RESTORABLE is imported from destruction.ts, not re-written: the sweep learned
 *  this guard on 2026-08-01, a second copy here is exactly how the two drift
 *  apart, and #628 made that one definition the thing every destroying path
 *  must reach for. */
const RECOVERABLE = sql`(${RESTORABLE} OR archive_s3_key IS NOT NULL)`;

/** The tombstone was written by the platform, not asked for by a user.
 *
 *  sandbox_deletions (migration 0038) is a TRIGGER-written ledger on the
 *  deleted_at NULL→NOT NULL edge, so it sees every writer — request handlers,
 *  reconciler sweeps, hand-run psql. Verified before relying on it: of the 953
 *  sandboxes soft-deleted since the trigger shipped (2026-08-01 22:05:28 UTC),
 *  953 have a ledger row and 0 do not. An exemption keyed on a ledger with
 *  holes would silently fail to protect the paths that fall through them.
 *
 *  error_message is the system tell — a user delete leaves it empty.
 *
 *  prev_state='archived' is EXCLUDED, and that exclusion is the whole reason
 *  this predicate is not the one-liner it looks like it should be. The
 *  auto_delete_days retention sweep tombstones archived rows, and those rows
 *  carry whatever error_message was last written to them — stale, from an old
 *  failure, nothing to do with why they were deleted. Measured: all 54 ledger
 *  rows with prev_state='archived' were written by that ONE statement, and that
 *  statement has never produced any other prev_state. A customer-configured
 *  retention expiring is not the platform destroying data. Folding it in would
 *  retain 12 rows / 87 GB instead of 2 rows / 1 923 MB — 45× the storage for
 *  zero recovery value — and would have paged 6 times in 24 hours for a policy
 *  working correctly. */
const SYSTEM_DESTROYED = sql`EXISTS (
  SELECT 1 FROM sandbox_deletions d
   WHERE d.sandbox_id = sandboxes.id
     AND COALESCE(d.error_message, '') <> ''
     AND d.prev_state IS DISTINCT FROM 'archived')`;

/** Rows whose objects the exemption is holding past the ordinary 30 days, so
 *  the retained set is countable in one query from anywhere. */
export const HELD_FROM_PURGE = sql`(
  deleted_at IS NOT NULL
  AND deleted_at < NOW() - INTERVAL '30 days'
  AND ${RECOVERABLE} AND ${SYSTEM_DESTROYED})`;

/** The ordinary retention, and the bounded extension. Hardcoded, not knobs: a
 *  tunable here is a tunable that gets set to 0 during an incident. */
export const PURGE_DAYS = 30;
export const PURGE_DAYS_SYSTEM_DESTROYED = 90;

/**
 * Hard-delete sandbox rows past their retention and reap the S3 objects they
 * were the last pointer to. billing_events keeps the per-sandbox usage row
 * independently. Keys are captured in the RETURNING clause because once the row
 * is gone we have no way to find the objects, and S3 reaps nothing on its own.
 *
 * Retention is 30 days, except for a tombstone the PLATFORM wrote on a row that
 * still holds recoverable data (RECOVERABLE / SYSTEM_DESTROYED above) — those
 * get 90, so an incident a customer reports thirty hours later (2026-08-12) is
 * still recoverable when someone gets to it.
 */
export async function purgeSoftDeletedSandboxes(): Promise<{ purged: number; held: number }> {
  const reapedSbxs = await db.execute(sql`
    DELETE FROM ${sandboxes}
     WHERE deleted_at IS NOT NULL
       AND deleted_at < NOW() - (CASE WHEN ${RECOVERABLE} AND ${SYSTEM_DESTROYED}
                                      THEN make_interval(days => ${PURGE_DAYS_SYSTEM_DESTROYED})
                                      ELSE make_interval(days => ${PURGE_DAYS}) END)
     RETURNING id,
               archive_s3_key, archive_s3_bucket,
               backup_s3_key, backup_s3_bucket,
               snap_refs_rootfs_key, snap_refs_mem_key, snap_refs_sidecar_key, snap_refs_bucket
  `);
  if ((reapedSbxs as any[]).length > 100) {
    console.log(`[reconciler] purged ${(reapedSbxs as any[]).length} soft-deleted sandboxes (>${PURGE_DAYS}d)`);
  }
  // The retained set, COUNTED. An exemption nobody can see the size of is how a
  // storage leak starts; this makes it one grep. Bytes are the sandbox's own
  // recorded object sizes, not an estimate.
  const heldRows = await db.execute(sql`
    SELECT count(*)::int AS n,
           COALESCE(SUM(COALESCE(backup_size_bytes, 0) + COALESCE(archived_size_bytes, 0)), 0)::bigint AS bytes
      FROM ${sandboxes} WHERE ${HELD_FROM_PURGE}`);
  const heldN = Number((heldRows as any[])[0]?.n ?? 0);
  if (heldN > 0) {
    const gb = (Number((heldRows as any[])[0]?.bytes ?? 0) / 1e9).toFixed(1);
    console.log(`[reconciler] purge: holding back ${heldN} system-destroyed sandbox(es) past ${PURGE_DAYS}d (${gb} GB) — `
      + `restorable via POST /v1/sandboxes/:id/restore-from-backup until ${PURGE_DAYS_SYSTEM_DESTROYED}d, then purged for good`);
  }
  // Each key travels with the bucket its row says it was written to. The
  // columns were write-only until now: with one bucket that was harmless, with
  // a second region it is the difference between reaping a US archive and
  // trying to delete its key out of the EU bucket (a silent 404, and a leak).
  const s3Objects: S3Ref[] = [];
  for (const r of (reapedSbxs as any[])) {
    if (r.archive_s3_key) s3Objects.push({ key: r.archive_s3_key as string, bucket: (r.archive_s3_bucket as string | null) ?? null });
    if (r.backup_s3_key)  s3Objects.push({ key: r.backup_s3_key  as string, bucket: (r.backup_s3_bucket  as string | null) ?? null });
    // Cross-host fast-resume snap pointers. The MANIFESTS are per-sandbox and
    // orphan immediately when the sandbox row is hard-deleted. The CHUNKS they
    // reference are shared across sandboxes (CAS keyed by content hash), so
    // deleting them here would silently break other sandboxes' snap restores —
    // that's why we only reap the manifests + sidecar. Chunk-level GC is a
    // separate sweeper (refcount walk).
    const snapBucket = (r.snap_refs_bucket as string | null) ?? null;
    if (r.snap_refs_rootfs_key)  s3Objects.push({ key: r.snap_refs_rootfs_key  as string, bucket: snapBucket });
    if (r.snap_refs_mem_key)     s3Objects.push({ key: r.snap_refs_mem_key     as string, bucket: snapBucket });
    if (r.snap_refs_sidecar_key) s3Objects.push({ key: r.snap_refs_sidecar_key as string, bucket: snapBucket });
  }
  if (s3Objects.length) void reapS3Objects(s3Objects);
  return { purged: (reapedSbxs as any[]).length, held: heldN };
}

/**
 * Reap tombstoned Shared Volume data a bounded page at a time.
 *
 * The database tombstone is the source of truth: a CP crash or an S3 outage
 * leaves the row observable and eligible for the next pass. `removeVolumePage`
 * always lists from the isolated prefix again, so partial deletes are safe to
 * retry without persisting an invalidated S3 continuation token.
 */
export async function reapDeletedSharedVolumes(): Promise<void> {
  if (sharedVolumeReapRunning) return;
  sharedVolumeReapRunning = true;
  try {
    const namespaceFingerprint = configuredSharedVolumeFingerprint();
    const candidates = await db.execute(sql`
      SELECT v.id, v.org_id, v.storage_config_fingerprint
        FROM ${volumes} v
       WHERE v.driver = 'object_fuse'
         AND v.deleted_at IS NOT NULL
         AND v.deletion_completed_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM ${volumeAttachments} a
            WHERE a.volume_id = v.id
              AND a.detached_at IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM volume_write_leases w
            WHERE w.volume_id = v.id
              AND w.expires_at > NOW()
         )
       ORDER BY v.deletion_started_at NULLS FIRST, v.deleted_at
       LIMIT ${SHARED_VOLUME_REAP_VOLUMES_PER_PASS}
    `) as Array<{ id: string; org_id: string; storage_config_fingerprint: string | null }>;

    for (const volume of candidates) {
      if (!namespaceFingerprint || volume.storage_config_fingerprint !== namespaceFingerprint) {
        await db.execute(sql`
          UPDATE ${volumes}
             SET deletion_error = 'shared volume storage configuration does not match the volume namespace'
           WHERE id = ${volume.id}
             AND deletion_completed_at IS NULL
        `);
        continue;
      }
      const store = openSharedVolumeStorage(volume.org_id, volume.id);
      if (!store) {
        await db.execute(sql`
          UPDATE ${volumes}
             SET deletion_error = 'shared volume object storage is unavailable'
           WHERE id = ${volume.id}
             AND deletion_completed_at IS NULL
        `);
        continue;
      }
      try {
        // Snapshot generations live beneath the same stable volume namespace.
        // Reap them with data; otherwise a deleted volume leaks immutable
        // objects forever after the FK cascade removes its DB snapshots.
        const result = await store.removeVolumePage(SHARED_VOLUME_REAP_OBJECTS_PER_PAGE);
        if (result.remaining) {
          // Progress is observable via a cleared error while the tombstone
          // remains in state=deleted. A later cycle starts the next page.
          await db.execute(sql`
            UPDATE ${volumes}
               SET deletion_error = NULL
             WHERE id = ${volume.id}
               AND deletion_completed_at IS NULL
          `);
        } else {
          await db.transaction(async (tx) => {
            // Provider deletion is the quota-release point. Keep snapshot rows
            // charged until the volume namespace is confirmed empty, then make
            // the snapshot tombstones and parent completion atomic.
            // DESTROY(shared-volume-parent-reap-snapshots): the owning volume is
            // already user-tombstoned and removeVolumePage just proved its
            // complete provider namespace (live data plus generations) empty.
            await tx.update(volumeSnapshots).set({ state: 'deleted', deletedAt: new Date() }).where(and(
              eq(volumeSnapshots.volumeId, volume.id),
              sql`${volumeSnapshots.deletedAt} IS NULL`,
            ));
            await tx.execute(sql`
              UPDATE ${volumes}
                 SET deletion_completed_at = NOW(), deletion_error = NULL
               WHERE id = ${volume.id}
                 AND deletion_completed_at IS NULL
            `);
          });
          console.log(`[reconciler] reaped shared volume ${volume.id}`);
        }
      } catch {
        // Do not surface provider text: it can disclose endpoint/bucket
        // topology. The stable message is enough for users/operators to see
        // that deletion is pending and will be retried.
        await db.execute(sql`
          UPDATE ${volumes}
             SET deletion_error = 'shared volume object deletion failed; retrying'
           WHERE id = ${volume.id}
             AND deletion_completed_at IS NULL
        `);
      }
    }
    // Direct PUT stages outside the live object before atomic copy. If the CP
    // dies between those steps, remove the orphan after an hour. This scans the
    // one dedicated global staging prefix—not tenant data or snapshots.
    const [anyShared] = await db.select({ id: volumes.id, orgId: volumes.orgId })
      .from(volumes).where(eq(volumes.driver, 'object_fuse')).limit(1);
    if (anyShared) {
      const store = openSharedVolumeStorage(anyShared.orgId, anyShared.id);
      if (store) await store.reapStaleUploads(new Date(Date.now() - SHARED_UPLOAD_STALE_MS));
    }
  } catch (error: any) {
    console.warn(`[reconciler] shared-volume reaper failed: ${error?.message ?? 'unknown error'}`);
  } finally {
    sharedVolumeReapRunning = false;
  }
}

/** Compare DB quota accounting with physical object-store bytes. Positive
 * unexplained drift is repaired conservatively and can trip the global write
 * lock. This runs out-of-band so provider latency cannot stall fleet health. */
export async function reconcileSharedVolumeUsage(): Promise<void> {
  if (sharedVolumeUsageReconcileRunning) return;
  sharedVolumeUsageReconcileRunning = true;
  try {
    const orgRows = await selectSharedVolumeUsageOrgIds();
    const threshold = cfgNumber(K.SHARED_VOLUME_RECONCILE_DRIFT_GIB) * 1024 ** 3;
    for (const { org_id: orgId } of orgRows) {
      try {
        const rows = await db.select().from(volumes).where(and(
          eq(volumes.orgId, orgId), eq(volumes.driver, 'object_fuse'),
          sql`${volumes.deletionCompletedAt} IS NULL`,
        ));
        let actualBytes = 0;
        let capBreach = false;
        const limits = sharedVolumeLimits(orgId);
        for (const volume of rows) {
          const activeWriter = await db.execute(sql`
            SELECT 1
              FROM shared_volume_rw_capabilities c
             WHERE c.volume_id = ${volume.id}
               AND c.state IN ('open', 'closing')
             LIMIT 1
          `) as Array<{ '?column?': number }>;
          // A provider list can race a mounted commit. Never overwrite the
          // ledger's exact delta with a stale projection while the RW epoch is
          // live; the next idle pass repairs any residual drift.
          if (activeWriter.length) continue;
          const store = openSharedVolumeStorage(orgId, volume.id);
          if (!store) throw new Error('shared volume object storage unavailable');
          const [actual, live] = await Promise.all([store.physicalUsage(), store.usage()]);
          actualBytes += actual.sizeBytes;
          if (live.sizeBytes > Math.min(volume.sizeGb, limits.sharedVolumeMaxSizeGiB) * 1024 ** 3) capBreach = true;
          // Repair the authoritative live-prefix projection. Snapshot and
          // staged bytes remain separately accounted by their rows/reservations.
          await db.update(volumes).set({ usageBytes: live.sizeBytes, objectCount: live.objectCount, usageUpdatedAt: new Date() }).where(eq(volumes.id, volume.id));
        }
        const accounted = await db.execute(sql`
          SELECT
            COALESCE((SELECT SUM(usage_bytes) FROM volumes WHERE org_id = ${orgId} AND driver = 'object_fuse' AND deletion_completed_at IS NULL), 0)::bigint
            + COALESCE((SELECT SUM(physical_bytes) FROM volume_snapshots WHERE org_id = ${orgId} AND driver = 'object_fuse' AND deleted_at IS NULL), 0)::bigint
            + COALESCE((SELECT SUM(bytes) FROM shared_volume_quota_reservations
                         WHERE org_id = ${orgId}
                           AND ((durable AND state IN ('active', 'ambiguous'))
                             OR (NOT durable AND state = 'active' AND expires_at > NOW()))), 0)::bigint AS bytes
        `) as Array<{ bytes: string | number }>;
        const accountedBytes = Number(accounted[0]?.bytes ?? 0);
        const driftBytes = actualBytes - accountedBytes;
        await db.insert(sharedVolumeUsageReconciliation).values({ orgId, accountedBytes, actualBytes, driftBytes, checkedAt: new Date(), error: null })
          .onConflictDoUpdate({ target: sharedVolumeUsageReconciliation.orgId, set: { accountedBytes, actualBytes, driftBytes, checkedAt: new Date(), error: null } });
        const aggregateBreach = actualBytes > limits.sharedVolumeMaxTotalGiB * 1024 ** 3;
        if ((driftBytes > threshold || capBreach || aggregateBreach) && !cfgBool(K.SHARED_VOLUME_EMERGENCY_WRITE_LOCK)) {
          await setConfig(K.SHARED_VOLUME_EMERGENCY_WRITE_LOCK, true, 'shared-volume-reconciler');
          await auditRaw({ orgId, action: 'shared_volume.emergency_write_lock', actorType: 'system', resourceType: 'shared_volume_quota', metadata: { accounted_bytes: accountedBytes, actual_bytes: actualBytes, drift_bytes: driftBytes } }, { sync: true });
          console.error(`[reconciler] Shared Volume drift ${driftBytes} bytes for org ${orgId}; emergency write lock enabled`);
        }
      } catch (error: any) {
        await db.insert(sharedVolumeUsageReconciliation).values({ orgId, checkedAt: new Date(), error: 'reconciliation failed' })
          .onConflictDoUpdate({ target: sharedVolumeUsageReconciliation.orgId, set: { checkedAt: new Date(), error: 'reconciliation failed' } });
        console.warn(`[reconciler] Shared Volume usage reconciliation failed for org ${orgId}: ${error?.message ?? error}`);
      }
    }
  } finally {
    sharedVolumeUsageReconcileRunning = false;
  }
}

/** Select a bounded, durable round-robin batch for provider reconciliation.
 * Organizations without a recorded check run first; after each attempted
 * reconciliation updates checked_at, the oldest checked organizations rotate
 * to the front on the next pass. org_id makes equal timestamps deterministic. */
export async function selectSharedVolumeUsageOrgIds(limit = 200): Promise<Array<{ org_id: string }>> {
  return await db.execute(sql`
    SELECT v.org_id
      FROM ${volumes} v
      LEFT JOIN ${sharedVolumeUsageReconciliation} r ON r.org_id = v.org_id
     WHERE v.driver = 'object_fuse' AND v.deletion_completed_at IS NULL
     GROUP BY v.org_id, r.checked_at
     ORDER BY r.checked_at ASC NULLS FIRST, v.org_id ASC
     LIMIT ${limit}
  `) as Array<{ org_id: string }>;
}

/**
 * Converge Shared Volume attachment rows from terminal host commands.
 *
 * The request path can return 202 after its bounded wait, but the command may
 * complete immediately after. Matching the persisted attachment id carried in
 * the host payload makes recovery independent of the original HTTP worker.
 */
export async function reconcileSharedVolumeAttachments(): Promise<void> {
  const revokedOpenings = await revokeOrphanedOpeningSharedVolumeGateways();
  if (revokedOpenings) console.warn(`[reconciler] revoked ${revokedOpenings} terminal zero-operation Shared Volume gateway opening(s)`);
  // Rolling repair for rows written by the pre-replay state machine. Those
  // rows advertised `attached` plus this exact error after a failed start, so
  // neither terminal-command reconciliation nor the pending dispatcher could
  // ever see them. Keep the repair exact, host-fenced, and bounded so unrelated
  // attachment errors and one tenant's large attachment set cannot monopolize
  // the fleet reconciliation cycle.
  const repairedReplay = await repairLegacySharedVolumeReplayAttachments(db);
  const attached = await db.execute(sql`
    UPDATE ${volumeAttachments} a
       SET state = 'attached',
           attached_at = COALESCE(a.attached_at, NOW()),
           updated_at = NOW(),
           error = NULL
      FROM ${hostCommands} c
     WHERE a.id = c.payload->>'attachmentId'
       AND a.operation_command_id = c.id
       AND a.host_id = c.host_id
       AND a.state = 'pending'
       AND a.detached_at IS NULL
       AND c.op = 'volume.shared_attach'
       AND c.status = 'done'
    RETURNING a.id
  `);
  const failedAttach = await db.execute(sql`
    UPDATE ${volumeAttachments} a
       SET state = 'failed',
           error = COALESCE(c.error_message, 'shared attach failed'),
           detached_at = NOW(),
           updated_at = NOW()
      FROM ${hostCommands} c
     WHERE a.id = c.payload->>'attachmentId'
       AND a.operation_command_id = c.id
       AND a.host_id = c.host_id
       AND a.state = 'pending'
       AND a.detached_at IS NULL
       AND c.op = 'volume.shared_attach'
       AND c.status = 'failed'
    RETURNING a.id
  `);
  const detached = await db.execute(sql`
    UPDATE ${volumeAttachments} a
       SET state = 'detached', detached_at = NOW(), updated_at = NOW(), error = NULL
      FROM ${hostCommands} c
     WHERE a.id = c.payload->>'attachmentId'
       AND a.operation_command_id = c.id
       AND a.host_id = c.host_id
       AND a.state = 'detaching'
       AND a.detached_at IS NULL
       AND c.op = 'volume.shared_detach'
       AND c.status = 'done'
    RETURNING a.id
  `);
  const failedDetach = await db.execute(sql`
    UPDATE ${volumeAttachments} a
       SET state = 'attached',
           error = COALESCE(c.error_message, 'shared detach failed'),
           updated_at = NOW()
      FROM ${hostCommands} c
     WHERE a.id = c.payload->>'attachmentId'
       AND a.operation_command_id = c.id
       AND a.host_id = c.host_id
       AND a.state = 'detaching'
       AND a.detached_at IS NULL
       AND c.op = 'volume.shared_detach'
       AND c.status = 'failed'
    RETURNING a.id
  `);
  const total = (attached as any[]).length + (failedAttach as any[]).length + (detached as any[]).length + (failedDetach as any[]).length;
  // Local hot-attach/detach uses the same persisted attachment id. The HTTP
  // request may return 202 before the host completes, so the reconciler must
  // converge both the history row and the legacy Local Volume projection or a
  // late success can leave a mounted disk looking available (and deletable).
  const localTerminal = await db.execute(sql`
    SELECT a.id AS attachment_id,
           a.volume_id,
           a.sandbox_id,
           a.state AS attachment_state,
           c.id AS command_id,
           c.op,
           c.status,
           c.error_message,
           c.result
      FROM ${volumeAttachments} a
      JOIN ${volumes} v ON v.id = a.volume_id AND v.type = 'local'
      JOIN ${hostCommands} c ON c.payload->>'attachmentId' = a.id
                            AND a.operation_command_id = c.id
                            AND a.host_id = c.host_id
     WHERE a.detached_at IS NULL
       AND a.state IN ('pending', 'detaching')
       AND c.op IN ('volume.attach', 'volume.detach')
       AND c.status IN ('done', 'failed')
     ORDER BY c.finished_at ASC
     LIMIT 200
  `) as Array<{
    attachment_id: string;
    volume_id: string;
    sandbox_id: string;
    attachment_state: string;
    command_id: string;
    op: string;
    status: string;
    error_message: string | null;
    result: Record<string, unknown> | null;
  }>;
  for (const row of localTerminal) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM ${volumes} WHERE id = ${row.volume_id} FOR UPDATE`);
      const locked = await tx.select({
        state: volumeAttachments.state,
        operationCommandId: volumeAttachments.operationCommandId,
      }).from(volumeAttachments).where(eq(volumeAttachments.id, row.attachment_id)).for('update');
      if (locked[0]?.state !== row.attachment_state || locked[0]?.operationCommandId !== row.command_id) return;
      if (row.op === 'volume.attach' && row.attachment_state === 'pending') {
        if (row.status === 'done') {
          await tx.update(volumes).set({
            state: 'attached',
            attachedTo: row.sandbox_id,
            attachedDevicePath: typeof row.result?.device_path === 'string' ? row.result.device_path : null,
            attachedAt: new Date(),
          }).where(and(eq(volumes.id, row.volume_id), eq(volumes.state, 'attaching'), eq(volumes.attachedTo, row.sandbox_id)));
          await tx.update(volumeAttachments).set({ state: 'attached', attachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.operationCommandId, row.command_id), eq(volumeAttachments.state, 'pending')));
        } else {
          await tx.update(volumes).set({ state: 'available', attachedTo: null, attachedDevicePath: null, attachedAt: null }).where(and(eq(volumes.id, row.volume_id), eq(volumes.state, 'attaching'), eq(volumes.attachedTo, row.sandbox_id)));
          await tx.update(volumeAttachments).set({ state: 'failed', error: row.error_message ?? 'local attach failed', detachedAt: new Date(), updatedAt: new Date() }).where(and(eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.operationCommandId, row.command_id), eq(volumeAttachments.state, 'pending')));
        }
      } else if (row.op === 'volume.detach' && row.attachment_state === 'detaching') {
        if (row.status === 'done') {
          await tx.update(volumes).set({ state: 'available', attachedTo: null, attachedDevicePath: null, attachedAt: null }).where(and(eq(volumes.id, row.volume_id), eq(volumes.state, 'detaching'), eq(volumes.attachedTo, row.sandbox_id)));
          await tx.update(volumeAttachments).set({ state: 'detached', detachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.operationCommandId, row.command_id), eq(volumeAttachments.state, 'detaching')));
        } else {
          await tx.update(volumes).set({ state: 'attached' }).where(and(eq(volumes.id, row.volume_id), eq(volumes.state, 'detaching'), eq(volumes.attachedTo, row.sandbox_id)));
          await tx.update(volumeAttachments).set({ state: 'attached', error: row.error_message ?? 'local detach failed', updatedAt: new Date() }).where(and(eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.operationCommandId, row.command_id), eq(volumeAttachments.state, 'detaching')));
        }
      }
    });
  }
  const reconciledTotal = total + localTerminal.length + repairedReplay.length;
  if (reconciledTotal) console.log(`[reconciler] reconciled ${reconciledTotal} volume attachment(s)`);

  // A lifecycle completion is only the fast handoff. CP restarts, command
  // completion retries and a host move can all leave a valid desired row with
  // no command. Dispatch a bounded batch every cycle; row locks plus host-local
  // unfinished-command dedupe keep this idempotent across blue/green overlap.
  const dispatched = await dispatchPendingSharedVolumeAttachments();
  if (dispatched) console.log(`[reconciler] dispatched ${dispatched} pending shared-volume attachment(s)`);
}

/** Permit only completion evidence the CP understands. Host command results
 * are otherwise an untrusted boundary and must never be copied into durable
 * rows or audit metadata. */
export function safeJuicefsCompletionResult(row: {
  kind: string; org_id?: string; volume_id: string | null; target_volume_id: string | null;
  attachment_id: string | null; snapshot_id: string | null; git_workspace_id?: string | null; git_project_id?: string | null; result: Record<string, unknown> | null;
  payload?: Record<string, unknown> | null;
  expected?: Record<string, unknown> | null;
  commandOp?: string;
}): Record<string, unknown> | null {
  const r = row.result ?? {};
  const p = row.expected ?? row.payload ?? {};
  const nonNegativeInt = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const expectedNumber = (field: string) => p[field] ?? (field === 'quotaBytes' && nonNegativeInt(p.sizeGb) ? (p.sizeGb as number) * 1024 ** 3 : undefined);
  const expectedInt = (field: string, value: unknown) => nonNegativeInt(value) && (expectedNumber(field) === undefined || expectedNumber(field) === value);
  const generationMatches = (value: unknown) => p.volumeGeneration === undefined || String(value) === String(p.volumeGeneration);
  // Restore is deliberately a two-stage parent operation. Its first host
  // receipt creates the *target* `/live` quota, while the parent operation
  // still identifies the immutable source volume/snapshot. Never accept that
  // stage through the ordinary source-volume predicate: a status replay after
  // a lost create response must prove the target ID, target generation and
  // target hard-quota readback before it may advance to clone.
  const restoreTargetInt = (field: 'targetQuotaBytes' | 'targetInodeQuota' | 'targetGeneration', value: unknown) =>
    nonNegativeInt(value) && nonNegativeInt(p[field]) && value === p[field];
  // A volume generation alone cannot distinguish a delayed detach/quiesce
  // receipt from a later desired export of the same attachment. Every
  // attachment lifecycle completion therefore proves its positive epoch too.
  const attachmentEpochMatches = (value: unknown) => Number.isSafeInteger(p.attachEpoch)
    && (p.attachEpoch as number) > 0 && value === p.attachEpoch;
  const hash = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{40,64}$/i.test(value);
  const gitIdentity = () => r.workspaceId === row.git_workspace_id && r.projectId === row.git_project_id && r.workspaceId === p.workspaceId && r.projectId === p.projectId;
  if (row.kind === 'create' && row.payload?.cancelUnmaterialized === true) return safeUnmaterializedCreateResult(row);
  if (row.kind === 'create' && r.volumeId === row.volume_id && expectedInt('quotaBytes', r.quotaBytes) && expectedInt('inodeQuota', r.inodeQuota) && generationMatches(r.volumeGeneration)) return { volumeId: r.volumeId, quotaBytes: r.quotaBytes, inodeQuota: r.inodeQuota, volumeGeneration: r.volumeGeneration as number };
  if (row.kind === 'resize' && r.volumeId === row.volume_id && expectedInt('quotaBytes', r.quotaBytes) && expectedInt('inodeQuota', r.inodeQuota) && generationMatches(r.volumeGeneration)) return { volumeId: r.volumeId, quotaBytes: r.quotaBytes, inodeQuota: r.inodeQuota, volumeGeneration: r.volumeGeneration as number };
  if (row.kind === 'restore' && row.commandOp === 'volume.juicefs_create'
    && r.volumeId === row.target_volume_id
    && restoreTargetInt('targetQuotaBytes', r.quotaBytes)
    && restoreTargetInt('targetInodeQuota', r.inodeQuota)
    && restoreTargetInt('targetGeneration', r.volumeGeneration)) {
    return { volumeId: r.volumeId, quotaBytes: r.quotaBytes, inodeQuota: r.inodeQuota, volumeGeneration: r.volumeGeneration as number };
  }
  if (row.kind === 'attach' && (row.commandOp === 'volume.juicefs_root_recovery_attach' || row.commandOp === 'volume.juicefs_recovery_attach')
    && r.attachmentId === row.attachment_id && r.volumeId === row.volume_id && r.organizationId === row.org_id
    && r.guestVerified === true && r.recoveryAttached === true
    && r.incidentId === p.quotaRepairIncidentId && r.quotaRepairLeaseId === p.quotaRepairLeaseId
    && generationMatches(r.volumeGeneration) && attachmentEpochMatches(r.attachEpoch)) {
    return { attachmentId: r.attachmentId, volumeId: r.volumeId, attachEpoch: r.attachEpoch, guestVerified: true, recoveryAttached: true };
  }
  if (row.kind === 'attach' && row.commandOp !== 'volume.juicefs_root_recovery_attach' && row.commandOp !== 'volume.juicefs_recovery_attach'
    && r.attachmentId === row.attachment_id && r.volumeId === row.volume_id && r.guestVerified === true
    && generationMatches(r.volumeGeneration) && attachmentEpochMatches(r.attachEpoch)) {
    return { attachmentId: r.attachmentId, volumeId: r.volumeId, attachEpoch: r.attachEpoch, guestVerified: true };
  }
  if (row.kind === 'detach' && r.attachmentId === row.attachment_id && r.volumeId === row.volume_id && r.detached === true && generationMatches(r.volumeGeneration) && attachmentEpochMatches(r.attachEpoch)) return { attachmentId: r.attachmentId, volumeId: r.volumeId, attachEpoch: r.attachEpoch, detached: true };
  // Checkpoint writer fencing is intentionally not the emergency quiesce
  // protocol.  It freezes the still-mounted guest filesystem and turns only
  // the host bind export read-only; no attachment state or desired epoch is
  // consumed.  The lease is repeated in both stages so a delayed receipt
  // cannot thaw a later checkpoint's writer.
  const checkpointLeaseMatches = (value: unknown) => typeof p.checkpointLeaseId === 'string'
    && p.checkpointLeaseId.length > 0 && value === p.checkpointLeaseId;
  const checkpointV2 = p.checkpointProtocolVersion === 2 || row.payload?.checkpointProtocolVersion === 2;
  const v2Result = checkpointV2 ? { checkpointProtocolVersion: 2 } : {};
  if (row.kind === 'quiesce' && row.commandOp === 'volume.juicefs_checkpoint_quiesce'
    && r.attachmentId === row.attachment_id && r.volumeId === row.volume_id
    && r.quiesced === true && checkpointLeaseMatches(r.checkpointLeaseId)
    && (!checkpointV2 || (r.checkpointProtocolVersion === 2 && validJuicefsCheckpointDrain(r.checkpointDrain, p.checkpointLeaseId)))
    && generationMatches(r.volumeGeneration) && attachmentEpochMatches(r.attachEpoch)) {
    const d = r.checkpointDrain as Record<string, unknown>;
    return { attachmentId: r.attachmentId, volumeId: r.volumeId, attachEpoch: r.attachEpoch, checkpointLeaseId: r.checkpointLeaseId, quiesced: true,
      ...v2Result, ...(checkpointV2 ? { checkpointDrain: { protocolVersion: 2, runtimeAbi: d.runtimeAbi,
        clientGeneration: d.clientGeneration, rootGeneration: d.rootGeneration, checkpointLeaseId: d.checkpointLeaseId,
        nonce: d.nonce, sealed: true, drained: true } } : {}) };
  }
  if (row.kind === 'quiesce' && row.commandOp === 'volume.juicefs_checkpoint_resume'
    && r.attachmentId === row.attachment_id && r.volumeId === row.volume_id
    && r.resumed === true && checkpointLeaseMatches(r.checkpointLeaseId)
    && (!checkpointV2 || r.checkpointProtocolVersion === 2)
    && ((p.checkpointDeletedAttachment !== true && row.payload?.checkpointDeletedAttachment !== true) || r.attachmentAbsent === true)
    && ((p.retainedCheckpointCancellation !== true && row.payload?.retainedCheckpointCancellation !== true)
      || (r.checkpointCancelled === true && r.guestTransportAbsent === true))
    && generationMatches(r.volumeGeneration) && attachmentEpochMatches(r.attachEpoch)) {
    return { attachmentId: r.attachmentId, volumeId: r.volumeId, attachEpoch: r.attachEpoch, checkpointLeaseId: r.checkpointLeaseId, resumed: true, ...v2Result,
      ...(r.attachmentAbsent === true ? { attachmentAbsent: true } : {}),
      ...(r.checkpointCancelled === true ? { checkpointCancelled: true, guestTransportAbsent: true } : {}) };
  }
  if (row.kind === 'quiesce' && !['volume.juicefs_checkpoint_quiesce', 'volume.juicefs_checkpoint_resume'].includes(row.commandOp ?? '')
    && r.attachmentId === row.attachment_id && r.volumeId === row.volume_id && r.detached === true && r.quiesced === true && generationMatches(r.volumeGeneration) && attachmentEpochMatches(r.attachEpoch)) return { attachmentId: r.attachmentId, volumeId: r.volumeId, attachEpoch: r.attachEpoch, detached: true, quiesced: true };
  if (row.kind === 'checkpoint' && r.volumeId === row.volume_id && r.snapshotId === row.snapshot_id && r.published === true
    && (!checkpointV2 || (r.checkpointProtocolVersion === 2 && typeof row.payload?.checkpointLeaseId === 'string'
      && row.payload.checkpointLeaseId.length > 0 && r.checkpointLeaseId === row.payload.checkpointLeaseId))
    && nonNegativeInt(r.sourceGeneration) && r.sourceGeneration === p.sourceGeneration && nonNegativeInt(r.logicalBytes) && nonNegativeInt(r.inodes) && generationMatches(r.volumeGeneration)) return { volumeId: r.volumeId, snapshotId: r.snapshotId, sourceGeneration: r.sourceGeneration, logicalBytes: r.logicalBytes, inodes: r.inodes, published: true, ...v2Result };
  if (row.kind === 'snapshot_delete' && r.volumeId === row.volume_id && r.snapshotId === row.snapshot_id && r.deleted === true && generationMatches(r.volumeGeneration)) return { volumeId: r.volumeId, snapshotId: r.snapshotId, deleted: true };
  if (row.kind === 'delete' && r.volumeId === row.volume_id && r.deleted === true && generationMatches(r.volumeGeneration)) return { volumeId: r.volumeId, deleted: true };
  if (row.kind === 'usage' && r.volumeId === row.volume_id && nonNegativeInt(r.logicalBytes) && nonNegativeInt(r.inodes) && nonNegativeInt(r.quotaBytes) && nonNegativeInt(r.inodeQuota) && generationMatches(r.volumeGeneration)) return { logicalBytes: r.logicalBytes, inodes: r.inodes, quotaBytes: r.quotaBytes, inodeQuota: r.inodeQuota };
  if (row.commandOp === 'volume.juicefs_root_recovery_conservative_init'
    && row.kind === 'quota_repair' && r.resourceId === row.volume_id
    && r.incidentId === p.quotaRepairIncidentId && r.quotaRepairLeaseId === p.quotaRepairLeaseId
    && r.initialized === true) {
    return { resourceId: r.resourceId, incidentId: r.incidentId, quotaRepairLeaseId: r.quotaRepairLeaseId, initialized: true };
  }
  if (row.kind === 'quota_repair'
    && r.volumeId === row.volume_id && r.organizationId === row.org_id
    && expectedInt('quotaBytes', r.quotaBytes) && expectedInt('inodeQuota', r.inodeQuota)
    && generationMatches(r.volumeGeneration)
    && r.repaired === true && nonNegativeInt(r.logicalBytes) && nonNegativeInt(r.logicalInodes)
    && r.quotaRepairLeaseId === p.quotaRepairLeaseId
    && r.quotaRepairIncidentId === p.quotaRepairIncidentId
    && String(r.agentGeneration) === String(p.agentGeneration)
    && String(r.previousRootGeneration) === String(p.previousRootGeneration)
    && String(r.rootGeneration) === String(p.rootGeneration)
    && (row.commandOp !== 'volume.juicefs_quota_repair_ack' || r.acknowledged === true)) {
    return {
      volumeId: r.volumeId, organizationId: r.organizationId, volumeGeneration: r.volumeGeneration,
      quotaBytes: r.quotaBytes, inodeQuota: r.inodeQuota, logicalBytes: r.logicalBytes, logicalInodes: r.logicalInodes,
      repaired: true, acknowledged: r.acknowledged === true,
      quotaRepairLeaseId: r.quotaRepairLeaseId, quotaRepairIncidentId: r.quotaRepairIncidentId,
      agentGeneration: r.agentGeneration, previousRootGeneration: r.previousRootGeneration, rootGeneration: r.rootGeneration,
    };
  }
  if (row.kind === 'root_recovery_ack'
    && r.attachmentId === row.attachment_id && r.volumeId === row.volume_id
    && generationMatches(r.volumeGeneration) && r.acknowledged === true
    && r.oldAttachEpoch === p.oldAttachEpoch && r.newAttachEpoch === p.newAttachEpoch
    && String(r.incidentId) === String(p.incidentId)
    && String(r.previousRootGeneration) === String(p.previousRootGeneration)
    && String(r.rootGeneration) === String(p.rootGeneration)) {
    return {
      attachmentId: r.attachmentId, volumeId: r.volumeId, volumeGeneration: r.volumeGeneration,
      oldAttachEpoch: r.oldAttachEpoch, newAttachEpoch: r.newAttachEpoch, acknowledged: true,
      incidentId: r.incidentId, previousRootGeneration: r.previousRootGeneration, rootGeneration: r.rootGeneration,
    };
  }
	if (row.kind === 'runtime_recovery_probe' && row.commandOp === 'volume.juicefs_runtime_recover_probe'
		&& r.operationId === p.operationId && typeof r.incidentId === 'string' && typeof r.previousRootGeneration === 'string'
		&& typeof r.rootGeneration === 'string' && typeof r.agentGeneration === 'string'
		&& typeof r.currentRootGeneration === 'string' && typeof r.currentClientGeneration === 'string'
		&& r.clientGeneration === r.currentClientGeneration && typeof r.filesystemUuid === 'string'
		&& r.runtimeAbi === 'platinum-juicefs-control-v1') {
		return { operationId: r.operationId, incidentId: r.incidentId, previousRootGeneration: r.previousRootGeneration, rootGeneration: r.rootGeneration, agentGeneration: r.agentGeneration,
			currentRootGeneration: r.currentRootGeneration, currentClientGeneration: r.currentClientGeneration,
			clientGeneration: r.clientGeneration, filesystemUuid: r.filesystemUuid, runtimeAbi: r.runtimeAbi };
	}
	if (row.kind === 'runtime_recovery_abort' && row.commandOp === 'volume.juicefs_runtime_recover_abort'
		&& r.operationId === p.operationId && r.aborted === true && Object.entries(p).every(([key, value]) => r[key] === value)) return { ...p, aborted: true };
  if (row.kind === 'restore' && r.sourceVolumeId === row.volume_id && r.targetVolumeId === row.target_volume_id && r.snapshotId === row.snapshot_id && r.verified === true && nonNegativeInt(r.targetGeneration) && r.targetGeneration === p.volumeGeneration) return { sourceVolumeId: r.sourceVolumeId, targetVolumeId: r.targetVolumeId, snapshotId: r.snapshotId, targetGeneration: r.targetGeneration, verified: true };
  if (row.kind === 'bootstrap' && typeof r.filesystemUuid === 'string' && /^[0-9a-f-]{8,128}$/i.test(r.filesystemUuid)
    && typeof r.bootstrapConfigFingerprint === 'string' && /^[0-9a-f]{64}$/.test(r.bootstrapConfigFingerprint)
    && typeof r.configFingerprint === 'string' && /^[0-9a-f]{64}$/.test(r.configFingerprint)
    && typeof r.storageIdentityHash === 'string' && /^[0-9a-f]{64}$/.test(r.storageIdentityHash)) {
    return {
      filesystemUuid: r.filesystemUuid.toLowerCase(), bootstrapConfigFingerprint: r.bootstrapConfigFingerprint,
      configFingerprint: r.configFingerprint, storageIdentityHash: r.storageIdentityHash,
    };
  }
  if (row.kind === 'git_workspace_create' && gitIdentity() && r.volumeId === row.volume_id && r.sandboxId === p.sandboxId && r.branch === p.branch && (r.baseCommit === null || r.baseCommit === undefined || hash(r.baseCommit)) && (r.headCommit === '' || r.headCommit === undefined || hash(r.headCommit))) return { workspaceId: r.workspaceId, projectId: r.projectId, volumeId: r.volumeId, sandboxId: r.sandboxId, branch: r.branch, baseCommit: r.baseCommit ?? null, headCommit: r.headCommit ?? null };
  if (row.kind === 'git_checkpoint' && gitIdentity() && r.checkpointId === p.checkpointId && r.conflicted === true) return { workspaceId: r.workspaceId, projectId: r.projectId, checkpointId: r.checkpointId, conflicted: true };
  if (row.kind === 'git_checkpoint' && gitIdentity() && r.checkpointId === p.checkpointId && r.branch === p.branch && hash(r.commit) && hash(r.tree)) return { workspaceId: r.workspaceId, projectId: r.projectId, checkpointId: r.checkpointId, branch: r.branch, commit: r.commit, tree: r.tree };
  if (row.kind === 'git_restore' && gitIdentity() && r.checkpointId === p.checkpointId && r.conflicted === true) return { workspaceId: r.workspaceId, projectId: r.projectId, checkpointId: r.checkpointId, conflicted: true };
  if (row.kind === 'git_restore' && gitIdentity() && r.checkpointId === p.checkpointId && r.branch === p.branch && r.restored === true && hash(r.commit) && hash(r.tree)) return { workspaceId: r.workspaceId, projectId: r.projectId, checkpointId: r.checkpointId, branch: r.branch, commit: r.commit, tree: r.tree, restored: true };
  if (row.kind === 'git_workspace_delete' && gitIdentity() && p.purge === true && r.deleted === true) return { workspaceId: r.workspaceId, projectId: r.projectId, deleted: true };
  if (row.kind === 'git_workspace_delete' && gitIdentity() && (p.purge === false || p.purge === undefined) && r.retained === true) return { workspaceId: r.workspaceId, projectId: r.projectId, retained: true };
  if (row.kind === 'git_project_usage' && r.projectId === row.git_project_id && r.projectId === p.projectId
    && expectedInt('projectQuotaBytes', r.projectQuotaBytes) && expectedInt('projectInodeQuota', r.projectInodeQuota)
    && nonNegativeInt(r.projectLogicalBytes) && nonNegativeInt(r.projectLogicalInodes)) {
    return {
      projectId: r.projectId, projectLogicalBytes: r.projectLogicalBytes, projectLogicalInodes: r.projectLogicalInodes,
      projectQuotaBytes: r.projectQuotaBytes, projectInodeQuota: r.projectInodeQuota,
    };
  }
  if (row.commandOp === 'volume.juicefs_root_recovery_conservative_init'
    && row.kind === 'git_project_quota_repair' && r.resourceId === row.git_project_id
    && r.incidentId === p.quotaRepairIncidentId && r.quotaRepairLeaseId === p.quotaRepairLeaseId
    && r.initialized === true) {
    return { resourceId: r.resourceId, incidentId: r.incidentId, quotaRepairLeaseId: r.quotaRepairLeaseId, initialized: true };
  }
  if (row.kind === 'git_project_quota_repair' && r.projectId === row.git_project_id && r.organizationId === row.org_id
    && r.projectId === p.projectId && expectedInt('projectQuotaBytes', r.projectQuotaBytes)
    && expectedInt('projectInodeQuota', r.projectInodeQuota) && nonNegativeInt(r.projectLogicalBytes)
    && nonNegativeInt(r.projectLogicalInodes) && r.repaired === true
    && r.quotaRepairIncidentId === p.quotaRepairIncidentId && r.quotaRepairLeaseId === p.quotaRepairLeaseId
    && (row.commandOp !== 'volume.juicefs_git_project_quota_repair_ack' || r.acknowledged === true)) {
    return {
      projectId: r.projectId, organizationId: r.organizationId,
      projectQuotaBytes: r.projectQuotaBytes, projectInodeQuota: r.projectInodeQuota,
      projectLogicalBytes: r.projectLogicalBytes, projectLogicalInodes: r.projectLogicalInodes,
      repaired: true, acknowledged: r.acknowledged === true,
      quotaRepairIncidentId: r.quotaRepairIncidentId, quotaRepairLeaseId: r.quotaRepairLeaseId,
    };
  }
  if (row.kind === 'git_project_delete' && r.projectId === row.git_project_id && r.projectId === p.projectId
    && r.deleted === true && r.quotaReleased === true) {
    return { projectId: r.projectId, deleted: true, quotaReleased: true };
  }
  if (row.kind === 'git_merge' && r.projectId === row.git_project_id && r.projectId === p.projectId && r.mergeId === p.mergeId && r.sourceBranch === p.sourceBranch && r.targetBranch === p.targetBranch && r.conflicted === true) return { projectId: r.projectId, mergeId: r.mergeId, sourceBranch: r.sourceBranch, targetBranch: r.targetBranch, conflicted: true };
  if (row.kind === 'git_merge' && r.projectId === row.git_project_id && r.projectId === p.projectId && r.mergeId === p.mergeId && r.sourceBranch === p.sourceBranch && r.targetBranch === p.targetBranch && r.merged === true && hash(r.commit) && hash(r.tree)) return { projectId: r.projectId, mergeId: r.mergeId, sourceBranch: r.sourceBranch, targetBranch: r.targetBranch, commit: r.commit, tree: r.tree, merged: true };
  return null;
}

type JuicefsCompletionEvidence = {
  done: boolean;
  ambiguous: boolean;
  manualRequired: boolean;
  manualResolution: 'bootstrap_identity' | 'attachment_transport' | 'namespace_mutation' | 'git_workspace' | 'usage_evidence' | null;
  result: Record<string, unknown> | null;
  commandOp: string;
};

const juicefsManualResolution = new Set([
  'bootstrap_identity', 'attachment_transport', 'namespace_mutation',
  'git_workspace', 'usage_evidence',
] as const);

const juicefsReceiptCommandOps = new Set([
  'volume.juicefs_bootstrap', 'volume.juicefs_create', 'volume.juicefs_resize',
  'volume.juicefs_attach', 'volume.juicefs_detach', 'volume.juicefs_quiesce',
  'volume.juicefs_root_recovery_attach',
  'volume.juicefs_recovery_attach',
  'volume.juicefs_checkpoint_quiesce', 'volume.juicefs_checkpoint_resume',
  'volume.juicefs_quota_repair', 'volume.juicefs_quota_repair_ack',
  'volume.juicefs_root_recovery_conservative_init',
  'volume.juicefs_root_recovery_ack',
	'volume.juicefs_runtime_recover_probe', 'volume.juicefs_runtime_recover_abort',
  'volume.juicefs_delete', 'volume.juicefs_usage', 'volume.juicefs_snapshot',
  'volume.juicefs_snapshot_delete', 'volume.juicefs_restore',
  'volume.juicefs_git_workspace_create', 'volume.juicefs_git_checkpoint',
  'volume.juicefs_git_restore', 'volume.juicefs_git_workspace_delete',
  'volume.juicefs_git_merge', 'volume.juicefs_git_project_usage', 'volume.juicefs_git_project_delete',
  'volume.juicefs_git_project_quota_repair', 'volume.juicefs_git_project_quota_repair_ack',
]);

/** A status command is a read-only receipt lookup, never a second destructive
 * lifecycle attempt. Its outer envelope is fenced to the operation id/kind;
 * only its small nested per-kind result reaches the existing validator. */
/** Apply ONE usage reading to its volume, under the fence that admitted it.
 *
 * Extracted so the per-volume path and the batched path cannot drift: the
 * fence, the drift arithmetic, the public `usage_reconciled_at` stamp and the
 * billing-evidence record are all one implementation. Returns false when the
 * fenced update matched nothing, meaning the volume moved on under the sample;
 * the caller decides what to report. The operation's own claim is released
 * either way, and never a newer operation's.
 */
async function applyJuicefsUsageSample(
  tx: any,
  row: { id: string; org_id: string; volume_id: string | null; expected: Record<string, unknown> | null; command_finished_at: string | number | Date | null },
  sample: { logicalBytes: number; inodes: number; quotaBytes: number; inodeQuota: number },
  finish: (state: 'succeeded' | 'failed', error: string | null, result: Record<string, unknown> | null) => Promise<void>,
): Promise<boolean> {
  const { logicalBytes, inodes, quotaBytes, inodeQuota } = sample;
  if (!row.volume_id) return false;
      const [prior] = await tx.select({
        orgId: volumes.orgId, generation: volumes.generation, usageBytes: volumes.usageBytes,
        usageInodes: volumes.usageInodes, sizeGb: volumes.sizeGb, inodeQuota: volumes.inodeQuota,
        juicefsUsageOperationId: volumes.juicefsUsageOperationId,
      }).from(volumes).where(eq(volumes.id, row.volume_id)).limit(1).for('update');
      const declaredQuotaBytes = Number(prior?.sizeGb ?? 0) * 1024 ** 3;
      const declaredQuotaInodes = Number(prior?.inodeQuota ?? 0);
      const usageDriftBytes = logicalBytes - Number(prior?.usageBytes ?? 0);
      const usageDriftInodes = inodes - Number(prior?.usageInodes ?? 0);
      const quotaDriftBytes = quotaBytes - declaredQuotaBytes;
      const quotaDriftInodes = inodeQuota - declaredQuotaInodes;
      // Do not overwrite the declared inode policy from a host sample.
      // Usage-sample delta and hard-quota drift are intentionally separate:
      // a full cache/object store says nothing about either dimension.
      const expectedGeneration = Number(row.expected?.volumeGeneration);
      const applied = await tx.update(volumes).set({
        usageBytes: logicalBytes, usageInodes: inodes,
        usageDriftBytes,
        usageDriftInodes,
        quotaDriftBytes,
        quotaDriftInodes,
        usageReconciledAt: new Date(), usageUpdatedAt: new Date(), juicefsUsageOperationId: null,
      })
        .where(and(
          eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'),
          eq(volumes.juicefsUsageOperationId, row.id),
          eq(volumes.generation, expectedGeneration),
          eq(volumes.sizeGb, declaredQuotaBytes / (1024 ** 3)),
          eq(volumes.inodeQuota, declaredQuotaInodes),
        )).returning({ id: volumes.id });
      if (!applied.length) {
        // This may be an out-of-order status/resize completion. Clear only
        // this exact fence so the next bounded reconcile can measure the
        // current live generation; never clear a newer operation's claim.
        await tx.update(volumes).set({ juicefsUsageOperationId: null })
          .where(and(
            eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'),
            eq(volumes.juicefsUsageOperationId, row.id),
          ));
        return false;
      }
      // This is strictly observe-only and has its own default-off gate.
      // A sample can only use the already-validated quota/status result,
      // current declared limits, and ready metadata-clone evidence.
      await recordVerifiedJuicefsUsageEvidence(tx, {
        orgId: prior?.orgId ?? row.org_id,
        volumeId: row.volume_id,
        sourceOperationId: row.id,
        volumeGeneration: Number(prior?.generation ?? 0),
        observedAt: row.command_finished_at ? new Date(row.command_finished_at) : new Date(),
        liveLogicalBytes: logicalBytes,
        liveLogicalInodes: inodes,
        declaredQuotaBytes,
        declaredQuotaInodes,
        usageDriftBytes,
        usageDriftInodes,
        quotaDriftBytes,
        quotaDriftInodes,
      });
      await finish('succeeded', null, { logicalBytes, inodes, quotaBytes, inodeQuota });
      return true;
}

/** One entry of a batch result, validated for THIS operation row.
 *
 * The entry is located by operation id AND volume id together: a result that
 * paired one row's operation with another's volume would otherwise write a
 * sibling's reading onto this volume. Returns null for anything that is not a
 * usable reading -- a failed or skipped verdict, a missing entry, a generation
 * that moved, or a number that is not a safe non-negative integer. */
export function safeJuicefsUsageBatchEntry(
  result: Record<string, unknown> | null,
  row: { id: string; volume_id: string | null; expected: Record<string, unknown> | null },
): { logicalBytes: number; inodes: number; quotaBytes: number; inodeQuota: number } | null {
  const entries = Array.isArray(result?.entries) ? result.entries : null;
  if (!entries || !row.volume_id) return null;
  const match = entries.find((candidate): candidate is Record<string, unknown> =>
    !!candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    && (candidate as Record<string, unknown>).operationId === row.id
    && (candidate as Record<string, unknown>).volumeId === row.volume_id);
  if (!match || match.status !== 'sampled') return null;
  // The generation the batch was built against must still be the one this row
  // was admitted for, or the reading describes a volume that has since moved.
  const expectedGeneration = String((row.expected as Record<string, unknown> | null)?.volumeGeneration ?? '');
  if (expectedGeneration && String(match.volumeGeneration ?? '') !== expectedGeneration) return null;
  // `typeof` first, deliberately: Number(null) and Number('') are both 0, and a
  // host that simply omitted a field would otherwise be recorded as a volume
  // that had emptied itself -- a reading, and a wrong one, rather than a gap.
  const fields = ['logicalBytes', 'inodes', 'quotaBytes', 'inodeQuota'];
  if (!fields.every((field) => typeof match[field] === 'number')) return null;
  const numbers = fields.map((field) => match[field] as number);
  if (!numbers.every((value) => Number.isSafeInteger(value) && value >= 0)) return null;
  const [logicalBytes, inodes, quotaBytes, inodeQuota] = numbers;
  return { logicalBytes, inodes, quotaBytes, inodeQuota };
}

export function juicefsCompletionEvidence(row: {
  id: string; kind: string; org_id: string; volume_id: string | null;
  target_volume_id: string | null; attachment_id: string | null; snapshot_id: string | null;
  git_workspace_id?: string | null; git_project_id?: string | null;
  expected: Record<string, unknown> | null; payload?: Record<string, unknown> | null; command_op: string; command_status: string;
  result: Record<string, unknown> | null; error_message?: string | null;
}): JuicefsCompletionEvidence {
  if (row.command_op !== 'volume.juicefs_status') {
    // Older control planes represented an expired visibility lease as failed.
    // That is queue evidence only: the agent may already have detached or
    // cloned. Keep it ambiguous even while rolling between CP versions.
    const expiredLease = row.command_status === 'failed'
      && row.error_message?.includes('[reconcile: in_progress past visibility_timeout, host-agent crash?]');
    return { done: row.command_status === 'done', ambiguous: Boolean(expiredLease) || (row.command_status !== 'done' && row.command_status !== 'failed'), manualRequired: false, manualResolution: null, result: row.result, commandOp: row.command_op };
  }
  const receipt = row.result ?? {};
  // A staged restore has a stable public parent operation, but distinct host
  // receipts for its create and clone phases.  The host validates receipt
  // identity strictly, so status must query/accept the exact stage identity.
  const expectedHostOperationId = typeof row.payload?.operationId === 'string'
    ? row.payload.operationId : row.id;
  // Runtime probe/abort receipts live in their own host journals so a status
  // lookup cannot reconstruct or reissue the abort.  Those journal readers
  // return their already-redacted result directly (rather than the legacy
  // juicefsOperationReceipt envelope).  Keep the same-operation fence here;
  // safeJuicefsCompletionResult below still validates the full immutable
  // abort payload before this evidence can terminalize the CP operation.
  if ((row.kind === 'runtime_recovery_probe' || row.kind === 'runtime_recovery_abort')
    && row.command_status === 'done' && receipt.operationId === expectedHostOperationId) {
    return { done: true, ambiguous: false, manualRequired: false, manualResolution: null,
      result: receipt, commandOp: row.kind === 'runtime_recovery_probe'
        ? 'volume.juicefs_runtime_recover_probe' : 'volume.juicefs_runtime_recover_abort' };
  }
  // The restore parent intentionally runs a `create` receipt followed by a
  // `restore` receipt.  Every other parent maps one-to-one to a host kind.
  const expectedReceiptKind = receipt.commandOp === 'volume.juicefs_root_recovery_conservative_init'
    ? 'root_recovery_conservative_init'
    : receipt.commandOp === 'volume.juicefs_root_recovery_attach'
      ? 'root_recovery_attach'
      : receipt.commandOp === 'volume.juicefs_recovery_attach'
        ? 'recovery_attach'
    : receipt.commandOp === 'volume.juicefs_checkpoint_quiesce'
      ? 'checkpoint_quiesce'
      : receipt.commandOp === 'volume.juicefs_checkpoint_resume'
        ? 'checkpoint_resume'
    : row.kind === 'restore' && receipt.commandOp === 'volume.juicefs_create'
      ? 'create' : row.kind;
  if (row.command_status !== 'done'
    || receipt.operationId !== expectedHostOperationId || receipt.kind !== expectedReceiptKind
    || typeof receipt.state !== 'string') {
    return { done: false, ambiguous: true, manualRequired: false, manualResolution: null, result: null, commandOp: row.command_op };
  }
  const commandOp = typeof receipt.commandOp === 'string' ? receipt.commandOp : '';
  const receiptMatchesOperation = () => {
    const expectedGeneration = row.expected?.volumeGeneration;
    const restoreCreateStage = row.kind === 'restore' && commandOp === 'volume.juicefs_create';
    if (restoreCreateStage) {
      const targetGeneration = row.expected?.targetGeneration;
      return receipt.organizationId === row.org_id
        && receipt.volumeId === row.target_volume_id
        // A create receipt has no source/target pair. If a future host adds a
        // target field it must repeat this exact target, never the source.
        && (receipt.targetVolumeId === undefined || receipt.targetVolumeId === row.target_volume_id)
        && Number.isSafeInteger(targetGeneration)
        && String(receipt.volumeGeneration) === String(targetGeneration);
    }
    const gitReceiptMatches = row.kind.startsWith('git_') && receipt.organizationId === row.org_id
      && (row.git_workspace_id === undefined || row.git_workspace_id === null || receipt.workspaceId === row.git_workspace_id)
      && (row.git_project_id === undefined || row.git_project_id === null || receipt.projectId === row.git_project_id);
    const repairReceiptMatches = row.kind === 'quota_repair'
      && receipt.organizationId === row.org_id && receipt.volumeId === row.volume_id
      && String(receipt.volumeGeneration) === String(expectedGeneration)
      && receipt.quotaRepairLeaseId === row.expected?.quotaRepairLeaseId
      && receipt.quotaRepairIncidentId === row.expected?.quotaRepairIncidentId;
    return row.kind === 'bootstrap' || gitReceiptMatches || repairReceiptMatches || (receipt.organizationId === row.org_id
      && receipt.volumeId === row.volume_id
      && (!row.attachment_id || receipt.attachmentId === row.attachment_id)
      && (!row.snapshot_id || receipt.snapshotId === row.snapshot_id)
      && (!row.target_volume_id || receipt.targetVolumeId === undefined || receipt.targetVolumeId === row.target_volume_id)
      && (expectedGeneration === undefined || String(receipt.volumeGeneration) === String(expectedGeneration)));
  };
  // Host status has exhausted its bounded same-operation recovery but cannot
  // prove a completion or absence. This is a durable operator fence, not a
  // generic timeout: accept no nested output and only the fixed taxonomy.
  if (receipt.state === 'manual_required') {
    const resolution = typeof receipt.resolution === 'string' && juicefsManualResolution.has(receipt.resolution as any)
      ? receipt.resolution as JuicefsCompletionEvidence['manualResolution'] : null;
    if (!juicefsReceiptCommandOps.has(commandOp) || !resolution || receipt.result !== undefined || !receiptMatchesOperation()) {
      return { done: false, ambiguous: true, manualRequired: false, manualResolution: null, result: null, commandOp: commandOp || row.command_op };
    }
    return { done: false, ambiguous: false, manualRequired: true, manualResolution: resolution, result: null, commandOp };
  }
  if (row.kind === 'create' && row.payload?.cancelUnmaterialized === true) {
    // A retained successful create receipt cannot establish *current*
    // no-materialization. Only the distinct original-operation cancellation
    // tombstone plus its freshly re-proved absence result is admissible.
    const nested = receipt.result;
    const valid = receipt.state === 'cancelled' && commandOp === 'volume.juicefs_create'
      && receiptMatchesOperation() && nested && typeof nested === 'object' && !Array.isArray(nested);
    return valid
      ? { done: true, ambiguous: false, manualRequired: false, manualResolution: null, result: nested as Record<string, unknown>, commandOp }
      : { done: false, ambiguous: true, manualRequired: false, manualResolution: null, result: null, commandOp };
  }
  if (receipt.state === 'succeeded') {
    const nested = receipt.result;
    if (!juicefsReceiptCommandOps.has(commandOp)) {
      return { done: false, ambiguous: true, manualRequired: false, manualResolution: null, result: null, commandOp: row.command_op };
    }
    // Receipt identity is fenced separately from the nested result. A host
    // cannot substitute another org/volume/attachment/snapshot completion
    // simply because its inner result happens to look structurally valid.
    if (!receiptMatchesOperation()) {
      return { done: false, ambiguous: true, manualRequired: false, manualResolution: null, result: null, commandOp };
    }
    return nested && typeof nested === 'object' && !Array.isArray(nested)
      ? { done: true, ambiguous: false, manualRequired: false, manualResolution: null, result: nested as Record<string, unknown>, commandOp }
      : { done: false, ambiguous: true, manualRequired: false, manualResolution: null, result: null, commandOp };
  }
  // Failure also changes lifecycle projections (for example detaching back
  // to attached). It therefore needs the same exact receipt identity as a
  // success, and cannot contain contradictory post-effect result evidence.
  if (receipt.state === 'failed') {
    const valid = juicefsReceiptCommandOps.has(commandOp) && receiptMatchesOperation() && receipt.result === undefined;
    return { done: false, ambiguous: !valid, manualRequired: false, manualResolution: null, result: null, commandOp: commandOp || row.command_op };
  }
  return { done: false, ambiguous: true, manualRequired: false, manualResolution: null, result: null, commandOp: commandOp || row.command_op };
}

/** A completion can touch a paired resource graph (for example Git checkpoint
 * + workspace or snapshot + volume).  If any exact CAS misses, roll the whole
 * transaction back before marking the host side effect manual in a separate
 * transaction.  Updating the operation in the same transaction would commit
 * the first half of a paired transition and leave the public graph lying about
 * a host mutation that can no longer be proved. */
class JuicefsLifecycleCompletionFence extends Error {
  constructor(readonly fenceError: string, readonly hostEffectApplied: boolean) {
    super(fenceError);
    this.name = 'JuicefsLifecycleCompletionFence';
  }
}

/**
 * Is the resource this operation owns still in exactly the in-flight state the
 * operation was dispatched against?
 *
 * A retry keeps the fence rather than releasing and re-arming it, so the fence
 * must still be the one we hold. If a concurrent transition moved the volume or
 * snapshot on, re-driving would be acting on a resource we no longer own: the
 * correct answer is then the per-kind branch's own CAS, which fails loudly into
 * `fenceLifecycleCompletion` instead of quietly re-driving.
 *
 * These predicates are deliberately the same ones the per-kind delete and
 * snapshot-delete completion branches assert before they mutate anything.
 */
async function juicefsRetryFenceIntact(tx: any, row: {
  kind: string; org_id: string; volume_id: string | null; snapshot_id: string | null;
  expected: Record<string, unknown> | null;
}): Promise<boolean> {
  if (row.kind === 'delete') {
    const expectedGeneration = Number(row.expected?.volumeGeneration);
    if (!row.volume_id || !Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) return false;
    const [volume] = await tx.select({ id: volumes.id }).from(volumes).where(and(
      eq(volumes.id, row.volume_id), eq(volumes.orgId, row.org_id), eq(volumes.driver, 'juicefs'),
      eq(volumes.state, 'deleting'), eq(volumes.generation, expectedGeneration), isNull(volumes.deletedAt),
    )).limit(1);
    return Boolean(volume);
  }
  if (row.kind === 'snapshot_delete') {
    if (!row.volume_id || !row.snapshot_id) return false;
    const [snapshot] = await tx.select({ id: volumeSnapshots.id }).from(volumeSnapshots).where(and(
      eq(volumeSnapshots.id, row.snapshot_id), eq(volumeSnapshots.volumeId, row.volume_id),
      eq(volumeSnapshots.driver, 'juicefs'), eq(volumeSnapshots.state, 'deleting'), isNull(volumeSnapshots.deletedAt),
    )).limit(1);
    return Boolean(snapshot);
  }
  return false;
}

/**
 * Durable JuiceFS command completion is intentionally separate from the
 * legacy object-FUSE attachment reconciler. The operation's current command
 * id is a generation fence: a delayed/replayed terminal command can only
 * change rows while it is still the operation's desired command.
 */
export async function reconcileJuicefsVolumeOperations(): Promise<void> {
  const terminal = await db.execute(sql`
    SELECT o.id, o.kind, o.org_id, o.volume_id, o.target_volume_id, o.attachment_id,
           o.snapshot_id, o.git_workspace_id, o.git_project_id, o.host_id, o.command_id, o.state,
           c.op AS command_op, c.status AS command_status, c.finished_at AS command_finished_at,
           o.expected, c.error_message, c.result, c.payload
      FROM ${juicefsVolumeOperations} o
      JOIN ${hostCommands} c ON c.id = o.command_id
     WHERE o.state = 'dispatched'
       -- retryable means host-side work crossed its side-effect boundary
       -- but the durable host completion receipt could not be persisted or
       -- returned. It is deliberately ambiguous, not a terminal failure.
       AND c.status IN ('done', 'failed', 'timeout', 'cancelled', 'retryable')
     ORDER BY c.finished_at ASC NULLS LAST, o.created_at ASC
     LIMIT 100
  `) as Array<{
    id: string; kind: string; org_id: string; volume_id: string | null; target_volume_id: string | null;
    attachment_id: string | null; snapshot_id: string | null; git_workspace_id: string | null; git_project_id: string | null; host_id: string | null;
    command_id: string; command_op: string; command_status: string;
    expected: Record<string, unknown> | null; error_message: string | null; result: Record<string, unknown> | null; payload: Record<string, unknown> | null;
    command_finished_at: Date | string | null;
  }>;
  for (const row of terminal) {
    // A transactional enqueue is intentionally silent: notifying a long-poll
    // before its command row commits loses the wake against an empty claim.
    // Register only the exact restore stage that won its parent CAS; callbacks
    // are invoked only after the surrounding transaction has returned.
    const postCommitCallbacks: Array<() => void> = [];
    let transactionCommitted = false;
    try {
      await db.transaction(async (tx) => {
      const cancellingUnmaterializedCreate = row.kind === 'create' && row.payload?.cancelUnmaterialized === true;
      // Failed-create retirement changes the canonical root inventory. Fence
      // it against the global coordinator before taking any org/resource lock.
      const [createCancellationEpoch] = cancellingUnmaterializedCreate ? await tx.select().from(juicefsFilesystemRecoveryEpochs)
        .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update') : [];
      // Completion shares public admission's canonical resource-first order.
      // A lost response can race its exact retry; locking the operation first
      // would otherwise create an operation<->resource deadlock.
      await lockJuicefsVolumeOrgInTransaction(tx, row.org_id);
      const volumeIds = [...new Set([row.volume_id, row.target_volume_id].filter((id): id is string => Boolean(id)))].sort();
      if (volumeIds.length) await tx.select({ id: volumes.id }).from(volumes)
        .where(inArray(volumes.id, volumeIds)).orderBy(sql`${volumes.id} ASC`).for('update');
      if (row.attachment_id) await tx.select({ id: volumeAttachments.id }).from(volumeAttachments)
        .where(eq(volumeAttachments.id, row.attachment_id)).for('update');
      if (row.snapshot_id) await tx.select({ id: volumeSnapshots.id }).from(volumeSnapshots)
        .where(eq(volumeSnapshots.id, row.snapshot_id)).for('update');
      if (row.git_workspace_id) await tx.select({ id: juicefsGitWorkspaces.id }).from(juicefsGitWorkspaces)
        .where(eq(juicefsGitWorkspaces.id, row.git_workspace_id)).for('update');
      // Git checkpoints are a separate resource from VolumeSnapshots. Their
      // IDs live in the immutable host expectation, not snapshot_id, so lock
      // them before the operation just as restore/checkpoint admission does.
      const gitCheckpointId = row.kind === 'git_checkpoint' || row.kind === 'git_restore'
        ? (typeof row.expected?.checkpointId === 'string' ? row.expected.checkpointId : null)
        : null;
      if (gitCheckpointId) await tx.select({ id: juicefsGitCheckpoints.id }).from(juicefsGitCheckpoints)
        .where(and(eq(juicefsGitCheckpoints.id, gitCheckpointId), eq(juicefsGitCheckpoints.orgId, row.org_id))).for('update');
      if (row.git_project_id) await tx.select({ id: juicefsGitProjects.id }).from(juicefsGitProjects)
        .where(eq(juicefsGitProjects.id, row.git_project_id)).for('update');
      const createCancellationDependencies = cancellingUnmaterializedCreate && row.volume_id
        ? await hasUnmaterializedCreateDependencies(tx, row.id, row.volume_id) : false;
      const [op] = await tx.select().from(juicefsVolumeOperations)
        .where(eq(juicefsVolumeOperations.id, row.id)).limit(1).for('update');
      if (!op || op.state !== 'dispatched' || op.commandId !== row.command_id) return;
      const evidence = juicefsCompletionEvidence(row);
      const done = evidence.done;
      const ambiguous = evidence.ambiguous;
      const manualRequired = evidence.manualRequired;
      const commandOp = evidence.commandOp;
      const safeResult = done ? safeJuicefsCompletionResult({ ...row, commandOp, result: evidence.result }) : null;
      const finish = async (state: 'succeeded' | 'failed', error: string | null, result: Record<string, unknown> | null) => {
        await tx.update(juicefsVolumeOperations).set({
          state, error, result, completedAt: new Date(), updatedAt: new Date(),
        }).where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched')));
      };
      // BATCHED USAGE IS ITS OWN TERMINAL PATH, AND IT RUNS BEFORE EVERY BRANCH
      // BELOW.
      //
      // One command carries N operation rows, so `command_id` is 1:N for this
      // op alone. Every fence that matters is still on the (operation, command)
      // PAIR, which stays 1:1 per row -- but the re-drive machinery is not:
      // `replayUncertainJuicefsOperations` redelivers `row.payload`, which for a
      // batch is the WHOLE batch, once per row. N rows would mint N duplicate
      // batch commands and leave N-1 orphaned.
      //
      // So a batch operation must never reach `uncertain`. Every outcome here
      // is terminal for the row: a per-entry verdict decides it, and anything
      // the host did not answer for releases that volume's claim and defers it.
      // Losing a sample costs one interval and nothing else -- usage is
      // observe-only, self-healing, and re-sampled on a schedule. That is what
      // makes this narrowing safe for this kind and no other.
      if (row.kind === 'usage' && row.volume_id && row.command_op === 'volume.juicefs_usage_batch') {
        const entry = safeJuicefsUsageBatchEntry(evidence.result, row);
        if (entry) {
          const applied = await applyJuicefsUsageSample(tx, row, entry, finish);
          if (applied) return;
          // The fence moved under this sample. Its claim is already released by
          // the helper; do not defer, because nothing about the volume is wrong.
          await finish('failed', 'usage completion no longer matches its admitted reconciliation fence', null);
          return;
        }
        await tx.update(volumes).set({ juicefsUsageOperationId: null })
          .where(and(eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'), eq(volumes.juicefsUsageOperationId, row.id)));
        // Never stamp usage_reconciled_at on a non-reading: it is public and
        // means "last COMPLETED reconciliation".
        deferJuicefsUsageSample(row.volume_id);
        await finish('failed', 'juicefs_usage_batch_entry_unusable', null);
        return;
      }
      // A host may have made an irreversible namespace mutation while a
      // concurrent lifecycle transition changed the CP row. Do not report
      // success (or a harmless terminal failure) when the exact resource fence
      // no longer applies: retain the operation as a manual-recovery fence so
      // a later cleanup cannot assume an unproven namespace state.
      const fenceLifecycleCompletion = (error: string): never => {
        // `done` means the host presented a structurally valid, fenced
        // completion. If CP's corresponding row CAS is now zero, treating it
        // as a normal failure would reopen an applied hard quota, mount,
        // format, or bare-repo purge. The outer transaction deliberately rolls
        // back and records a resource-specific manual fence separately.
        throw new JuicefsLifecycleCompletionFence(error, done);
      };
      // Host error text is untrusted transport output. Persist only a stable
      // taxonomy; paths, URLs, credentials and filenames never cross here.
      const failure = 'juicefs_host_command_failed';

      if (manualRequired) {
        await tx.update(juicefsVolumeOperations).set({
          state: 'uncertain',
          error: 'host completion requires manual recovery',
          manualRequiredAt: new Date(),
          manualResolution: evidence.manualResolution,
          updatedAt: new Date(),
        }).where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched')));
        if (row.kind === 'quota_repair' && row.volume_id) {
          await tx.update(volumes).set({ writeLocked: true, juicefsQuotaRecoveryState: 'manual_required' })
            .where(and(eq(volumes.id, row.volume_id), eq(volumes.juicefsQuotaRecoveryOperationId, row.id)));
        }
        if (row.kind === 'git_project_quota_repair' && row.git_project_id) {
          await tx.update(juicefsGitProjects).set({ quotaRepairState: 'manual_required', updatedAt: new Date() })
            .where(and(eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.quotaRepairOperationId, row.id)));
        }
        return;
      }

      // A visibility timeout/cancellation means only that the CP did not get
      // a trustworthy completion. The host may have mounted, formatted, or
      // cloned after the response was lost. Preserve every resource fence and
      // make recovery explicit; never turn uncertainty into a rollback.
      if (ambiguous) {
        await tx.update(juicefsVolumeOperations).set({ state: 'uncertain', error: 'host completion is ambiguous; awaiting same-operation verification', updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched')));
        return;
      }
      if (done && !safeResult) {
        await tx.update(juicefsVolumeOperations).set({ state: 'uncertain', error: 'invalid or mismatched JuiceFS completion evidence', updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched')));
        return;
      }

      // A CLEAN host failure -- `done` false, nothing ambiguous, no manual
      // fence -- used to be the one outcome with no path back: the operation
      // went `failed`, its command already carried `max_attempts = 1`, and no
      // query anywhere selected `failed`. Re-drive it instead, on a short
      // leash, while holding every resource fence exactly as it stands.
      //
      // Holding the fence is the whole safety argument. The operation stays the
      // live owner of its volume/snapshot, so the liveness guards elsewhere
      // (`state IN ('pending','dispatched','uncertain')`) still refuse a second
      // delete for the same resource, and nothing is rolled back and then
      // re-armed -- re-arming is what could resurrect a deletion a tenant had
      // already been told was abandoned. Release happens only when the bound is
      // reached, and then it is today's exact terminal behaviour plus an alert.
      if (!done && !ambiguous && !manualRequired) {
        const retryDecision = juicefsFailureRetryDecision({
          kind: row.kind, commandOp, errorMessage: row.error_message, attempt: op.attempt, hostId: row.host_id,
        });
        if (retryDecision.retry && !(row.kind === 'delete' && row.payload?.historicalTombstoneProof === true)
          && await juicefsRetryFenceIntact(tx, row)) {
          const readmitted = await tx.update(juicefsVolumeOperations).set({
            state: 'uncertain',
            error: retryDecision.precondition ? JUICEFS_PRECONDITION_RETRY_PENDING_ERROR : JUICEFS_RETRY_PENDING_ERROR,
            updatedAt: new Date(),
          }).where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id),
            eq(juicefsVolumeOperations.state, 'dispatched'))).returning({ id: juicefsVolumeOperations.id });
          if (readmitted.length) return;
          // The CAS lost to a concurrent transition; fall through so the
          // per-kind branch applies its own fence rather than guessing.
        }
        // The bound is reached (or this failure is deterministic by contract).
        // Terminalize exactly as before -- the resource is released, so a
        // tenant can still re-issue the request themselves -- but say so.
        if (retryDecision.retry === false && retryDecision.reason !== 'kind_not_retryable') {
          postCommitCallbacks.push(() => captureMessage(
            'a JuiceFS lifecycle operation stopped retrying and was left terminally failed',
            'error',
            {
              alertKey: JUICEFS_RETRY_EXHAUSTED_ALERT_KEY, operationId: row.id, kind: row.kind,
              orgId: row.org_id, volumeId: row.volume_id, hostId: row.host_id,
              attempt: op.attempt, reason: retryDecision.reason,
            },
          ));
        }
      }

      if (cancellingUnmaterializedCreate) {
        const epoch = createCancellationEpoch;
        const expectedGeneration = Number(row.expected?.volumeGeneration);
        if (!done || !safeResult || !epoch || epoch.rootsFencedAt || !['manual_required', 'quiescing'].includes(epoch.state)
          || epoch.incidentId !== row.payload?.filesystemRecoveryIncidentId || epoch.leaseId !== row.payload?.filesystemRecoveryLeaseId
          || epoch.sourceHostId !== row.payload?.filesystemRecoverySourceHostId || createCancellationDependencies
          || !row.volume_id || !Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) {
          return fenceLifecycleCompletion('failed-create cancellation no longer matches its pre-root-capture recovery fence');
        }
        const now = new Date();
        // No filesystem deletion occurs: the host proved this original
        // create absent and durably cancelled it before the CP retires its
        // failed projection. The global epoch is deliberately unchanged.
        // DESTROY(juicefs-unmaterialized-create-cancel)
        const applied = await tx.update(volumes).set({ state: 'deleted', deletedAt: now, deletionStartedAt: now,
          deletionCompletedAt: now, deletionError: null, writeLocked: false }).where(and(
          eq(volumes.id, row.volume_id), eq(volumes.orgId, row.org_id), eq(volumes.driver, 'juicefs'),
          eq(volumes.state, 'failed'), eq(volumes.generation, expectedGeneration), eq(volumes.writeLocked, true),
          eq(volumes.storageConfigFingerprint, String(row.payload?.namespaceFingerprint)),
          isNull(volumes.deletedAt), isNull(volumes.deletionStartedAt), isNull(volumes.snapshottingAt),
          isNull(volumes.juicefsQuotaRecoveryIncidentId),
        )).returning({ id: volumes.id });
        if (applied.length !== 1) return fenceLifecycleCompletion('failed-create cancellation lost its exact failed volume generation');
        await tx.update(juicefsVolumeOperations).set({ state: 'cancelled', result: safeResult,
          completedAt: now, updatedAt: now, error: null, manualRequiredAt: null, manualResolution: null }).where(and(
          eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id),
          eq(juicefsVolumeOperations.state, 'dispatched'),
        ));
        return;
      }

      if (row.kind === 'quota_repair' && row.volume_id) {
        const expected = row.expected ?? {};
        const expectedGeneration = Number(expected.volumeGeneration);
        const expectedQuotaBytes = Number(expected.quotaBytes);
        const expectedInodeQuota = Number(expected.inodeQuota);
        const incidentId = typeof expected.quotaRepairIncidentId === 'string' ? expected.quotaRepairIncidentId : '';
        const repairLeaseId = typeof expected.quotaRepairLeaseId === 'string' ? expected.quotaRepairLeaseId : '';
        const sourceHostId = typeof expected.sourceHostId === 'string' ? expected.sourceHostId : row.host_id ?? '';
        const validFence = Number.isSafeInteger(expectedGeneration) && expectedGeneration > 0
          && Number.isSafeInteger(expectedQuotaBytes) && expectedQuotaBytes >= 1024 ** 3
          && Number.isSafeInteger(expectedInodeQuota) && expectedInodeQuota > 0
          && incidentId.length > 0 && repairLeaseId.length > 0 && sourceHostId === row.host_id;
        // `conservativeInit` is CP provenance for the durable local journal,
        // not mutable host progress. Keep it through repair/ACK result writes
        // so a complete-empty source manifest cannot later reinterpret its
        // own CP-created journal as a newly discovered source declaration.
        const preserveConservativeInit = () => {
          const prior = op.result && typeof op.result === 'object' && !Array.isArray(op.result)
            ? op.result as Record<string, unknown> : null;
          return prior?.conservativeInit === true && prior.incidentId === incidentId && prior.quotaRepairLeaseId === repairLeaseId
            ? { ...safeResult!, conservativeInit: true, incidentId, quotaRepairLeaseId: repairLeaseId }
            : safeResult!;
        };
        const markManual = async (error: string) => {
          await tx.update(volumes).set({ writeLocked: true, juicefsQuotaRecoveryState: 'manual_required' }).where(and(
            eq(volumes.id, row.volume_id!), eq(volumes.juicefsQuotaRecoveryOperationId, row.id),
          ));
          await tx.update(juicefsVolumeOperations).set({
            state: 'uncertain', error, manualRequiredAt: new Date(), manualResolution: 'namespace_mutation', updatedAt: new Date(),
          }).where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched')));
        };
        if (!validFence || !done) {
          await markManual(!validFence ? 'quota recovery completion is missing its immutable repair fence' : 'quota repair requires manual recovery after host failure');
          return;
        }
        const isInit = commandOp === 'volume.juicefs_root_recovery_conservative_init';
        const isAck = commandOp === 'volume.juicefs_quota_repair_ack';
        const isRepair = commandOp === 'volume.juicefs_quota_repair';
        if (!isInit && !isAck && !isRepair) { await markManual('quota recovery completion has an unexpected host command stage'); return; }
        if (isInit) {
          const initializationStageOperationId = juicefsHostStageOperationId(row.id, 'conservative-init');
          if (typeof row.payload?.operationId !== 'string' || row.payload.operationId !== initializationStageOperationId
            || safeResult!.resourceId !== row.volume_id || safeResult!.initialized !== true) {
            await markManual('conservative quota recovery initialization does not match its exact stage identity');
            return;
          }
          const explicitRetry = commandOp === 'volume.juicefs_root_recovery_conservative_init'
            && row.command_op === 'volume.juicefs_status' && row.payload?.retryConservativeInit === true
            && row.payload?.resumeManual === true && row.payload?.kind === 'root_recovery_conservative_init'
            && row.payload?.incidentId === incidentId && row.payload?.previousRootGeneration === expected.previousRootGeneration
            && row.payload?.rootGeneration === expected.rootGeneration && row.payload?.agentGeneration === expected.agentGeneration
            && row.payload?.quotaRepairLeaseId === repairLeaseId && row.payload?.quotaBytes === expectedQuotaBytes
            && row.payload?.inodeQuota === expectedInodeQuota;
          if (row.command_op === 'volume.juicefs_status' && !explicitRetry) {
            await markManual('conservative quota recovery status retry lacks its exact immutable selector');
            return;
          }
          if (explicitRetry) {
            const recoveredVolume = await tx.update(volumes).set({ juicefsQuotaRecoveryState: 'quiescing' }).where(and(
              eq(volumes.id, row.volume_id), eq(volumes.orgId, row.org_id), eq(volumes.driver, 'juicefs'),
              eq(volumes.generation, expectedGeneration), eq(volumes.sizeGb, expectedQuotaBytes / (1024 ** 3)), eq(volumes.inodeQuota, expectedInodeQuota),
              eq(volumes.storageConfigFingerprint, String(row.payload?.namespaceFingerprint)), isNull(volumes.deletedAt), eq(volumes.writeLocked, true),
              eq(volumes.juicefsQuotaRecoveryState, 'manual_required'), eq(volumes.juicefsQuotaRecoveryOperationId, row.id),
              eq(volumes.juicefsQuotaRecoveryHostId, sourceHostId), eq(volumes.juicefsQuotaRecoveryIncidentId, incidentId),
              eq(volumes.juicefsQuotaRecoveryLeaseId, repairLeaseId),
              sql`EXISTS (SELECT 1 FROM juicefs_filesystem_recovery_epochs current_epoch
                WHERE current_epoch.namespace = ${juicefsNamespace()} AND current_epoch.incident_id = ${incidentId}
                  AND current_epoch.lease_id = ${repairLeaseId} AND current_epoch.source_host_id = ${sourceHostId}
                  AND current_epoch.previous_root_generation = ${String(expected.previousRootGeneration)}
                  AND current_epoch.root_generation = ${String(expected.rootGeneration)}
                  AND current_epoch.agent_generation = ${String(expected.agentGeneration)}
                  AND current_epoch.roots_fenced_at IS NOT NULL
                  AND (current_epoch.state IN ('quiescing','repairing','reattaching')
                    OR (current_epoch.state = 'manual_required' AND current_epoch.manual_resolution = 'namespace_mutation')))`,
            )).returning({ id: volumes.id });
            if (recoveredVolume.length !== 1) {
              await markManual('conservative quota recovery retry lost its exact volume recovery fence');
              return;
            }
          }
          const initialized = await tx.update(juicefsVolumeOperations).set({
            state: 'pending', commandId: null,
            result: { conservativeInit: true, incidentId, quotaRepairLeaseId: repairLeaseId },
            error: null, updatedAt: new Date(),
          }).where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched')))
            .returning({ id: juicefsVolumeOperations.id });
          if (initialized.length !== 1) await markManual('conservative quota recovery initialization could not bind its parent fence');
          return;
        }
        if (isRepair) {
          const repairStageOperationId = juicefsHostStageOperationId(row.id, 'repair');
          if (typeof row.payload?.operationId !== 'string' || row.payload.operationId !== repairStageOperationId) {
            await markManual('quota repair receipt does not match the repair stage identity');
            return;
          }
          const explicitRepairRetry = row.command_op === 'volume.juicefs_status'
            && row.payload?.retryConservativeRepair === true && row.payload?.resumeManual === true
            && row.payload?.quotaRepairLeaseId === repairLeaseId && row.payload?.quotaRepairIncidentId === incidentId;
          if (row.command_op === 'volume.juicefs_status' && !explicitRepairRetry) {
            await markManual('quota repair status retry lacks its exact immutable selector');
            return;
          }
          if (explicitRepairRetry) {
            const recovered = await tx.update(volumes).set({ juicefsQuotaRecoveryState: 'repairing' }).where(and(
              eq(volumes.id, row.volume_id), eq(volumes.juicefsQuotaRecoveryState, 'manual_required'),
              eq(volumes.juicefsQuotaRecoveryOperationId, row.id), eq(volumes.juicefsQuotaRecoveryIncidentId, incidentId),
              eq(volumes.juicefsQuotaRecoveryLeaseId, repairLeaseId), eq(volumes.writeLocked, true),
              sql`EXISTS (SELECT 1 FROM juicefs_filesystem_recovery_epochs current_epoch
                WHERE current_epoch.namespace = ${juicefsNamespace()} AND current_epoch.incident_id = ${incidentId}
                  AND current_epoch.lease_id = ${repairLeaseId} AND current_epoch.source_host_id = ${sourceHostId}
                  AND current_epoch.roots_fenced_at IS NOT NULL AND current_epoch.state = 'manual_required'
                  AND current_epoch.manual_resolution = 'namespace_mutation')`,
            )).returning({ id: volumes.id });
            if (recovered.length !== 1) { await markManual('quota repair status retry lost its exact manual recovery fence'); return; }
          }
          const applied = await tx.update(volumes).set({
            usageBytes: Number(safeResult!.logicalBytes), usageInodes: Number(safeResult!.logicalInodes),
            // Keep the sample delta separate from hard-quota drift.  This is
            // evaluated by PostgreSQL, not by JS: subtracting a Drizzle SQL
            // expression from a number coerces neither side safely.
            usageDriftBytes: sql`${Number(safeResult!.logicalBytes)} - ${volumes.usageBytes}`,
            usageDriftInodes: sql`${Number(safeResult!.logicalInodes)} - ${volumes.usageInodes}`,
            quotaDriftBytes: 0, quotaDriftInodes: 0,
            usageUpdatedAt: new Date(), usageReconciledAt: new Date(),
          }).where(and(
            eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'), eq(volumes.generation, expectedGeneration),
            eq(volumes.sizeGb, expectedQuotaBytes / (1024 ** 3)), eq(volumes.inodeQuota, expectedInodeQuota),
            eq(volumes.writeLocked, true), eq(volumes.juicefsQuotaRecoveryState, 'repairing'),
            eq(volumes.juicefsQuotaRecoveryOperationId, row.id), eq(volumes.juicefsQuotaRecoveryHostId, sourceHostId),
            eq(volumes.juicefsQuotaRecoveryIncidentId, incidentId), eq(volumes.juicefsQuotaRecoveryLeaseId, repairLeaseId),
          )).returning({ id: volumes.id });
          if (!applied.length) { await markManual('quota repair evidence no longer matches the active volume recovery fence'); return; }
          // Persist the strict repair fact in the parent before the separate
          // host acknowledgement may clear its local root-client fence.
          const ackStageOperationId = juicefsHostStageOperationId(row.id, 'ack');
          const ackCommandId = await enqueueHostCommand({ hostId: sourceHostId, sandboxId: null, op: 'volume.juicefs_quota_repair_ack', payload: {
            operationId: ackStageOperationId, repairOperationId: repairStageOperationId,
            volumeId: row.volume_id, organizationId: row.org_id, volumeGeneration: expectedGeneration,
            quotaBytes: expectedQuotaBytes, inodeQuota: expectedInodeQuota,
            namespaceFingerprint: expected.namespaceFingerprint,
            quotaRepairLeaseId: repairLeaseId, quotaRepairIncidentId: incidentId,
          } }, tx);
          const advanced = await tx.update(juicefsVolumeOperations).set({
            commandId: ackCommandId, state: 'dispatched', attempt: sql`${juicefsVolumeOperations.attempt} + 1`,
            result: preserveConservativeInit(), error: null, updatedAt: new Date(),
          }).where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched'))).returning({ id: juicefsVolumeOperations.id });
          if (!advanced.length) { await markManual('quota repair acknowledgement could not bind its durable parent operation'); return; }
          wakeHost(sourceHostId);
          return;
        }
        if (safeResult!.acknowledged !== true) { await markManual('quota recovery acknowledgement result is not affirmative'); return; }
        const explicitAckRetry = row.command_op === 'volume.juicefs_status'
          && row.payload?.retryConservativeAck === true && row.payload?.resumeManual === true
          && row.payload?.quotaRepairLeaseId === repairLeaseId && row.payload?.quotaRepairIncidentId === incidentId;
        if (row.command_op === 'volume.juicefs_status' && !explicitAckRetry) {
          await markManual('quota repair acknowledgement status retry lacks its exact immutable selector');
          return;
        }
        if (explicitAckRetry) {
          const recovered = await tx.update(volumes).set({ juicefsQuotaRecoveryState: 'repairing' }).where(and(
            eq(volumes.id, row.volume_id), eq(volumes.juicefsQuotaRecoveryState, 'manual_required'),
            eq(volumes.juicefsQuotaRecoveryOperationId, row.id), eq(volumes.juicefsQuotaRecoveryIncidentId, incidentId),
            eq(volumes.juicefsQuotaRecoveryLeaseId, repairLeaseId), eq(volumes.writeLocked, true),
            sql`EXISTS (SELECT 1 FROM juicefs_filesystem_recovery_epochs current_epoch
              WHERE current_epoch.namespace = ${juicefsNamespace()} AND current_epoch.incident_id = ${incidentId}
                AND current_epoch.lease_id = ${repairLeaseId} AND current_epoch.source_host_id = ${sourceHostId}
                AND current_epoch.roots_fenced_at IS NOT NULL AND current_epoch.state = 'manual_required'
                AND current_epoch.manual_resolution = 'namespace_mutation')`,
          )).returning({ id: volumes.id });
          if (recovered.length !== 1) { await markManual('quota repair acknowledgement status retry lost its exact manual recovery fence'); return; }
        }
        const activeWriters = await tx.select({ id: volumeAttachments.id }).from(volumeAttachments).where(and(
          eq(volumeAttachments.volumeId, row.volume_id), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
          eq(volumeAttachments.quotaRepairLeaseId, repairLeaseId),
          sql`(${volumeAttachments.state} IN ('attached', 'detaching') OR (${volumeAttachments.state} = 'pending' AND ${volumeAttachments.operationCommandId} IS NOT NULL))`,
        )).limit(1).for('update');
        if (activeWriters.length) { await markManual('quota repair acknowledgement found an unproven RW writer'); return; }
        // The host ACK proves this volume's strict repair but does not release
        // any RW desired export yet. A filesystem root loss also fences hidden
        // Git bare-repository writes; the global coordinator advances all
        // children together only after every project ACK has converged.
        const applied = await tx.update(volumes).set({ juicefsQuotaRecoveryState: 'acknowledged' }).where(and(
          eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'), eq(volumes.generation, expectedGeneration),
          eq(volumes.writeLocked, true), eq(volumes.juicefsQuotaRecoveryState, 'repairing'),
          eq(volumes.juicefsQuotaRecoveryOperationId, row.id), eq(volumes.juicefsQuotaRecoveryHostId, sourceHostId),
          eq(volumes.juicefsQuotaRecoveryIncidentId, incidentId), eq(volumes.juicefsQuotaRecoveryLeaseId, repairLeaseId),
        )).returning({ id: volumes.id });
        if (!applied.length) { await markManual('quota recovery acknowledgement no longer matches the active volume fence'); return; }
        const released = await tx.update(juicefsVolumeOperations).set({
          state: 'pending', commandId: null, result: preserveConservativeInit(), error: null, updatedAt: new Date(),
        }).where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched'))).returning({ id: juicefsVolumeOperations.id });
        if (!released.length) { await markManual('quota recovery acknowledgement could not enter global reattach barrier'); }
        return;
      }

      if (row.kind === 'root_recovery_ack' && row.attachment_id && row.volume_id) {
        const expected = row.expected ?? {};
        const oldAttachEpoch = Number(expected.oldAttachEpoch);
        const newAttachEpoch = Number(expected.newAttachEpoch);
        const generation = Number(expected.volumeGeneration);
        const sourceHostId = typeof expected.sourceHostId === 'string' ? expected.sourceHostId : '';
        if (!done || !Number.isSafeInteger(oldAttachEpoch) || !Number.isSafeInteger(newAttachEpoch) || newAttachEpoch <= oldAttachEpoch
          || !Number.isSafeInteger(generation) || generation <= 0 || !sourceHostId || sourceHostId !== row.host_id) {
          await fenceLifecycleCompletion('root recovery acknowledgement lacks its exact old/new epoch fence');
          return;
        }
        const applied = await tx.update(volumeAttachments).set({ error: null, updatedAt: new Date() }).where(and(
          eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.volumeId, row.volume_id),
          eq(volumeAttachments.hostId, sourceHostId), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'ro'),
          eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt), isNull(volumeAttachments.operationCommandId),
          eq(volumeAttachments.attachEpoch, newAttachEpoch),
        )).returning({ id: volumeAttachments.id });
        if (applied.length !== 1) { await fenceLifecycleCompletion('root recovery acknowledgement no longer matches its desired RO attachment epoch'); return; }
        await finish('succeeded', null, safeResult);
        return;
      }

      if (row.kind === 'git_project_quota_repair' && row.git_project_id) {
        const expected = row.expected ?? {};
        const incidentId = typeof expected.quotaRepairIncidentId === 'string' ? expected.quotaRepairIncidentId : '';
        const repairLeaseId = typeof expected.quotaRepairLeaseId === 'string' ? expected.quotaRepairLeaseId : '';
        const sourceHostId = typeof expected.sourceHostId === 'string' ? expected.sourceHostId : row.host_id ?? '';
        const namespaceFingerprint = typeof expected.namespaceFingerprint === 'string' ? expected.namespaceFingerprint : '';
        const projectQuotaBytes = Number(expected.projectQuotaBytes);
        const projectInodeQuota = Number(expected.projectInodeQuota);
        const validFence = incidentId.length > 0 && repairLeaseId.length > 0 && sourceHostId === row.host_id
          && /^[0-9a-f]{64}$/.test(namespaceFingerprint)
          && Number.isSafeInteger(projectQuotaBytes) && projectQuotaBytes > 0
          && Number.isSafeInteger(projectInodeQuota) && projectInodeQuota > 0;
        const markProjectManual = async (error: string) => {
          await tx.update(juicefsGitProjects).set({ quotaRepairState: 'manual_required', updatedAt: new Date() }).where(and(
            eq(juicefsGitProjects.id, row.git_project_id!), eq(juicefsGitProjects.orgId, row.org_id),
            eq(juicefsGitProjects.quotaRepairOperationId, row.id), eq(juicefsGitProjects.quotaRepairIncidentId, incidentId),
            eq(juicefsGitProjects.quotaRepairLeaseId, repairLeaseId),
          ));
          await tx.update(juicefsVolumeOperations).set({
            state: 'uncertain', error, manualRequiredAt: new Date(), manualResolution: 'namespace_mutation', updatedAt: new Date(),
          }).where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched')));
        };
        if (!done || !validFence) {
          await markProjectManual(!validFence ? 'Git project repair completion is missing its immutable recovery fence' : 'Git project repair requires manual recovery after host failure');
          return;
        }
        const isInit = commandOp === 'volume.juicefs_root_recovery_conservative_init';
        const isRepair = commandOp === 'volume.juicefs_git_project_quota_repair';
        const isAck = commandOp === 'volume.juicefs_git_project_quota_repair_ack';
        if (!isInit && !isRepair && !isAck) { await markProjectManual('Git project repair completion has an unexpected host command stage'); return; }
        if (isInit) {
          const initializationStageOperationId = juicefsHostStageOperationId(row.id, 'conservative-init');
          if (typeof row.payload?.operationId !== 'string' || row.payload.operationId !== initializationStageOperationId
            || safeResult!.resourceId !== row.git_project_id || safeResult!.initialized !== true) {
            await markProjectManual('conservative Git project initialization does not match its exact stage identity');
            return;
          }
          const initialized = await tx.update(juicefsVolumeOperations).set({
            state: 'pending', commandId: null,
            result: { conservativeInit: true, incidentId, quotaRepairLeaseId: repairLeaseId },
            error: null, updatedAt: new Date(),
          }).where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched')))
            .returning({ id: juicefsVolumeOperations.id });
          if (initialized.length !== 1) await markProjectManual('conservative Git project initialization could not bind its parent fence');
          return;
        }
        const commonFence = and(
          eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id), isNull(juicefsGitProjects.deletedAt),
          eq(juicefsGitProjects.quotaRepairIncidentId, incidentId), eq(juicefsGitProjects.quotaRepairLeaseId, repairLeaseId),
          eq(juicefsGitProjects.quotaRepairOperationId, row.id), eq(juicefsGitProjects.quotaRepairHostId, sourceHostId),
          eq(juicefsGitProjects.quotaBytes, projectQuotaBytes), eq(juicefsGitProjects.inodeQuota, projectInodeQuota),
        );
        if (isRepair) {
          const repairStageOperationId = juicefsHostStageOperationId(row.id, 'repair');
          if (typeof row.payload?.operationId !== 'string' || row.payload.operationId !== repairStageOperationId) {
            await markProjectManual('Git project repair receipt does not match the repair stage identity');
            return;
          }
          const applied = await tx.update(juicefsGitProjects).set({
            logicalBytes: Number(safeResult!.projectLogicalBytes), logicalInodes: Number(safeResult!.projectLogicalInodes),
            usageDriftBytes: Number(safeResult!.projectLogicalBytes) - projectQuotaBytes,
            usageDriftInodes: Number(safeResult!.projectLogicalInodes) - projectInodeQuota,
            usageReconciledAt: new Date(), updatedAt: new Date(),
          }).where(and(commonFence, eq(juicefsGitProjects.quotaRepairState, 'repairing'))).returning({ id: juicefsGitProjects.id });
          if (applied.length !== 1) { await markProjectManual('Git project repair evidence no longer matches the active project fence'); return; }
          const ackStageOperationId = juicefsHostStageOperationId(row.id, 'ack');
          const ackCommandId = await enqueueHostCommand({ hostId: sourceHostId, sandboxId: null, op: 'volume.juicefs_git_project_quota_repair_ack', payload: {
            operationId: ackStageOperationId, repairOperationId: repairStageOperationId,
            projectId: row.git_project_id, organizationId: row.org_id,
            projectQuotaBytes, projectInodeQuota, namespaceFingerprint,
            quotaRepairIncidentId: incidentId, quotaRepairLeaseId: repairLeaseId,
          } }, tx);
          const advanced = await tx.update(juicefsVolumeOperations).set({
            commandId: ackCommandId, state: 'dispatched', attempt: sql`${juicefsVolumeOperations.attempt} + 1`,
            result: safeResult, error: null, updatedAt: new Date(),
          }).where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched'))).returning({ id: juicefsVolumeOperations.id });
          if (advanced.length !== 1) { await markProjectManual('Git project repair acknowledgement could not bind its durable parent operation'); return; }
          wakeHost(sourceHostId);
          return;
        }
        if (safeResult!.acknowledged !== true) { await markProjectManual('Git project repair acknowledgement result is not affirmative'); return; }
        const acknowledged = await tx.update(juicefsGitProjects).set({ quotaRepairState: 'acknowledged', updatedAt: new Date() })
          .where(and(commonFence, eq(juicefsGitProjects.quotaRepairState, 'repairing'))).returning({ id: juicefsGitProjects.id });
        if (acknowledged.length !== 1) { await markProjectManual('Git project recovery acknowledgement no longer matches the active project fence'); return; }
        const released = await tx.update(juicefsVolumeOperations).set({ state: 'pending', commandId: null, result: safeResult, error: null, updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched'))).returning({ id: juicefsVolumeOperations.id });
        if (released.length !== 1) await markProjectManual('Git project acknowledgement could not enter global reattach barrier');
        return;
      }

      if (row.kind === 'bootstrap') {
        // `evidence.result` is the nested receipt when status replay proved a
        // lost response.  Reading c.result directly would instead consume the
        // outer status envelope, permanently stranding a successful format in
        // `formatting`.  Keep this branch on the same allowlisted result as
        // every other lifecycle operation.
        const filesystemUuid = typeof safeResult?.filesystemUuid === 'string' ? safeResult.filesystemUuid.toLowerCase() : '';
        const bootstrapConfigFingerprint = typeof safeResult?.bootstrapConfigFingerprint === 'string' ? safeResult.bootstrapConfigFingerprint : '';
        const configFingerprint = typeof safeResult?.configFingerprint === 'string' ? safeResult.configFingerprint : '';
        const storageIdentityHash = typeof safeResult?.storageIdentityHash === 'string' ? safeResult.storageIdentityHash : '';
        const leaseId = typeof row.payload?.leaseId === 'string' ? row.payload.leaseId : '';
        if (done && /^[0-9a-f-]{8,128}$/.test(filesystemUuid) && /^[0-9a-f]{64}$/.test(bootstrapConfigFingerprint) && /^[0-9a-f]{64}$/.test(configFingerprint) && /^[0-9a-f]{64}$/.test(storageIdentityHash) && leaseId) {
          const updated = await tx.update(juicefsFilesystemBootstraps).set({ state: 'ready', filesystemUuid, configFingerprint, storageIdentityHash, leaseId: null, leaseExpiresAt: null, completedAt: new Date(), updatedAt: new Date(), error: null })
            .where(and(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace()), eq(juicefsFilesystemBootstraps.bootstrapOwnerHostId, row.host_id!), eq(juicefsFilesystemBootstraps.state, 'formatting'), eq(juicefsFilesystemBootstraps.leaseId, leaseId), eq(juicefsFilesystemBootstraps.bootstrapConfigFingerprint, bootstrapConfigFingerprint))).returning({ namespace: juicefsFilesystemBootstraps.namespace });
          if (updated.length) await finish('succeeded', null, { filesystemUuid, bootstrapConfigFingerprint, configFingerprint, storageIdentityHash });
          else await fenceLifecycleCompletion('bootstrap completion did not match the active lease owner/identity');
        } else {
          if (done) await fenceLifecycleCompletion('bootstrap completion returned an invalid identity after host side effect');
          await tx.update(juicefsFilesystemBootstraps).set({ state: 'failed', leaseId: null, leaseExpiresAt: null, error: done ? 'invalid bootstrap identity result' : failure, updatedAt: new Date() }).where(and(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace()), eq(juicefsFilesystemBootstraps.bootstrapOwnerHostId, row.host_id!)));
          await finish('failed', done ? 'invalid bootstrap identity result' : failure, null);
        }
        return;
      }

      // Git lifecycle results contain only stable IDs, branch names and Git
      // object hashes. A force-with-lease/merge conflict is a successful,
      // non-destructive product outcome: retain it as explicit state rather
      // than collapsing it into an untrusted host error string.
      if (row.kind === 'git_project_usage' && row.git_project_id) {
        if (done) {
          const projectQuotaBytes = Number(safeResult!.projectQuotaBytes);
          const projectInodeQuota = Number(safeResult!.projectInodeQuota);
          const projectLogicalBytes = Number(safeResult!.projectLogicalBytes);
          const projectLogicalInodes = Number(safeResult!.projectLogicalInodes);
          const values = [projectQuotaBytes, projectInodeQuota, projectLogicalBytes, projectLogicalInodes];
          if (!values.every((value) => Number.isSafeInteger(value) && value >= 0) || projectQuotaBytes <= 0 || projectInodeQuota <= 0) {
            await finish('failed', 'invalid_git_project_usage_evidence', null);
            return;
          }
          const applied = await tx.update(juicefsGitProjects).set({
            logicalBytes: projectLogicalBytes,
            logicalInodes: projectLogicalInodes,
            usageDriftBytes: projectLogicalBytes - projectQuotaBytes,
            usageDriftInodes: projectLogicalInodes - projectInodeQuota,
            usageReconciledAt: new Date(),
            usageOperationId: null,
            updatedAt: new Date(),
          }).where(and(
            eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id),
            eq(juicefsGitProjects.usageOperationId, row.id),
            eq(juicefsGitProjects.quotaBytes, projectQuotaBytes), eq(juicefsGitProjects.inodeQuota, projectInodeQuota),
            isNull(juicefsGitProjects.deletedAt),
          )).returning({ id: juicefsGitProjects.id });
          if (!applied.length) {
            await finish('failed', 'git_project_usage_completion_no_longer_matches_fence', null);
            return;
          }
          const observed = row.command_finished_at ? new Date(row.command_finished_at) : new Date();
          const evidenceWrite = await recordVerifiedJuicefsGitUsageEvidence(tx, {
            orgId: row.org_id, projectId: row.git_project_id, sourceOperationId: row.id,
            observedAt: Number.isFinite(observed.getTime()) ? observed : new Date(),
            logicalBytes: projectLogicalBytes, logicalInodes: projectLogicalInodes,
            declaredQuotaBytes: projectQuotaBytes, declaredQuotaInodes: projectInodeQuota,
            usageDriftBytes: projectLogicalBytes - projectQuotaBytes,
            usageDriftInodes: projectLogicalInodes - projectInodeQuota,
          });
          // This should be unreachable after strict result validation. Throw
          // so the transaction rolls back rather than presenting a verified
          // project reading with a silently missing enabled evidence sample.
          if (evidenceWrite.kind === 'invalid') throw new Error('invalid_git_project_usage_evidence');
        } else {
          await tx.update(juicefsGitProjects).set({ usageOperationId: null, updatedAt: new Date() })
            .where(and(eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id), eq(juicefsGitProjects.usageOperationId, row.id)));
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'git_workspace_create' && row.git_workspace_id && row.git_project_id) {
        if (done) {
          const workspaceApplied = await tx.update(juicefsGitWorkspaces).set({ state: 'ready', baseCommit: (safeResult!.baseCommit as string | null) ?? null, headCommit: (safeResult!.headCommit as string | null) ?? null, lastOperationId: row.id, lastError: null, updatedAt: new Date() })
            .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'creating'))).returning({ id: juicefsGitWorkspaces.id });
          if (workspaceApplied.length !== 1) { await fenceLifecycleCompletion('git workspace create completion no longer matches its creating workspace fence'); return; }
          // The first independently-owned workspace is created from the
          // canonical `main` baseline. Record that verified commit as the
          // project default rather than ever deriving a default branch/commit
          // from a sandbox-specific branch name.
          const projectApplied = await tx.update(juicefsGitProjects).set({ state: 'ready', defaultCommit: (safeResult!.headCommit as string | null) ?? null, updatedAt: new Date() })
            .where(and(eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id), eq(juicefsGitProjects.state, 'creating'))).returning({ id: juicefsGitProjects.id });
          // A project already ready before this workspace is a normal later
          // workspace create; only the creating->ready bootstrap transition is
          // paired with the workspace's first host receipt.
          if (!projectApplied.length) {
            const [project] = await tx.select({ state: juicefsGitProjects.state, deletedAt: juicefsGitProjects.deletedAt }).from(juicefsGitProjects)
              .where(and(eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id))).limit(1).for('update');
            if (!project || project.deletedAt || project.state !== 'ready') { await fenceLifecycleCompletion('git workspace create completion no longer matches its project bootstrap fence'); return; }
          }
        } else {
          const workspaceApplied = await tx.update(juicefsGitWorkspaces).set({ state: 'failed', lastError: failure, lastOperationId: row.id, updatedAt: new Date() })
            .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'creating'))).returning({ id: juicefsGitWorkspaces.id });
          if (workspaceApplied.length !== 1) { await fenceLifecycleCompletion('git workspace create failure no longer matches its creating workspace fence'); return; }
          // The first workspace owns canonical bare-repository initialization.
          // A *terminal* host failure is positive no-effect evidence; leave a
          // clear failed project rather than stranding it as `creating` and
          // permanently consuming project-count/quota admission. Failed
          // workspaces can then be fenced through normal delete/purge, and a
          // subsequent first-workspace create may explicitly retry only after
          // that cleanup has completed.
          const projectApplied = await tx.update(juicefsGitProjects).set({ state: 'failed', updatedAt: new Date() })
            .where(and(eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id), eq(juicefsGitProjects.state, 'creating'))).returning({ id: juicefsGitProjects.id });
          if (!projectApplied.length) {
            const [project] = await tx.select({ state: juicefsGitProjects.state, deletedAt: juicefsGitProjects.deletedAt }).from(juicefsGitProjects)
              .where(and(eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id))).limit(1).for('update');
            if (!project || project.deletedAt || project.state !== 'ready') { await fenceLifecycleCompletion('git workspace create failure no longer matches its project fence'); return; }
          }
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'git_checkpoint' && row.git_workspace_id && row.git_project_id) {
        const conflicted = done && safeResult!.conflicted === true;
        if (done && !conflicted) {
          const checkpointApplied = await tx.update(juicefsGitCheckpoints).set({ state: 'ready', commit: safeResult!.commit as string, tree: safeResult!.tree as string, completedAt: new Date() })
            .where(and(eq(juicefsGitCheckpoints.operationId, row.id), eq(juicefsGitCheckpoints.orgId, row.org_id), eq(juicefsGitCheckpoints.state, 'creating'))).returning({ id: juicefsGitCheckpoints.id });
          const workspaceApplied = await tx.update(juicefsGitWorkspaces).set({ state: 'ready', headCommit: safeResult!.commit as string, headTree: safeResult!.tree as string, lastCheckpointAt: new Date(), lastOperationId: row.id, lastError: null, conflictAt: null, updatedAt: new Date() })
            .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'checkpointing'))).returning({ id: juicefsGitWorkspaces.id });
          if (checkpointApplied.length !== 1 || workspaceApplied.length !== 1) { await fenceLifecycleCompletion('git checkpoint completion no longer matches its checkpoint/workspace fences'); return; }
        } else if (conflicted) {
          const checkpointApplied = await tx.update(juicefsGitCheckpoints).set({ state: 'failed', completedAt: new Date() })
            .where(and(eq(juicefsGitCheckpoints.operationId, row.id), eq(juicefsGitCheckpoints.orgId, row.org_id), eq(juicefsGitCheckpoints.state, 'creating'))).returning({ id: juicefsGitCheckpoints.id });
          const workspaceApplied = await tx.update(juicefsGitWorkspaces).set({ state: 'conflicted', lastOperationId: row.id, lastError: 'git_conflict', conflictAt: new Date(), updatedAt: new Date() })
            .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'checkpointing'))).returning({ id: juicefsGitWorkspaces.id });
          if (checkpointApplied.length !== 1 || workspaceApplied.length !== 1) { await fenceLifecycleCompletion('git checkpoint conflict no longer matches its checkpoint/workspace fences'); return; }
        } else {
          const checkpointApplied = await tx.update(juicefsGitCheckpoints).set({ state: 'failed', completedAt: new Date() })
            .where(and(eq(juicefsGitCheckpoints.operationId, row.id), eq(juicefsGitCheckpoints.orgId, row.org_id), eq(juicefsGitCheckpoints.state, 'creating'))).returning({ id: juicefsGitCheckpoints.id });
          const workspaceApplied = await tx.update(juicefsGitWorkspaces).set({ state: 'failed', lastOperationId: row.id, lastError: failure, updatedAt: new Date() })
            .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'checkpointing'))).returning({ id: juicefsGitWorkspaces.id });
          if (checkpointApplied.length !== 1 || workspaceApplied.length !== 1) { await fenceLifecycleCompletion('git checkpoint failure no longer matches its checkpoint/workspace fences'); return; }
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'git_restore' && row.git_workspace_id && row.git_project_id) {
        const conflicted = done && safeResult!.conflicted === true;
        if (done && !conflicted) {
          const workspaceApplied = await tx.update(juicefsGitWorkspaces).set({ state: 'ready', headCommit: safeResult!.commit as string, headTree: safeResult!.tree as string, lastOperationId: row.id, lastError: null, conflictAt: null, updatedAt: new Date() })
            .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'restoring'))).returning({ id: juicefsGitWorkspaces.id });
          const checkpointApplied = await tx.update(juicefsGitCheckpoints).set({ restoredAt: new Date() })
            .where(and(eq(juicefsGitCheckpoints.id, safeResult!.checkpointId as string), eq(juicefsGitCheckpoints.workspaceId, row.git_workspace_id), eq(juicefsGitCheckpoints.orgId, row.org_id), eq(juicefsGitCheckpoints.state, 'ready'))).returning({ id: juicefsGitCheckpoints.id });
          if (workspaceApplied.length !== 1 || checkpointApplied.length !== 1) { await fenceLifecycleCompletion('git restore completion no longer matches its workspace/checkpoint fences'); return; }
        } else if (conflicted) {
          const applied = await tx.update(juicefsGitWorkspaces).set({ state: 'conflicted', lastOperationId: row.id, lastError: 'git_conflict', conflictAt: new Date(), updatedAt: new Date() })
            .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'restoring'))).returning({ id: juicefsGitWorkspaces.id });
          if (applied.length !== 1) { await fenceLifecycleCompletion('git restore conflict no longer matches its workspace fence'); return; }
        } else {
          const applied = await tx.update(juicefsGitWorkspaces).set({ state: 'failed', lastOperationId: row.id, lastError: failure, updatedAt: new Date() })
            .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'restoring'))).returning({ id: juicefsGitWorkspaces.id });
          if (applied.length !== 1) { await fenceLifecycleCompletion('git restore failure no longer matches its workspace fence'); return; }
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'git_workspace_delete' && row.git_workspace_id && row.git_project_id) {
        // DESTROY(juicefs-git-workspace-delete)
        const applied = done && safeResult!.deleted === true
          ? await tx.update(juicefsGitWorkspaces).set({ state: 'deleted', deletedAt: new Date(), retentionUntil: null, lastOperationId: row.id, lastError: null, updatedAt: new Date() })
            .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'deleting'))).returning({ id: juicefsGitWorkspaces.id })
          : done
            ? await tx.update(juicefsGitWorkspaces).set({ state: 'retained', lastOperationId: row.id, lastError: null, updatedAt: new Date() })
              .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'deleting'))).returning({ id: juicefsGitWorkspaces.id })
            : await tx.update(juicefsGitWorkspaces).set({ state: 'failed', lastOperationId: row.id, lastError: failure, updatedAt: new Date() })
              .where(and(eq(juicefsGitWorkspaces.id, row.git_workspace_id), eq(juicefsGitWorkspaces.orgId, row.org_id), eq(juicefsGitWorkspaces.state, 'deleting'))).returning({ id: juicefsGitWorkspaces.id });
        if (applied.length !== 1) { await fenceLifecycleCompletion('git workspace delete completion no longer matches its deleting workspace fence'); return; }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'git_project_delete' && row.git_project_id) {
        if (done && safeResult!.deleted === true && safeResult!.quotaReleased === true) {
          // DESTROY(juicefs-git-project-delete)
          const applied = await tx.update(juicefsGitProjects).set({
            state: 'deleted', deletedAt: new Date(), usageOperationId: null,
            // A host purge result is absence/quota-release evidence, not a
            // new usage measurement. Zero is retained only on the tombstone
            // after that exact proof; cache/object allocation is never read.
            logicalBytes: 0, logicalInodes: 0, usageDriftBytes: 0, usageDriftInodes: 0,
            updatedAt: new Date(),
          }).where(and(
            eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id),
            eq(juicefsGitProjects.state, 'deleting'), isNull(juicefsGitProjects.deletedAt),
          )).returning({ id: juicefsGitProjects.id });
          if (!applied.length) {
            await fenceLifecycleCompletion('git project delete completion no longer matches its deletion fence');
            return;
          }
          await markJuicefsGitEvidenceCleanupConfirmed(tx, { orgId: row.org_id, projectId: row.git_project_id });
          await finish('succeeded', null, safeResult);
        } else {
          // A proven host failure is retryable through a new public key. Do
          // not tombstone or release admission until the absence receipt is
          // accepted; terminal failure keeps historical evidence available.
          const applied = await tx.update(juicefsGitProjects).set({ state: 'failed', updatedAt: new Date() })
            .where(and(eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id), eq(juicefsGitProjects.state, 'deleting'), isNull(juicefsGitProjects.deletedAt))).returning({ id: juicefsGitProjects.id });
          if (!applied.length) { await fenceLifecycleCompletion('git project delete failure no longer matches its deletion fence'); return; }
          await finish('failed', failure, null);
        }
        return;
      }
      if (row.kind === 'git_merge' && row.git_project_id) {
        const conflicted = done && safeResult!.conflicted === true;
        if (done && !conflicted) {
          const mergeApplied = await tx.update(juicefsGitMerges).set({ state: 'ready', commit: safeResult!.commit as string, tree: safeResult!.tree as string, completedAt: new Date() })
            .where(and(eq(juicefsGitMerges.operationId, row.id), eq(juicefsGitMerges.orgId, row.org_id), eq(juicefsGitMerges.state, 'creating'))).returning({ id: juicefsGitMerges.id });
          const projectApplied = await tx.update(juicefsGitProjects).set({ state: 'ready', updatedAt: new Date() })
            .where(and(eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id), isNull(juicefsGitProjects.deletedAt))).returning({ id: juicefsGitProjects.id });
          if (mergeApplied.length !== 1 || projectApplied.length !== 1) { await fenceLifecycleCompletion('git merge completion no longer matches its merge/project fences'); return; }
          // Project.defaultCommit tracks only the canonical default ref. A
          // successful feature/release-branch merge must not overwrite it.
          const targetBranch = safeResult!.targetBranch as string;
          if (typeof targetBranch === 'string') await tx.update(juicefsGitProjects).set({ defaultCommit: safeResult!.commit as string, updatedAt: new Date() })
            .where(and(eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id), eq(juicefsGitProjects.defaultBranch, targetBranch), isNull(juicefsGitProjects.deletedAt)));
        } else if (conflicted) {
          const mergeApplied = await tx.update(juicefsGitMerges).set({ state: 'conflicted', conflictCode: 'git_conflict', completedAt: new Date() })
            .where(and(eq(juicefsGitMerges.operationId, row.id), eq(juicefsGitMerges.orgId, row.org_id), eq(juicefsGitMerges.state, 'creating'))).returning({ id: juicefsGitMerges.id });
          const projectApplied = await tx.update(juicefsGitProjects).set({ state: 'conflicted', updatedAt: new Date() })
            .where(and(eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id), isNull(juicefsGitProjects.deletedAt))).returning({ id: juicefsGitProjects.id });
          if (mergeApplied.length !== 1 || projectApplied.length !== 1) { await fenceLifecycleCompletion('git merge conflict no longer matches its merge/project fences'); return; }
        } else {
          const mergeApplied = await tx.update(juicefsGitMerges).set({ state: 'failed', conflictCode: failure, completedAt: new Date() })
            .where(and(eq(juicefsGitMerges.operationId, row.id), eq(juicefsGitMerges.orgId, row.org_id), eq(juicefsGitMerges.state, 'creating'))).returning({ id: juicefsGitMerges.id });
          if (mergeApplied.length !== 1) { await fenceLifecycleCompletion('git merge failure no longer matches its merge fence'); return; }
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }

      if (row.kind === 'create' && row.volume_id) {
        const expectedGeneration = Number(row.expected?.volumeGeneration);
        const applied = Number.isSafeInteger(expectedGeneration) && expectedGeneration > 0
          ? await tx.update(volumes).set(done
            ? { state: 'available' }
            : { state: 'failed', deletionError: failure })
            .where(and(
              eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'),
              eq(volumes.state, 'pending'), eq(volumes.generation, expectedGeneration),
              isNull(volumes.deletedAt), isNull(volumes.deletionStartedAt),
            )).returning({ id: volumes.id })
          : [];
        if (!applied.length) {
          await fenceLifecycleCompletion('create completion no longer matches its pending volume fence');
          return;
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'resize' && row.volume_id) {
        if (done) {
          const expectedCurrentQuotaBytes = Number(row.expected?.currentQuotaBytes);
          const expectedCurrentInodeQuota = Number(row.expected?.currentInodeQuota);
          const requestedQuotaBytes = Number(safeResult!.quotaBytes);
          const requestedInodeQuota = Number(safeResult!.inodeQuota);
          // Do not let a delayed successful receipt overwrite a declaration
          // that no longer matches the quota it was admitted from. Normal
          // routes serialize with volumes.juicefs_resize_operation_id; this
          // extra compare-and-apply fence protects rolling binaries/manual
          // recovery as well. A mismatch is surfaced as a failed operation
          // and the next read-only usage reconcile reports physical drift.
          const fenceValid = [expectedCurrentQuotaBytes, expectedCurrentInodeQuota, requestedQuotaBytes, requestedInodeQuota]
            .every((value) => Number.isSafeInteger(value) && value >= 0)
            && expectedCurrentQuotaBytes % (1024 ** 3) === 0;
          const applied = fenceValid ? await tx.update(volumes).set({
            sizeGb: requestedQuotaBytes / (1024 ** 3), inodeQuota: requestedInodeQuota,
            usageReconciledAt: new Date(), juicefsResizeOperationId: null,
          }).where(and(
            eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'),
            eq(volumes.juicefsResizeOperationId, row.id),
            eq(volumes.sizeGb, expectedCurrentQuotaBytes / (1024 ** 3)),
            eq(volumes.inodeQuota, expectedCurrentInodeQuota),
          )).returning({ id: volumes.id }) : [];
          if (!applied.length) {
            await fenceLifecycleCompletion('resize completion no longer matches its admitted quota fence; reconcile usage before retrying');
            return;
          }
        } else {
          await tx.update(volumes).set({ juicefsResizeOperationId: null })
            .where(and(eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'), eq(volumes.juicefsResizeOperationId, row.id)));
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'attach' && row.attachment_id) {
        const expectedAttachEpoch = Number(row.expected?.attachEpoch);
        if (!Number.isSafeInteger(expectedAttachEpoch) || expectedAttachEpoch <= 0) {
          await finish('failed', 'attach operation is missing its required attachment epoch', null);
          return;
        }
        if (done) {
          const applied = await tx.update(volumeAttachments).set({ state: 'attached', attachedAt: new Date(), error: null, updatedAt: new Date() })
            .where(and(eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.operationCommandId, row.command_id), eq(volumeAttachments.state, 'pending'), sql`${volumeAttachments.detachedAt} IS NULL`,
              eq(volumeAttachments.attachEpoch, expectedAttachEpoch))).returning({ id: volumeAttachments.id });
          // A newer checkpoint release/relocation has already minted a new
          // desired attach session. Never let this old receipt mark that row
          // attached, even though the host completion itself was valid for its
          // original operation ID.
          if (!applied.length) {
            await fenceLifecycleCompletion(MANUAL_ATTACH_TRANSPORT_FENCE_ERROR);
            return;
          }
        } else {
          await tx.update(volumeAttachments).set({ state: 'failed', detachedAt: new Date(), error: failure, updatedAt: new Date() })
            .where(and(eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.operationCommandId, row.command_id), eq(volumeAttachments.state, 'pending'), eq(volumeAttachments.attachEpoch, expectedAttachEpoch), sql`${volumeAttachments.detachedAt} IS NULL`));
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'detach' && row.attachment_id) {
        const expectedAttachEpoch = Number(row.expected?.attachEpoch);
        if (!Number.isSafeInteger(expectedAttachEpoch) || expectedAttachEpoch <= 0) {
          await finish('failed', 'detach operation is missing its required attachment epoch', null);
          return;
        }
        const historicalDeletedSandboxDetachCleanup = (row.command_op === 'volume.juicefs_detach' || row.command_op === 'volume.juicefs_status')
          && row.payload?.operatorRecovery === true && row.payload?.historicalDeletedSandboxCleanup === true
          && row.payload?.operationId === row.id && row.payload?.organizationId === row.org_id
          && row.payload?.volumeId === row.volume_id && row.payload?.attachmentId === row.attachment_id
          && String(row.payload?.volumeGeneration) === String(row.expected?.volumeGeneration)
          && String(row.payload?.attachEpoch) === String(row.expected?.attachEpoch)
          && String(row.payload?.projectionAttachEpoch) === String(row.expected?.projectionAttachEpoch)
          && row.payload?.cleanupHostId === row.host_id && row.expected?.cleanupHostId === row.host_id
          && typeof row.expected?.projectionHostId === 'string' && row.payload?.projectionHostId === row.expected.projectionHostId
          && row.payload?.namespaceFingerprint === row.expected?.namespaceFingerprint
          && row.expected?.reason === 'sandbox_deleted_historical_attachment';
        const projectionAttachEpoch = historicalDeletedSandboxDetachCleanup ? Number(row.expected?.projectionAttachEpoch) : expectedAttachEpoch;
        const projectionHostId = historicalDeletedSandboxDetachCleanup && typeof row.expected?.projectionHostId === 'string'
          ? row.expected.projectionHostId : row.host_id;
        if (!Number.isSafeInteger(projectionAttachEpoch) || projectionAttachEpoch <= 0 || !projectionHostId) {
          await finish('failed', 'historical detach cleanup is missing its projection attachment epoch', null);
          return;
        }
        const deletedDetachCleanup = (row.command_op === 'volume.juicefs_status' && row.payload?.deletedDetachCleanup === true)
          || historicalDeletedSandboxDetachCleanup;
        const retainedDetachCleanup = row.command_op === 'volume.juicefs_status' && row.payload?.retainedDetachCleanup === true;
        // Retained failed-start cleanup may outlive a volume tombstone. Its
        // immutable operation tuple is the authority, not a revived volume:
        // require the status-only manual marker and every current attachment
        // and namespace fence, while deliberately preserving deleted_at.
        const retainedStatusPayload = retainedDetachCleanup
          && row.payload?.resumeManual === true && row.payload?.operationId === row.id
          && row.payload?.organizationId === row.org_id && row.payload?.volumeId === row.volume_id
          && String(row.payload?.volumeGeneration) === String(row.expected?.volumeGeneration)
          && row.payload?.attachmentId === row.attachment_id
          && String(row.payload?.attachEpoch) === String(row.expected?.attachEpoch);
        const retainedFence = retainedStatusPayload ? and(eq(volumeAttachments.state, 'detached'), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.volumeId, row.volume_id!),
          eq(volumeAttachments.sandboxId, String(row.expected?.sandboxId ?? '')),
          eq(volumeAttachments.mountPath, String(row.expected?.mountPath ?? '')), sql`${volumeAttachments.detachedAt} IS NOT NULL`,
          eq(volumeAttachments.hostId, row.host_id!), isNull(volumeAttachments.checkpointLeaseId), isNull(volumeAttachments.quotaRepairLeaseId),
          sql`EXISTS (SELECT 1 FROM ${sandboxes} s WHERE s.id = ${volumeAttachments.sandboxId} AND s.org_id = ${row.org_id} AND s.deleted_at IS NULL AND s.state = 'failed-start')`,
          sql`EXISTS (SELECT 1 FROM ${volumes} v WHERE v.id = ${volumeAttachments.volumeId} AND v.org_id = ${row.org_id} AND v.driver = 'juicefs'
            AND v.generation = ${Number(row.expected?.volumeGeneration)} AND v.storage_config_fingerprint = ${String(row.payload?.namespaceFingerprint ?? '')}
            AND v.snapshotting_at IS NULL)`) : sql`FALSE`;
        if (done) {
          const applied = await tx.update(volumeAttachments).set(deletedDetachCleanup || retainedDetachCleanup
            ? { state: 'detached', error: null, updatedAt: new Date() }
            : { state: 'detached', detachedAt: new Date(), error: null, updatedAt: new Date() })
            .where(and(eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.operationCommandId, row.command_id),
              eq(volumeAttachments.attachEpoch, projectionAttachEpoch),
              deletedDetachCleanup ? and(eq(volumeAttachments.state, 'detached'), sql`${volumeAttachments.detachedAt} IS NOT NULL`,
                eq(volumeAttachments.hostId, projectionHostId), isNull(volumeAttachments.checkpointLeaseId), isNull(volumeAttachments.quotaRepairLeaseId),
                sql`EXISTS (SELECT 1 FROM ${sandboxes} s WHERE s.id = ${volumeAttachments.sandboxId} AND s.org_id = ${row.org_id} AND s.deleted_at IS NOT NULL)`,
                historicalDeletedSandboxDetachCleanup ? sql`EXISTS (SELECT 1 FROM ${volumes} v WHERE v.id = ${volumeAttachments.volumeId}
                  AND v.org_id = ${row.org_id} AND v.driver = 'juicefs' AND v.generation = ${Number(row.expected?.volumeGeneration)}
                  AND v.storage_config_fingerprint = ${String(row.expected?.namespaceFingerprint ?? '')} AND v.deleted_at IS NULL AND v.snapshotting_at IS NULL)` : sql`TRUE`)
                : retainedDetachCleanup ? retainedFence
                : and(eq(volumeAttachments.state, 'detaching'), sql`${volumeAttachments.detachedAt} IS NULL`))).returning({ id: volumeAttachments.id });
          if (!applied.length) { await fenceLifecycleCompletion('detach completion no longer matches its attachment fence'); return; }
          // A sandbox-delete completion may have recorded the same cleanup
          // dependency while this detach was in flight. The exact host receipt
          // now proves that dependency too; do not leave its synthetic manual
          // record blocking filesystem recovery after the attachment is gone.
          await tx.update(juicefsVolumeOperations).set({ state: 'cancelled', manualRequiredAt: null,
            manualResolution: null, error: null, completedAt: new Date(), updatedAt: new Date(),
            result: { resolvedByOperationId: row.id } }).where(and(
            eq(juicefsVolumeOperations.orgId, row.org_id), eq(juicefsVolumeOperations.volumeId, row.volume_id!),
            eq(juicefsVolumeOperations.attachmentId, row.attachment_id), eq(juicefsVolumeOperations.hostId, row.host_id!),
            eq(juicefsVolumeOperations.kind, 'detach'), eq(juicefsVolumeOperations.state, 'uncertain'),
            isNull(juicefsVolumeOperations.commandId),
            sql`${juicefsVolumeOperations.expected}->>'reason' IN ('sandbox_deleted_without_detach', 'sandbox_deleted_historical_attachment')`,
            sql`COALESCE(${juicefsVolumeOperations.expected}->>'projectionAttachEpoch', ${juicefsVolumeOperations.expected}->>'attachEpoch') = ${String(projectionAttachEpoch)}`,
            sql`${juicefsVolumeOperations.expected}->>'volumeGeneration' = ${String(row.expected?.volumeGeneration)}`,
          ));
        } else {
          const applied = await tx.update(volumeAttachments).set({ state: deletedDetachCleanup || retainedDetachCleanup ? 'detached' : 'attached', error: failure, updatedAt: new Date() })
            .where(and(eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.operationCommandId, row.command_id), eq(volumeAttachments.attachEpoch, projectionAttachEpoch),
              deletedDetachCleanup ? and(eq(volumeAttachments.state, 'detached'), sql`${volumeAttachments.detachedAt} IS NOT NULL`,
                eq(volumeAttachments.hostId, projectionHostId), isNull(volumeAttachments.checkpointLeaseId), isNull(volumeAttachments.quotaRepairLeaseId),
                sql`EXISTS (SELECT 1 FROM ${sandboxes} s WHERE s.id = ${volumeAttachments.sandboxId} AND s.org_id = ${row.org_id} AND s.deleted_at IS NOT NULL)`,
                historicalDeletedSandboxDetachCleanup ? sql`EXISTS (SELECT 1 FROM ${volumes} v WHERE v.id = ${volumeAttachments.volumeId}
                  AND v.org_id = ${row.org_id} AND v.driver = 'juicefs' AND v.generation = ${Number(row.expected?.volumeGeneration)}
                  AND v.storage_config_fingerprint = ${String(row.expected?.namespaceFingerprint ?? '')} AND v.deleted_at IS NULL AND v.snapshotting_at IS NULL)` : sql`TRUE`)
                : retainedDetachCleanup ? retainedFence : and(eq(volumeAttachments.state, 'detaching'), sql`${volumeAttachments.detachedAt} IS NULL`))).returning({ id: volumeAttachments.id });
          if (!applied.length) { await fenceLifecycleCompletion('detach failure no longer matches its attachment fence'); return; }
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'quiesce' && row.attachment_id) {
        const expectedAttachEpoch = Number(row.expected?.attachEpoch);
        if (!Number.isSafeInteger(expectedAttachEpoch) || expectedAttachEpoch <= 0) {
          await finish('failed', 'quiesce operation is missing its required attachment epoch', null);
          return;
        }
        const checkpointStage = typeof row.expected?.checkpointStage === 'string' ? row.expected.checkpointStage : null;
        const checkpointLeaseId = typeof row.expected?.checkpointLeaseId === 'string' ? row.expected.checkpointLeaseId : null;
        if (checkpointStage === 'quiesce' || checkpointStage === 'resume') {
          const historicalDeletedCheckpoint = checkpointStage === 'resume'
            && (row.expected?.historicalDeletedCheckpoint === true || row.payload?.historicalDeletedCheckpoint === true);
          const retainedCheckpointCancellation = checkpointStage === 'resume'
            && (row.expected?.retainedCheckpointCancellation === true || row.payload?.retainedCheckpointCancellation === true);
          const deletedCheckpointWriter = checkpointStage === 'resume'
            && (historicalDeletedCheckpoint || retainedCheckpointCancellation || row.expected?.checkpointDeletedAttachment === true || row.payload?.checkpointDeletedAttachment === true);
          const expectedCommand = checkpointStage === 'quiesce'
            ? 'volume.juicefs_checkpoint_quiesce' : 'volume.juicefs_checkpoint_resume';
          if (!checkpointLeaseId || commandOp !== expectedCommand) {
            await fenceLifecycleCompletion('checkpoint writer barrier completion has an invalid stage identity');
            return;
          }
          // The guest path stays mounted throughout checkpointing.  A proven
          // quiesce leaves the desired attachment attached while the host
          // holds its bind export RO; a proven resume merely clears the child
          // command fence.  Any ambiguous/manual outcome is handled above and
          // intentionally leaves both the guest and checkpoint parent fenced.
          const absenceProven = historicalDeletedCheckpoint && done
            && (safeResult as Record<string, unknown> | null)?.attachmentAbsent === true;
          const retainedCancellationProven = retainedCheckpointCancellation && done
            && (safeResult as Record<string, unknown> | null)?.checkpointCancelled === true
            && (safeResult as Record<string, unknown> | null)?.guestTransportAbsent === true;
          if (historicalDeletedCheckpoint && done && !absenceProven) {
            await fenceLifecycleCompletion('historical checkpoint resume requires authenticated attachment absence');
            return;
          }
          if (retainedCheckpointCancellation && done && !retainedCancellationProven) {
            await fenceLifecycleCompletion('retained checkpoint cancellation requires authenticated no-freeze absence');
            return;
          }
          const displacedDetachCommandId = typeof row.expected?.displacedDetachCommandId === 'string' ? row.expected.displacedDetachCommandId : null;
          const displacedDetachOperationId = typeof row.expected?.displacedDetachOperationId === 'string' ? row.expected.displacedDetachOperationId : null;
          if (retainedCheckpointCancellation && (!displacedDetachCommandId || !displacedDetachOperationId)) {
            await fenceLifecycleCompletion('retained checkpoint cancellation lost its displaced detach identity');
            return;
          }
          if (retainedCheckpointCancellation) {
            const [displaced] = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
              eq(juicefsVolumeOperations.id, displacedDetachOperationId!), eq(juicefsVolumeOperations.commandId, displacedDetachCommandId!),
              eq(juicefsVolumeOperations.kind, 'detach'), eq(juicefsVolumeOperations.orgId, row.org_id),
              eq(juicefsVolumeOperations.volumeId, row.volume_id!), eq(juicefsVolumeOperations.attachmentId, row.attachment_id), eq(juicefsVolumeOperations.hostId, row.host_id!),
              sql`${juicefsVolumeOperations.expected}->>'sandboxId' = ${row.expected?.sandboxId as string}`,
              sql`${juicefsVolumeOperations.expected}->>'mountPath' = ${row.expected?.mountPath as string}`,
              sql`${juicefsVolumeOperations.expected}->>'attachmentId' = ${row.attachment_id}`,
              sql`${juicefsVolumeOperations.expected}->>'volumeGeneration' = ${String(row.expected?.volumeGeneration)}`,
              sql`${juicefsVolumeOperations.expected}->>'attachEpoch' = ${String(row.expected?.attachEpoch)}`,
            )).limit(1).for('update');
            const [displacedCommand] = displaced ? await tx.select({ id: hostCommands.id }).from(hostCommands).where(and(
              eq(hostCommands.id, displacedDetachCommandId!), eq(hostCommands.hostId, row.host_id!), eq(hostCommands.op, 'volume.juicefs_detach'),
              sql`${hostCommands.payload}->>'operationId' = ${displacedDetachOperationId!}`,
            )).limit(1).for('update') : [];
            if (!displaced || !displacedCommand) {
              await fenceLifecycleCompletion('retained checkpoint cancellation displaced detach identity changed');
              return;
            }
            const [currentVolume] = await tx.select({ id: volumes.id }).from(volumes).where(and(
              eq(volumes.id, row.volume_id!), eq(volumes.orgId, row.org_id), eq(volumes.driver, 'juicefs'),
              eq(volumes.generation, Number(row.expected?.volumeGeneration)),
              eq(volumes.storageConfigFingerprint, row.expected?.namespaceFingerprint as string),
              sql`${volumes.deletedAt} IS NOT NULL`, isNull(volumes.snapshottingAt),
            )).limit(1).for('update');
            if (!currentVolume) {
              await fenceLifecycleCompletion('retained checkpoint cancellation current volume tuple changed');
              return;
            }
          }
          const applied = await tx.update(volumeAttachments).set({
            state: deletedCheckpointWriter ? 'detached' : 'attached', operationCommandId: retainedCheckpointCancellation && !done ? row.command_id : retainedCancellationProven ? displacedDetachCommandId : null,
            ...(absenceProven || retainedCancellationProven ? { checkpointLeaseId: null } : {}),
            error: done ? null : failure, updatedAt: new Date(),
          }).where(and(
            eq(volumeAttachments.id, row.attachment_id),
            eq(volumeAttachments.operationCommandId, row.command_id),
            eq(volumeAttachments.volumeId, row.volume_id!), eq(volumeAttachments.hostId, row.host_id!), eq(volumeAttachments.driver, 'juicefs'),
            eq(volumeAttachments.state, deletedCheckpointWriter ? 'detached' : 'attached'),
            eq(volumeAttachments.checkpointLeaseId, checkpointLeaseId),
            eq(volumeAttachments.attachEpoch, expectedAttachEpoch),
            retainedCheckpointCancellation ? and(
              eq(volumeAttachments.sandboxId, row.expected?.sandboxId as string),
              eq(volumeAttachments.mountPath, row.expected?.mountPath as string),
              eq(volumeAttachments.subpath, row.expected?.subpath as string), eq(volumeAttachments.mode, row.expected?.mode as string),
              isNull(volumeAttachments.quotaRepairLeaseId),
            ) : sql`true`,
            retainedCheckpointCancellation ? sql`${volumeAttachments.detachedAt} IS NOT NULL AND EXISTS (
              SELECT 1 FROM ${sandboxes} AS checkpoint_guest WHERE checkpoint_guest.id = ${volumeAttachments.sandboxId}
                AND checkpoint_guest.org_id = ${row.org_id} AND checkpoint_guest.deleted_at IS NULL AND checkpoint_guest.state = 'failed-start'
            )` : deletedCheckpointWriter ? sql`${volumeAttachments.detachedAt} IS NOT NULL AND EXISTS (
              SELECT 1 FROM ${sandboxes} AS checkpoint_guest WHERE checkpoint_guest.id = ${volumeAttachments.sandboxId}
                AND checkpoint_guest.org_id = ${row.org_id} AND checkpoint_guest.deleted_at IS NOT NULL
            )` : sql`${volumeAttachments.detachedAt} IS NULL`,
          )).returning({ id: volumeAttachments.id });
          if (applied.length !== 1) {
            await fenceLifecycleCompletion('checkpoint writer barrier completion no longer matches its attachment fence');
            return;
          }
          await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
          return;
        }
        const quotaRepairLeaseId = typeof row.expected?.quotaRepairLeaseId === 'string' ? row.expected.quotaRepairLeaseId : null;
        if (done) {
          const applied = await tx.update(volumeAttachments).set({ state: 'detached', detachedAt: new Date(), error: null, updatedAt: new Date() })
            .where(and(eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.operationCommandId, row.command_id), eq(volumeAttachments.state, 'detaching'), eq(volumeAttachments.attachEpoch, expectedAttachEpoch), sql`${volumeAttachments.detachedAt} IS NULL`,
              quotaRepairLeaseId ? eq(volumeAttachments.quotaRepairLeaseId, quotaRepairLeaseId) : sql`true`)).returning({ id: volumeAttachments.id });
          if (!applied.length) { await fenceLifecycleCompletion('quiesce completion no longer matches its attachment fence'); return; }
        } else {
          // A terminal host failure is not a successful emergency lock. Keep
          // the mount visible as attached so Admin reports it outstanding; a
          // later bounded pass may obtain a fresh, exact-compatible receipt.
          const applied = await tx.update(volumeAttachments).set({ state: 'attached', error: failure, updatedAt: new Date() })
            .where(and(eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.operationCommandId, row.command_id), eq(volumeAttachments.state, 'detaching'), eq(volumeAttachments.attachEpoch, expectedAttachEpoch), sql`${volumeAttachments.detachedAt} IS NULL`,
              quotaRepairLeaseId ? eq(volumeAttachments.quotaRepairLeaseId, quotaRepairLeaseId) : sql`true`)).returning({ id: volumeAttachments.id });
          if (!applied.length) { await fenceLifecycleCompletion('quiesce failure no longer matches its attachment fence'); return; }
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'checkpoint' && row.volume_id && row.snapshot_id) {
        // A clone receipt alone is not permission to resume writers.  Keep
        // snapshot and volume fences intact, persist the clone outcome, then
        // let the dispatcher obtain a positive thaw receipt for every frozen
        // attachment.  It is safe to fail the clone only *after* that same
        // resume barrier; a partial thaw is never treated as a terminal
        // checkpoint result.
        const staged = await tx.update(juicefsVolumeOperations).set({
          state: 'pending', commandId: null,
          error: done ? null : failure,
          result: done
            ? { ...safeResult!, checkpointCloneOutcome: 'succeeded' }
            : { checkpointCloneOutcome: 'failed', checkpointFailure: failure },
          updatedAt: new Date(),
        }).where(and(
          eq(juicefsVolumeOperations.id, row.id),
          eq(juicefsVolumeOperations.commandId, row.command_id),
          eq(juicefsVolumeOperations.state, 'dispatched'),
        )).returning({ id: juicefsVolumeOperations.id });
        if (staged.length !== 1) {
          await fenceLifecycleCompletion('checkpoint clone completion no longer matches its parent command fence');
        }
        return;
      }
      if (row.kind === 'restore' && row.volume_id && row.target_volume_id && row.snapshot_id) {
        const expectedTargetGeneration = Number(row.expected?.targetGeneration ?? row.expected?.volumeGeneration);
        if (!Number.isSafeInteger(expectedTargetGeneration) || expectedTargetGeneration <= 0) {
          await fenceLifecycleCompletion('restore operation is missing its target generation fence');
          return;
        }
        if (commandOp === 'volume.juicefs_create') {
          if (!done) {
            const applied = await tx.update(volumes).set({ state: 'failed', deletionError: failure })
              .where(and(
                eq(volumes.id, row.target_volume_id), eq(volumes.driver, 'juicefs'),
                eq(volumes.state, 'restoring'), eq(volumes.generation, expectedTargetGeneration),
                isNull(volumes.deletedAt), isNull(volumes.deletionStartedAt),
              )).returning({ id: volumes.id });
            if (!applied.length) {
              await fenceLifecycleCompletion('restore create failure no longer matches its target volume fence');
              return;
            }
            await finish('failed', failure, null);
            return;
          }
          const [target] = await tx.select().from(volumes).where(and(
            eq(volumes.id, row.target_volume_id), eq(volumes.driver, 'juicefs'),
            eq(volumes.state, 'restoring'), eq(volumes.generation, expectedTargetGeneration),
            isNull(volumes.deletedAt), isNull(volumes.deletionStartedAt),
          )).limit(1).for('update');
          const [sourceSnapshot] = await tx.select({ sourceGeneration: volumeSnapshots.sourceGeneration, state: volumeSnapshots.state })
            .from(volumeSnapshots).where(and(eq(volumeSnapshots.id, row.snapshot_id), eq(volumeSnapshots.volumeId, row.volume_id), eq(volumeSnapshots.driver, 'juicefs'))).limit(1).for('update');
          const expectedSourceGeneration = Number(row.expected?.sourceGeneration);
          if (!target || !sourceSnapshot || sourceSnapshot.state !== 'ready'
            || !Number.isSafeInteger(expectedSourceGeneration) || expectedSourceGeneration !== sourceSnapshot.sourceGeneration
            || !row.host_id || !target.inodeQuota || !target.storageConfigFingerprint) {
            await fenceLifecycleCompletion('restore target lost its fenced state before clone dispatch');
            return;
          }
          const commandId = await enqueueHostCommand({
            hostId: row.host_id, sandboxId: null, op: 'volume.juicefs_restore',
            payload: {
              volumeId: row.volume_id, sourceVolumeId: row.volume_id, targetVolumeId: row.target_volume_id,
              snapshotId: row.snapshot_id, organizationId: target.orgId,
              quotaBytes: target.sizeGb * 1024 ** 3, inodeQuota: target.inodeQuota,
              targetQuotaBytes: target.sizeGb * 1024 ** 3, targetInodeQuota: target.inodeQuota,
              volumeGeneration: target.generation, targetGeneration: target.generation, namespaceFingerprint: target.storageConfigFingerprint,
              checkpointLeaseId: row.id, operationId: juicefsHostStageOperationId(row.id, 'restore'),
            },
          }, tx);
          const advanced = await tx.update(juicefsVolumeOperations).set({ commandId, attempt: op.attempt + 1, updatedAt: new Date() })
            .where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.commandId, row.command_id), eq(juicefsVolumeOperations.state, 'dispatched')))
            .returning({ id: juicefsVolumeOperations.id });
          if (!advanced.length) await fenceLifecycleCompletion('restore create completion could not advance its exact clone stage');
          postCommitCallbacks.push(() => wakeHost(row.host_id!));
          return;
        }
        if (commandOp === 'volume.juicefs_restore') {
          if (done) {
            const applied = await tx.update(volumes).set({ state: 'available', generation: sql`${volumes.generation} + 1`, deletionError: null })
              .where(and(
                eq(volumes.id, row.target_volume_id), eq(volumes.driver, 'juicefs'),
                eq(volumes.state, 'restoring'), eq(volumes.generation, expectedTargetGeneration),
                isNull(volumes.deletedAt), isNull(volumes.deletionStartedAt),
              )).returning({ id: volumes.id });
            if (!applied.length) {
              await fenceLifecycleCompletion('restore completion no longer matches its target volume fence');
              return;
            }
            const snapshotApplied = await tx.update(volumeSnapshots).set({ restoreVolumeId: row.target_volume_id })
              .where(and(
                eq(volumeSnapshots.id, row.snapshot_id), eq(volumeSnapshots.volumeId, row.volume_id),
                eq(volumeSnapshots.driver, 'juicefs'), eq(volumeSnapshots.state, 'ready'),
              )).returning({ id: volumeSnapshots.id });
            if (!snapshotApplied.length) {
              await fenceLifecycleCompletion('restore completion no longer matches its source checkpoint fence');
              return;
            }
            await finish('succeeded', null, safeResult);
          } else {
            const applied = await tx.update(volumes).set({ state: 'failed', deletionError: failure })
              .where(and(
                eq(volumes.id, row.target_volume_id), eq(volumes.driver, 'juicefs'),
                eq(volumes.state, 'restoring'), eq(volumes.generation, expectedTargetGeneration),
                isNull(volumes.deletedAt), isNull(volumes.deletionStartedAt),
              )).returning({ id: volumes.id });
            if (!applied.length) {
              await fenceLifecycleCompletion('restore failure no longer matches its target volume fence');
              return;
            }
            await finish('failed', failure, null);
          }
          return;
        }
      }
      if (row.kind === 'snapshot_delete' && row.volume_id && row.snapshot_id) {
        if (done) {
          // DESTROY(juicefs-snapshot-delete)
          const applied = await tx.update(volumeSnapshots).set({ state: 'deleted', deletedAt: new Date(), error: null, reservedBytes: 0, reservedInodes: 0, stagingCleanupAfter: null })
            .where(and(eq(volumeSnapshots.id, row.snapshot_id), eq(volumeSnapshots.volumeId, row.volume_id), eq(volumeSnapshots.driver, 'juicefs'), eq(volumeSnapshots.state, 'deleting'), isNull(volumeSnapshots.deletedAt))).returning({ id: volumeSnapshots.id });
          if (applied.length !== 1) { await fenceLifecycleCompletion('snapshot delete completion no longer matches its deletion fence'); return; }
        } else {
          // A terminal host failure is evidence that deletion did *not* reach
          // a verified absence proof. It must become retryable (manual or
          // retention), never remain an opaque `deleting` tombstone forever.
          const applied = await tx.update(volumeSnapshots).set({ state: 'failed', error: failure, stagingCleanupAfter: new Date() })
            .where(and(eq(volumeSnapshots.id, row.snapshot_id), eq(volumeSnapshots.driver, 'juicefs'), eq(volumeSnapshots.state, 'deleting'))).returning({ id: volumeSnapshots.id });
          if (applied.length !== 1) { await fenceLifecycleCompletion('snapshot delete failure no longer matches its deletion fence'); return; }
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'delete' && row.volume_id) {
        const expectedGeneration = Number(row.expected?.volumeGeneration);
        const historicalTombstoneProof = row.payload?.historicalTombstoneProof === true;
        if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) {
          await fenceLifecycleCompletion('delete operation is missing its volume generation fence');
          return;
        }
        if (done) {
          if (historicalTombstoneProof) {
            // This is proof for an already tombstoned legacy original
            // operation, not a second delete. Keep every tombstone timestamp
            // and projection untouched while CAS-binding completion to the
            // same deleted resource generation.
            const [owner] = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations)
              .where(and(eq(juicefsVolumeOperations.volumeId, row.volume_id), ne(juicefsVolumeOperations.id, row.id),
                inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']))).limit(1).for('update');
            if (owner) { await fenceLifecycleCompletion('historical delete proof acquired a newer lifecycle owner'); return; }
            const [tombstone] = await tx.select({ id: volumes.id }).from(volumes)
              .where(and(eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'),
                eq(volumes.orgId, row.org_id), eq(volumes.state, 'deleted'), eq(volumes.generation, expectedGeneration),
                eq(volumes.storageConfigFingerprint, String(row.payload?.namespaceFingerprint)),
                isNull(volumes.snapshottingAt), isNull(volumes.juicefsQuotaRecoveryLeaseId), sql`${volumes.deletedAt} IS NOT NULL`)).limit(1).for('update');
            if (!tombstone) {
              await fenceLifecycleCompletion('historical delete proof no longer matches its tombstone');
              return;
            }
            await finish('succeeded', null, safeResult);
            return;
          }
          // DESTROY(juicefs-volume-delete)
          const applied = await tx.update(volumes).set({ state: 'deleted', deletedAt: new Date(), deletionCompletedAt: new Date(), deletionError: null })
            .where(and(
              eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'),
              eq(volumes.state, 'deleting'), eq(volumes.generation, expectedGeneration),
              isNull(volumes.deletedAt),
            )).returning({ id: volumes.id });
          if (!applied.length) {
            await fenceLifecycleCompletion('delete completion no longer matches its active deletion fence');
            return;
          }
          // Keep historical evidence, but record that deletion was proven by
          // the strict host tombstone before any later retention cleanup.
          await markJuicefsEvidenceCleanupConfirmed(tx, { orgId: row.org_id, volumeId: row.volume_id });
        }
        else {
          // `delete` is also the fenced cleanup path for a volume whose
          // create/restore previously failed. Preserve that state on a proven
          // delete failure instead of accidentally advertising it as a usable
          // live namespace.
          const priorState = row.expected?.priorState === 'failed' ? 'failed' : 'available';
          const applied = await tx.update(volumes).set({ state: priorState, deletionError: failure, deletionStartedAt: null })
            .where(and(
              eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'),
              eq(volumes.state, 'deleting'), eq(volumes.generation, expectedGeneration),
              isNull(volumes.deletedAt),
            )).returning({ id: volumes.id });
          if (!applied.length) {
            await fenceLifecycleCompletion('delete failure no longer matches its active deletion fence');
            return;
          }
        }
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      if (row.kind === 'usage' && row.volume_id) {
        const logicalBytes = Number(safeResult?.logicalBytes);
        const inodes = Number(safeResult?.inodes);
        const quotaBytes = Number(safeResult?.quotaBytes);
        const inodeQuota = Number(safeResult?.inodeQuota);
        if (done && [logicalBytes, inodes, quotaBytes, inodeQuota].every((v) => Number.isSafeInteger(v) && v >= 0)) {
          // Same fence, same drift arithmetic, same evidence record as the
          // batched path: one implementation so the two cannot drift apart.
          const applied = await applyJuicefsUsageSample(tx, row, { logicalBytes, inodes, quotaBytes, inodeQuota }, finish);
          if (!applied) {
            await finish('failed', 'usage completion no longer matches its admitted reconciliation fence', null);
            return;
          }
        } else {
          await tx.update(volumes).set({ juicefsUsageOperationId: null })
            .where(and(eq(volumes.id, row.volume_id), eq(volumes.driver, 'juicefs'), eq(volumes.juicefsUsageOperationId, row.id)));
          // Do NOT stamp usage_reconciled_at here: it is public and means "last
          // completed reconciliation". Back the next attempt off in process
          // instead, so a volume that cannot be sampled stops re-dispatching
          // every 10 seconds for ever.
          deferJuicefsUsageSample(row.volume_id);
          await finish('failed', done ? 'invalid JuiceFS usage result' : failure, null);
        }
        return;
      }
      // These are explicit recovery witnesses, not ordinary volume lifecycle
      // transitions. Their complete immutable request is already checked by
      // safeJuicefsCompletionResult; terminalizing the desired row preserves
      // the receipt for the following admin step/status replay.
      if (row.kind === 'runtime_recovery_probe' || row.kind === 'runtime_recovery_abort') {
        await finish(done ? 'succeeded' : 'failed', done ? null : failure, done ? safeResult : null);
        return;
      }
      // Unknown/incomplete lifecycle kinds never mutate resources. Mark the
      // operation terminal so it is visible and cannot spin forever.
      await finish(done ? 'failed' : 'failed', done ? 'unsupported JuiceFS completion' : failure, null);
      });
      transactionCommitted = true;
    } catch (error) {
      if (!(error instanceof JuicefsLifecycleCompletionFence)) throw error;
      // This is intentionally outside the failed completion transaction. It
      // preserves every preceding resource fence/lease while exposing the
      // unprovable host side effect as a terminal operator action.
      await db.transaction(async (tx) => {
        await lockJuicefsVolumeOrgInTransaction(tx, row.org_id);
        // A successful host effect whose exact CP transition missed must
        // quarantine the affected logical resource before the parent is made
        // visible as manual. Each mutation is deliberately conservative and
        // scoped by immutable org/resource identity; no newer attachment or
        // bootstrap lease is overwritten merely to make this row look tidy.
        if (error.hostEffectApplied && row.kind === 'resize' && row.volume_id) {
          await tx.update(volumes).set({ writeLocked: true }).where(and(
            eq(volumes.id, row.volume_id), eq(volumes.orgId, row.org_id), eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
          ));
        }
        if (error.hostEffectApplied && row.kind === 'attach' && row.volume_id) {
          await tx.update(volumes).set({ writeLocked: true }).where(and(
            eq(volumes.id, row.volume_id), eq(volumes.orgId, row.org_id), eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
          ));
          if (row.attachment_id) await tx.update(volumeAttachments).set({
            error: 'successful attachment completion requires manual transport recovery', updatedAt: new Date(),
          }).where(and(
            eq(volumeAttachments.id, row.attachment_id), eq(volumeAttachments.volumeId, row.volume_id),
            eq(volumeAttachments.operationCommandId, row.command_id),
          ));
        }
        if (error.hostEffectApplied && row.kind === 'git_project_delete' && row.git_project_id) {
          await tx.update(juicefsGitProjects).set({ state: 'failed', updatedAt: new Date() }).where(and(
            eq(juicefsGitProjects.id, row.git_project_id), eq(juicefsGitProjects.orgId, row.org_id), isNull(juicefsGitProjects.deletedAt),
          ));
        }
        if (error.hostEffectApplied && row.kind === 'bootstrap') {
          const bootstrapFingerprint = typeof row.expected?.bootstrapConfigFingerprint === 'string'
            ? row.expected.bootstrapConfigFingerprint : null;
          if (bootstrapFingerprint) await tx.update(juicefsFilesystemBootstraps).set({
            state: 'failed', error: 'successful bootstrap completion requires manual identity verification', updatedAt: new Date(),
          }).where(and(
            eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace()),
            eq(juicefsFilesystemBootstraps.bootstrapConfigFingerprint, bootstrapFingerprint),
          ));
        }
        await tx.update(juicefsVolumeOperations).set({
          state: 'uncertain', error: error.fenceError,
          manualRequiredAt: new Date(), manualResolution: row.kind === 'attach' ? 'attachment_transport' : 'namespace_mutation',
          updatedAt: new Date(),
        }).where(and(
          eq(juicefsVolumeOperations.id, row.id),
          eq(juicefsVolumeOperations.commandId, row.command_id),
          eq(juicefsVolumeOperations.state, 'dispatched'),
        ));
      });
    }
    if (transactionCommitted) for (const postCommit of postCommitCallbacks) postCommit();
  }
  if (terminal.length) console.log(`[reconciler] reconciled ${terminal.length} JuiceFS operation command(s)`);
}

/** Reissue the same stable operation only after its prior completion became
 * ambiguous. Host commands are idempotent by operation ID; a new command ID is
 * the next fence, never a speculative resource operation. */
export async function replayUncertainJuicefsOperations(): Promise<void> {
  const rows = await db.execute(sql`
    SELECT o.id, o.org_id, o.volume_id, o.target_volume_id, o.kind, o.attachment_id, o.host_id, o.command_id, c.op, c.payload, c.sandbox_id
      FROM ${juicefsVolumeOperations} o JOIN ${hostCommands} c ON c.id = o.command_id
     WHERE o.state = 'uncertain' AND o.manual_required_at IS NULL
       -- Bounded. Without this the loop was unbounded in both directions: a
       -- status command that itself keeps failing is classified ambiguous, so
       -- the operation returned to 'uncertain' and was replayed for ever.
       AND o.attempt < ${JUICEFS_OPERATION_MAX_ATTEMPTS}
       -- Growing backoff with a stable per-operation offset. The interval is
       -- 15/30/60/120/240s by attempt (see juicefsRetryBackoffSeconds), and
       -- hashtext(o.id) & 31 spreads a burst that failed in the same
       -- millisecond across ~half a minute instead of waking it in lockstep.
       -- Bitwise & on bigint is defined for negative inputs too: no abs() overflow.
       AND o.updated_at < NOW() - make_interval(secs =>
             LEAST(${JUICEFS_RETRY_BASE_SECONDS}::double precision
                     * POWER(2, GREATEST(o.attempt - 1, 0)), ${JUICEFS_RETRY_MAX_SECONDS}::double precision)
             -- No jitter on the FIRST re-drive. That is the one that converged
             -- 122 of 178 commands in the measured run, and delaying it buys
             -- nothing: a burst smaller than the per-cycle LIMIT goes out in
             -- one cycle either way, and a burst larger than it is already
             -- spread by the limit. Jitter exists to stop the same head of the
             -- queue re-forming the identical burst on every later cycle and
             -- starving the tail, which is an attempt>=2 problem.
             + CASE WHEN o.attempt > 1
                    THEN (hashtext(o.id)::bigint & ${JUICEFS_RETRY_JITTER_SECONDS - 1})::double precision
                    ELSE 0 END)
       -- Do not spend the attempt budget on a host that cannot answer. A
       -- status command enqueued at a dead agent only sits 'pending', but it
       -- still burns an attempt, so a host outage longer than the budget would
       -- have manufactured stuck operations out of a host incident.
       AND EXISTS (SELECT 1 FROM ${hosts} h
                    WHERE h.id = o.host_id AND h.last_heartbeat > NOW() - INTERVAL '60 seconds')
     ORDER BY o.updated_at LIMIT 25
  `) as Array<{ id: string; org_id: string; volume_id: string | null; target_volume_id: string | null; kind: string; attachment_id: string | null; host_id: string | null; command_id: string; op: string; payload: Record<string, unknown>; sandbox_id: string | null }>;
  for (const row of rows) if (row.host_id) await db.transaction(async (tx) => {
    const cancellingUnmaterializedCreate = row.kind === 'create' && row.payload?.cancelUnmaterialized === true;
    if (cancellingUnmaterializedCreate) {
      const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
        .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
      if (!epoch || epoch.rootsFencedAt || !['manual_required', 'quiescing'].includes(epoch.state)
        || epoch.incidentId !== row.payload.filesystemRecoveryIncidentId || epoch.leaseId !== row.payload.filesystemRecoveryLeaseId
        || epoch.sourceHostId !== row.payload.filesystemRecoverySourceHostId) return;
    }
    // Recovery competes with admission/completion for the same durable
    // resources. Take their org -> volume -> attachment -> operation order;
    // holding the operation while waiting for its attachment deadlocks a
    // completion holding the attachment while waiting for this operation.
    await lockJuicefsVolumeOrgInTransaction(tx, row.org_id);
    const volumeIds = [...new Set([row.volume_id, row.target_volume_id].filter((id): id is string => Boolean(id)))].sort();
    if (volumeIds.length) await tx.select({ id: volumes.id }).from(volumes)
      .where(inArray(volumes.id, volumeIds)).orderBy(sql`${volumes.id} ASC`).for('update');
    if (row.attachment_id) await tx.select({ id: volumeAttachments.id }).from(volumeAttachments)
      .where(eq(volumeAttachments.id, row.attachment_id)).for('update');
    const [op] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, row.id)).limit(1).for('update');
    if (!op || op.state !== 'uncertain' || op.manualRequiredAt || op.commandId !== row.command_id || op.hostId !== row.host_id) return;
    const historicalTombstoneProof = op.kind === 'delete' && row.payload?.historicalTombstoneProof === true;
    if (historicalTombstoneProof) {
      const expected = (op.expected as Record<string, unknown> | null) ?? {};
      const fingerprint = await readyJuicefsConfigFingerprint();
      const [volume] = op.volumeId ? await tx.select().from(volumes).where(eq(volumes.id, op.volumeId)).limit(1).for('update') : [];
      const [owner] = op.volumeId ? await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations)
        .where(and(eq(juicefsVolumeOperations.volumeId, op.volumeId), ne(juicefsVolumeOperations.id, op.id), inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']))).limit(1).for('update') : [];
      if (!fingerprint || !volume || owner || volume.orgId !== op.orgId || volume.driver !== 'juicefs' || !volume.deletedAt || volume.snapshottingAt || volume.juicefsQuotaRecoveryLeaseId || volume.storageConfigFingerprint !== fingerprint || String(volume.generation) !== String(expected.volumeGeneration) || row.payload?.organizationId !== op.orgId || row.payload?.volumeId !== op.volumeId || row.payload?.namespaceFingerprint !== fingerprint || String(row.payload?.volumeGeneration) !== String(expected.volumeGeneration)) return;
    }
    let attachmentEpoch: number | null = null;
    let deletedDetachCleanup = false;
    let retainedDetachCleanup = false;
    let historicalDeletedSandboxDetachCleanup = false;
    let projectionHostId: string | null = null;
    // A checkpoint writer barrier never detaches: dispatch requires an
    // `attached` attachment and both stages leave it attached. Restricting the
    // replay to pending/detaching therefore skipped every retryable quiesce or
    // resume child, so its checkpoint parent stayed `pending` with no manual
    // flag and nothing ever re-drove it. The exact fence is unchanged --
    // `operationCommandId === row.command_id` and the attach epoch below still
    // pin this one command -- so accepting `attached` for exactly these two
    // stages widens nothing beyond the child that was already stranded.
    const checkpointStage = (op.expected as { checkpointStage?: unknown } | null)?.checkpointStage;
    const checkpointBarrier = op.kind === 'quiesce' && (checkpointStage === 'quiesce' || checkpointStage === 'resume');
    const retainedCheckpointCancellation = checkpointBarrier && checkpointStage === 'resume'
      && ((op.expected as Record<string, unknown> | null)?.retainedCheckpointCancellation === true || row.payload?.retainedCheckpointCancellation === true);
    const deletedCheckpointWriter = checkpointBarrier && checkpointStage === 'resume'
      && (retainedCheckpointCancellation || (op.expected as Record<string, unknown> | null)?.checkpointDeletedAttachment === true || row.payload?.checkpointDeletedAttachment === true);
    const replayableStates: Array<'pending' | 'detaching' | 'attached' | 'detached'> = deletedCheckpointWriter
      ? ['detached'] : checkpointBarrier ? ['pending', 'detaching', 'attached'] : ['pending', 'detaching'];
    if (row.attachment_id) {
      const replayExpected = (op.expected as Record<string, unknown> | null) ?? {};
      const historicalProjection = replayExpected.reason === 'sandbox_deleted_historical_attachment';
      attachmentEpoch = Number(historicalProjection ? replayExpected.projectionAttachEpoch : replayExpected.attachEpoch);
      if (!Number.isSafeInteger(attachmentEpoch) || attachmentEpoch <= 0) return;
      const [attachment] = await tx.select({
        hostId: volumeAttachments.hostId,
        volumeId: volumeAttachments.volumeId,
        driver: volumeAttachments.driver,
        mountPath: volumeAttachments.mountPath,
        operationCommandId: volumeAttachments.operationCommandId,
        attachEpoch: volumeAttachments.attachEpoch,
        state: volumeAttachments.state,
        detachedAt: volumeAttachments.detachedAt,
        checkpointLeaseId: volumeAttachments.checkpointLeaseId,
        quotaRepairLeaseId: volumeAttachments.quotaRepairLeaseId,
        sandboxId: volumeAttachments.sandboxId,
      }).from(volumeAttachments).where(eq(volumeAttachments.id, row.attachment_id)).limit(1).for('update');
      if (op.kind === 'detach' && attachment?.detachedAt && attachment.state === 'detached'
        && !attachment.checkpointLeaseId && !attachment.quotaRepairLeaseId) {
        const expected = (op.expected as Record<string, unknown> | null) ?? {};
        historicalDeletedSandboxDetachCleanup = expected.reason === 'sandbox_deleted_historical_attachment'
          && row.payload?.operatorRecovery === true && row.payload?.historicalDeletedSandboxCleanup === true
          && row.payload?.operationId === op.id && row.payload?.organizationId === op.orgId
          && row.payload?.volumeId === op.volumeId && row.payload?.attachmentId === op.attachmentId
          && String(row.payload?.volumeGeneration) === String(expected.volumeGeneration)
          && String(row.payload?.attachEpoch) === String(expected.attachEpoch)
          && String(row.payload?.projectionAttachEpoch) === String(expected.projectionAttachEpoch)
          && row.payload?.cleanupHostId === row.host_id && expected.cleanupHostId === row.host_id
          && typeof expected.projectionHostId === 'string' && row.payload?.projectionHostId === expected.projectionHostId
          && row.payload?.namespaceFingerprint === expected.namespaceFingerprint
          && attachment.volumeId === op.volumeId && attachment.driver === 'juicefs'
          && attachment.sandboxId === expected.sandboxId && attachment.mountPath === expected.mountPath;
        const [guest] = await tx.select({ id: sandboxes.id }).from(sandboxes).where(and(eq(sandboxes.id, attachment.sandboxId),
          eq(sandboxes.orgId, op.orgId), sql`${sandboxes.deletedAt} IS NOT NULL`)).limit(1);
        deletedDetachCleanup = Boolean(guest) && (expected.reason !== 'sandbox_deleted_historical_attachment' || historicalDeletedSandboxDetachCleanup);
        if (deletedDetachCleanup) replayableStates.push('detached');
        if (!deletedDetachCleanup && row.payload?.retainedDetachCleanup === true) {
          const [failedStart] = await tx.select({ id: sandboxes.id }).from(sandboxes).where(and(eq(sandboxes.id, attachment.sandboxId),
            eq(sandboxes.orgId, op.orgId), isNull(sandboxes.deletedAt), eq(sandboxes.state, 'failed-start'))).limit(1);
          const expected = (op.expected as Record<string, unknown> | null) ?? {};
          const [currentVolume] = op.volumeId ? await tx.select({ id: volumes.id, orgId: volumes.orgId, driver: volumes.driver, generation: volumes.generation, storageConfigFingerprint: volumes.storageConfigFingerprint, deletedAt: volumes.deletedAt, snapshottingAt: volumes.snapshottingAt })
            .from(volumes).where(eq(volumes.id, op.volumeId)).limit(1) : [];
          const fingerprint = await readyJuicefsConfigFingerprint();
          const [currentHost] = fingerprint ? await tx.select({ id: hosts.id }).from(hosts).where(and(
            eq(hosts.id, row.host_id!), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(fingerprint),
          )).limit(1) : [];
          retainedDetachCleanup = Boolean(failedStart)
            && row.payload?.retainedDetachCleanup === true && row.payload?.resumeManual === true
            && row.payload?.organizationId === op.orgId && row.payload?.volumeId === op.volumeId
            && String(row.payload?.volumeGeneration) === String(expected.volumeGeneration)
            && row.payload?.attachmentId === op.attachmentId && String(row.payload?.attachEpoch) === String(expected.attachEpoch)
            && attachment.volumeId === op.volumeId && attachment.driver === 'juicefs'
            && attachment.sandboxId === expected.sandboxId && attachment.mountPath === expected.mountPath
            && Boolean(currentHost) && currentVolume?.orgId === op.orgId && currentVolume.driver === 'juicefs' && !currentVolume.snapshottingAt
            && String(currentVolume.generation) === String(expected.volumeGeneration) && currentVolume.storageConfigFingerprint === fingerprint
            && row.payload?.namespaceFingerprint === fingerprint;
          if (retainedDetachCleanup) replayableStates.push('detached');
        }
      }
      // The status command is allowed to resolve only the exact prior export.
      // A late epoch-N receipt cannot move an epoch-N+1 relocation/checkpoint
      // generation merely because both share the durable attachment ID.
      projectionHostId = historicalDeletedSandboxDetachCleanup && typeof replayExpected.projectionHostId === 'string'
        ? replayExpected.projectionHostId : row.host_id;
      if (!attachment || !projectionHostId || attachment.hostId !== projectionHostId
        || attachment.operationCommandId !== row.command_id
        || attachment.attachEpoch !== attachmentEpoch
        || (deletedCheckpointWriter || deletedDetachCleanup || retainedDetachCleanup ? !attachment.detachedAt : attachment.detachedAt)
        || !(replayableStates as string[]).includes(attachment.state)) return;
      if (deletedCheckpointWriter) {
        const [guest] = await tx.select({ id: sandboxes.id }).from(sandboxes).where(and(eq(sandboxes.id, attachment.sandboxId),
          eq(sandboxes.orgId, op.orgId), retainedCheckpointCancellation ? isNull(sandboxes.deletedAt) : sql`${sandboxes.deletedAt} IS NOT NULL`,
          retainedCheckpointCancellation ? eq(sandboxes.state, 'failed-start') : sql`true`)).limit(1);
        if (!guest || !attachment.checkpointLeaseId || attachment.checkpointLeaseId !== (op.expected as Record<string, unknown>)?.checkpointLeaseId) return;
      }
    }
    // Never reissue create/attach/detach/delete/clone after a lost response.
    // The host persists a per-operation receipt/tombstone; status is the only
    // replay command and can prove absence for detach/delete without reviving
    // an attachment or volume from ambiguous evidence.
    const hostOperationId = typeof row.payload?.operationId === 'string' ? row.payload.operationId : row.id;
    // A precondition refusal is the one case where status is the wrong question.
    // The host asserted the operation never began AND retired the started intent
    // it had just written, so there is no receipt to reconstruct: status would
    // find nothing, hold `started` for the manual-resolution grace and then fence
    // the operation `manual_required` -- an operator ticket for work that never
    // happened. Redeliver the original op with its original payload instead,
    // under the same host operation id, so the handler runs from scratch exactly
    // as "replay the same operation" always promised.
    if (op.error === JUICEFS_PRECONDITION_RETRY_PENDING_ERROR && row.op !== 'volume.juicefs_status') {
      const redelivered = await enqueueHostCommand({ hostId: row.host_id!, sandboxId: null, op: row.op, payload: row.payload }, tx);
      await tx.update(juicefsVolumeOperations).set({
        commandId: redelivered, state: 'dispatched', attempt: op.attempt + 1, error: null, updatedAt: new Date(),
      }).where(and(eq(juicefsVolumeOperations.id, op.id), eq(juicefsVolumeOperations.state, 'uncertain'),
        eq(juicefsVolumeOperations.commandId, row.command_id)));
      wakeHost(row.host_id!);
      return;
    }
    const commandId = await enqueueHostCommand({ hostId: row.host_id!, sandboxId: null, op: 'volume.juicefs_status', payload: {
      operationId: hostOperationId, kind: retainedCheckpointCancellation ? 'checkpoint_resume' : row.kind, ...(retainedDetachCleanup || retainedCheckpointCancellation ? { resumeManual: true } : {}), ...(deletedCheckpointWriter && !retainedCheckpointCancellation ? { checkpointDeletedAttachment: true } : {}),
      ...(historicalTombstoneProof ? { resumeManual: true, historicalTombstoneProof: true, organizationId: op.orgId, volumeId: op.volumeId, volumeGeneration: (op.expected as Record<string, unknown>)?.volumeGeneration, namespaceFingerprint: row.payload.namespaceFingerprint } : {}),
      ...(retainedCheckpointCancellation ? { retainedCheckpointCancellation: true } : {}),
      ...(deletedDetachCleanup ? { deletedDetachCleanup: true } : {}),
      ...(historicalDeletedSandboxDetachCleanup ? { resumeManual: true, operatorRecovery: true, historicalDeletedSandboxCleanup: true,
        organizationId: op.orgId, volumeId: op.volumeId, volumeGeneration: (op.expected as Record<string, unknown>)?.volumeGeneration,
        namespaceFingerprint: (op.expected as Record<string, unknown>)?.namespaceFingerprint, attachmentId: op.attachmentId,
        attachEpoch: (op.expected as Record<string, unknown>)?.attachEpoch,
        projectionAttachEpoch: (op.expected as Record<string, unknown>)?.projectionAttachEpoch,
        cleanupHostId: row.host_id, projectionHostId: (op.expected as Record<string, unknown>)?.projectionHostId } : {}),
      ...(retainedDetachCleanup ? { retainedDetachCleanup: true } : {}),
      ...(retainedDetachCleanup ? { organizationId: op.orgId, volumeId: op.volumeId,
        volumeGeneration: (op.expected as Record<string, unknown>)?.volumeGeneration,
        namespaceFingerprint: row.payload.namespaceFingerprint, attachmentId: op.attachmentId,
        attachEpoch: (op.expected as Record<string, unknown>)?.attachEpoch } : {}),
      ...(retainedCheckpointCancellation ? { organizationId: op.orgId, volumeId: op.volumeId,
        volumeGeneration: (op.expected as Record<string, unknown>)?.volumeGeneration,
        namespaceFingerprint: row.payload.namespaceFingerprint, attachmentId: op.attachmentId,
        attachEpoch: (op.expected as Record<string, unknown>)?.attachEpoch,
        checkpointLeaseId: (op.expected as Record<string, unknown>)?.checkpointLeaseId,
        quiesceOperationId: (op.expected as Record<string, unknown>)?.quiesceOperationId } : {}),
      ...(cancellingUnmaterializedCreate ? { cancelUnmaterialized: true, organizationId: op.orgId,
        volumeId: op.volumeId, volumeGeneration: (op.expected as Record<string, unknown>)?.volumeGeneration,
        namespaceFingerprint: row.payload.namespaceFingerprint,
        filesystemRecoveryIncidentId: row.payload.filesystemRecoveryIncidentId,
        filesystemRecoveryLeaseId: row.payload.filesystemRecoveryLeaseId,
        filesystemRecoverySourceHostId: row.payload.filesystemRecoverySourceHostId } : {}),
    } }, tx);
    const transitioned = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: op.attempt + 1, error: null, updatedAt: new Date() })
      .where(and(eq(juicefsVolumeOperations.id, row.id), eq(juicefsVolumeOperations.state, 'uncertain'), eq(juicefsVolumeOperations.commandId, row.command_id))).returning({ id: juicefsVolumeOperations.id });
    if (!transitioned.length) return;
    if (row.attachment_id) {
      await tx.update(volumeAttachments).set({ operationCommandId: commandId, updatedAt: new Date() })
        .where(and(
          eq(volumeAttachments.id, row.attachment_id),
          eq(volumeAttachments.hostId, historicalDeletedSandboxDetachCleanup ? projectionHostId! : row.host_id!),
          eq(volumeAttachments.operationCommandId, row.command_id),
          eq(volumeAttachments.attachEpoch, attachmentEpoch!),
          deletedCheckpointWriter || deletedDetachCleanup || retainedDetachCleanup ? sql`${volumeAttachments.detachedAt} IS NOT NULL` : isNull(volumeAttachments.detachedAt), inArray(volumeAttachments.state, replayableStates),
        ));
    }
    wakeHost(row.host_id!);
  });
}

/**
 * The loud end of the bounded retry.
 *
 * TERMINAL MUST BE LOUD. Before this existed, the two ways a JuiceFS operation
 * could stop moving were both silent: `failed` (nothing selected it, no alert,
 * and `deletion_error` was visible only to a client that kept polling a volume
 * the API had already told it was being deleted) and `uncertain` with a fence
 * the replayer refuses (attempt frozen, replayed never, listed nowhere an
 * operator looks by default). This pass is the single place an operation is
 * allowed to stop, and it is required to say so three ways at once:
 *
 *   1. an alert   -- `captureMessage` at `error`, one alertKey per CLASS so a
 *                    burst is N events on one issue rather than N issues, which
 *                    is how an alert earns being muted;
 *   2. a state    -- either today's terminal `failed` with the resource
 *                    released (so a tenant can still re-issue the request
 *                    themselves), or `manual_required_at` +
 *                    `manual_resolution = 'retry_exhausted'`, which
 *                    `/internal/admin/juicefs` already counts and lists;
 *   3. the journal -- a reconciler log line carrying the operation id.
 *
 * Releasing the resource at the bound is deliberate -- the stuck state a tenant
 * can escape themselves beats one only an operator can clear -- but it is
 * allowed ONLY on evidence that the side effect did not happen.
 *
 * That qualifier was missing, and for `delete` it inverted the rule. The
 * release ran unconditionally here, while the in-line terminal branch it was
 * written to mirror is reachable only when the host affirmatively reported
 * `failed`; every other verdict is classified `ambiguous` or `manual_required`
 * upstream and returns before it. In production the two shapes that actually
 * reach the attempt bound -- a reaped `timeout`/`retryable` delete whose status
 * probes keep coming back `JuiceFS operation status is unavailable`, and a
 * receipt held `started` past its grace on a host whose probes time out -- are
 * exactly the unknown ones. So the release fired precisely where it must not:
 * the volume went back to `available`, attachable and re-creatable, over a
 * namespace that may well have been destroyed.
 *
 * The discriminator is `juicefsCompletionEvidence` recomputed on the
 * operation's current command, which is the same classifier the in-line branch
 * trusts. `!done && !ambiguous && !manualRequired` is the host saying the
 * effect did not happen; anything else -- including a command still unanswered
 * -- is unknown and holds the resource behind `manual_required` instead.
 */
export async function retireExhaustedJuicefsOperations(): Promise<number> {
  const stuckSeconds = Math.round(JUICEFS_UNCERTAIN_STUCK_AFTER_MS / 1000);
  const rows = await db.execute(sql`
    SELECT o.id, o.org_id, o.kind, o.volume_id, o.snapshot_id, o.host_id, o.attempt, o.expected,
           (o.attempt >= ${JUICEFS_OPERATION_MAX_ATTEMPTS}) AS budget_spent
      FROM ${juicefsVolumeOperations} o
     WHERE o.state = 'uncertain' AND o.manual_required_at IS NULL
       AND (
         o.attempt >= ${JUICEFS_OPERATION_MAX_ATTEMPTS}
         -- The frozen-attempt case: the replayer's resource fence refuses this
         -- operation, so no attempt bound can ever fire for it. Only retire it
         -- while its host is actually answering -- otherwise a host outage
         -- would manufacture manual fences out of an incident that already
         -- has its own alerting.
         OR (o.updated_at < NOW() - make_interval(secs => ${stuckSeconds}::double precision)
             AND EXISTS (SELECT 1 FROM ${hosts} h
                          WHERE h.id = o.host_id AND h.last_heartbeat > NOW() - INTERVAL '60 seconds'))
       )
     ORDER BY o.updated_at LIMIT 50
  `) as Array<{
    id: string; org_id: string; kind: string; volume_id: string | null; snapshot_id: string | null;
    host_id: string | null; attempt: number; expected: Record<string, unknown> | null; budget_spent: boolean;
  }>;
  let retired = 0;
  for (const row of rows) {
    // Same canonical lock order as admission and completion: org -> volume ->
    // snapshot -> operation. Taking the operation first would deadlock against
    // a completion holding the resource and waiting for this operation.
    const outcome = await db.transaction(async (tx): Promise<'released' | 'manual' | 'held' | 'skipped'> => {
      await lockJuicefsVolumeOrgInTransaction(tx, row.org_id);
      if (row.volume_id) await tx.select({ id: volumes.id }).from(volumes)
        .where(eq(volumes.id, row.volume_id)).for('update');
      if (row.snapshot_id) await tx.select({ id: volumeSnapshots.id }).from(volumeSnapshots)
        .where(eq(volumeSnapshots.id, row.snapshot_id)).for('update');
      const [op] = await tx.select().from(juicefsVolumeOperations)
        .where(eq(juicefsVolumeOperations.id, row.id)).limit(1).for('update');
      if (!op || op.state !== 'uncertain' || op.manualRequiredAt) return 'skipped';
      // The operation may have converged, or been replayed, between the read
      // above and this lock. Re-check the retirement condition under the lock
      // rather than retiring on a stale snapshot.
      const budgetSpent = op.attempt >= JUICEFS_OPERATION_MAX_ATTEMPTS;
      if (!budgetSpent && op.updatedAt.getTime() > Date.now() - JUICEFS_UNCERTAIN_STUCK_AFTER_MS) return 'skipped';
      // Identical to the terminal branch in reconcileJuicefsVolumeOperations:
      // an operation that is retired must land in exactly the state a
      // single-attempt failure landed in before bounded retry existed.
      const failure = 'juicefs_host_command_failed';
      let released = false;
      // Was the side effect PROVEN not to have happened? Read the operation's
      // own command and run it through the same classifier the in-line
      // terminal branch uses, so the two sites cannot drift apart. `op.error`
      // is not usable here: the replayer nulls it on every re-drive, while the
      // host_commands row is the durable fact. A command that is missing, or
      // still unanswered, is unknown -- not a proof of absence.
      const provenNotApplied = await (async () => {
        if (!op.commandId) return false;
        const [cmd] = await tx.select({
          op: hostCommands.op, status: hostCommands.status,
          errorMessage: hostCommands.errorMessage, result: hostCommands.result, payload: hostCommands.payload,
        }).from(hostCommands).where(eq(hostCommands.id, op.commandId)).limit(1);
        if (!cmd) return false;
        const verdict = juicefsCompletionEvidence({
          id: op.id, kind: op.kind, org_id: op.orgId, volume_id: op.volumeId,
          target_volume_id: op.targetVolumeId, attachment_id: op.attachmentId, snapshot_id: op.snapshotId,
          expected: op.expected as Record<string, unknown> | null,
          payload: cmd.payload as Record<string, unknown> | null,
          command_op: cmd.op, command_status: cmd.status,
          result: cmd.result as Record<string, unknown> | null, error_message: cmd.errorMessage,
        });
        return !verdict.done && !verdict.ambiguous && !verdict.manualRequired;
      })();
      if (op.kind === 'delete' && op.volumeId && provenNotApplied) {
        const expectedGeneration = Number((op.expected as Record<string, unknown> | null)?.volumeGeneration);
        const priorState = (op.expected as Record<string, unknown> | null)?.priorState === 'failed' ? 'failed' : 'available';
        if (Number.isSafeInteger(expectedGeneration) && expectedGeneration > 0) {
          const applied = await tx.update(volumes).set({ state: priorState, deletionError: failure, deletionStartedAt: null })
            .where(and(eq(volumes.id, op.volumeId), eq(volumes.orgId, op.orgId), eq(volumes.driver, 'juicefs'),
              eq(volumes.state, 'deleting'), eq(volumes.generation, expectedGeneration), isNull(volumes.deletedAt)))
            .returning({ id: volumes.id });
          released = applied.length === 1;
        }
      } else if (op.kind === 'snapshot_delete' && op.snapshotId && op.volumeId) {
        const applied = await tx.update(volumeSnapshots).set({ state: 'failed', error: failure, stagingCleanupAfter: new Date() })
          .where(and(eq(volumeSnapshots.id, op.snapshotId), eq(volumeSnapshots.volumeId, op.volumeId),
            eq(volumeSnapshots.driver, 'juicefs'), eq(volumeSnapshots.state, 'deleting')))
          .returning({ id: volumeSnapshots.id });
        released = applied.length === 1;
      }
      if (released) {
        const finished = await tx.update(juicefsVolumeOperations).set({
          state: 'failed', error: failure, completedAt: new Date(), updatedAt: new Date(),
        }).where(and(eq(juicefsVolumeOperations.id, op.id), eq(juicefsVolumeOperations.state, 'uncertain'),
          isNull(juicefsVolumeOperations.manualRequiredAt))).returning({ id: juicefsVolumeOperations.id });
        return finished.length ? 'released' : 'skipped';
      }
      // Nothing was released against its own resource. Either the kind owns no
      // volume/snapshot fence, the fence moved on, or -- the case this branch
      // now also carries -- the outcome is simply unknown and releasing would
      // re-advertise a namespace that may already be gone. Never guess a
      // rollback: expose it as a durable operator fence instead, on the surface
      // that already lists them.
      const fenced = await tx.update(juicefsVolumeOperations).set({
        manualRequiredAt: new Date(), manualResolution: JUICEFS_RETRY_EXHAUSTED_RESOLUTION,
        error: JUICEFS_RETRY_EXHAUSTED_ERROR, updatedAt: new Date(),
      }).where(and(eq(juicefsVolumeOperations.id, op.id), eq(juicefsVolumeOperations.state, 'uncertain'),
        isNull(juicefsVolumeOperations.manualRequiredAt))).returning({ id: juicefsVolumeOperations.id });
      if (!fenced.length) return 'skipped';
      // `held` and `manual` land in the same durable state on purpose; they are
      // separated only so the alert can say WHY an operator is being called,
      // and an unknown delete outcome is the more serious of the two.
      return op.kind === 'delete' && op.volumeId && !provenNotApplied ? 'held' : 'manual';
    });
    if (outcome === 'skipped') continue;
    retired += 1;
    const detail = {
      operationId: row.id, kind: row.kind, orgId: row.org_id, volumeId: row.volume_id,
      snapshotId: row.snapshot_id, hostId: row.host_id, attempt: row.attempt,
      budgetSpent: row.budget_spent, maxAttempts: JUICEFS_OPERATION_MAX_ATTEMPTS,
    };
    if (outcome === 'released') {
      console.warn(`[reconciler] JuiceFS ${row.kind} ${row.id} exhausted ${JUICEFS_OPERATION_MAX_ATTEMPTS} attempts; resource released as failed`);
      captureMessage('a JuiceFS lifecycle operation exhausted its bounded retries', 'error',
        { alertKey: JUICEFS_RETRY_EXHAUSTED_ALERT_KEY, ...detail });
    } else if (outcome === 'held') {
      // The retry loop giving up, so it shares the exhausted alert key and the
      // admin counter that keys on JUICEFS_RETRY_EXHAUSTED_ERROR. The message
      // is what differs, because the operator action differs: this volume is
      // not broken, it is unresolved, and resuming it is how that ends.
      console.warn(`[reconciler] JuiceFS ${row.kind} ${row.id} exhausted ${JUICEFS_OPERATION_MAX_ATTEMPTS} attempts with an unknown outcome; the volume is held for operator resolution`);
      captureMessage('a JuiceFS delete exhausted its bounded retries without proving whether it applied; the volume is held', 'error',
        { alertKey: JUICEFS_RETRY_EXHAUSTED_ALERT_KEY, ...detail, outcomeKnown: false });
    } else {
      console.warn(`[reconciler] JuiceFS ${row.kind} ${row.id} is stuck and now requires manual recovery`);
      captureMessage('a JuiceFS lifecycle operation is stuck and cannot be retried or terminalized', 'error',
        { alertKey: JUICEFS_RETRY_STUCK_ALERT_KEY, ...detail });
    }
  }
  return retired;
}

/**
 * Bounded observe-mode usage reconciliation for ready JuiceFS volumes.  The
 * per-volume `juicefsUsageOperationId` is the monotonic receipt fence: at
 * most one host observation can be accepted at a time, so a delayed command
 * cannot regress the projection or its evidence watermark. The time bucket
 * only supplies a restart-stable internal idempotency key; it is not used to
 * order host observations. Disabled evidence mode deliberately schedules
 * nothing, avoiding hidden background filesystem work when the feature is
 * off.
 */
/**
 * How often ONE JuiceFS volume is sampled, and how many samples may be
 * dispatched per reconciler cycle.
 *
 * Usage sampling is one host command per volume, and the command queue is
 * PER HOST — so this path's cost scales linearly with the number of volumes an
 * organization holds, and it saturates the queue long before the filesystem
 * notices. Measured on a tenant holding ~155 volumes: 141 `volume.juicefs_usage`
 * commands in 3.3 minutes (~43/min) against 29 `volume.juicefs_delete` in the
 * same window, and deletes through the public API crawled at 6.0/min.
 *
 * The fixed 15-minute interval was the whole policy, so the rate was whatever
 * the volume count made it. Bound the RATE instead and let the interval follow:
 *
 *   interval = max(15 min, ceil(volumes / JUICEFS_USAGE_SAMPLES_PER_MINUTE))
 *
 * which holds the steady-state dispatch at the budget regardless of scale:
 *
 *   volumes | interval        | commands/min
 *       100 | 17 min          | 5.9
 *     1,000 | 2 h 47 min      | 6.0
 *    10,000 | 27 h 47 min     | 6.0
 *
 * State the cost of that plainly: the RATE is fixed, so the STALENESS is what
 * grows, and past roughly a thousand volumes a 27-hour-old sample is not
 * evidence anybody should price from. The fix at that scale is a batched
 * sample — one command covering many volumes — which needs the host wire and
 * the per-volume operation fence to change together, and is deliberately not
 * folded into this change. Until then this bounds the damage instead of
 * letting one large tenant crowd deletes and attaches off its host's queue.
 */
export const JUICEFS_USAGE_SAMPLES_PER_MINUTE = 6;
export const JUICEFS_USAGE_MIN_INTERVAL_MINUTES = 15;
/** Reconciler cycles per minute (cycle=10s), i.e. how the budget is spread. */
const JUICEFS_USAGE_CYCLES_PER_MINUTE = 6;

// The batched plan, for a fleet whose hosts accept `volume.juicefs_usage_batch`.
//
// The per-volume plan above holds the COMMAND rate at 6/min and lets the
// interval grow, which fixes the queue crowding by paying for it in staleness:
// 1,000 volumes reach a 2h47m interval and 10,000 reach 27h47m, and a sample
// that old is not evidence anyone should price from. Batching breaks that
// trade -- one command carries up to 32 volumes, so the same command budget
// moves 32x the samples:
//
//   volumes | batched interval | commands/min
//       100 | 15 min (floor)   | 0.2
//     1,000 | 16 min           | ~2.0
//    10,000 | 2 h 37 min       | ~2.0
//
// Say the remaining cost plainly rather than implying this scales for ever: at
// 10,000 volumes the binding constraint is no longer the queue but the metadata
// engine, since every sample walks its volume's subtree and the entries run
// serially. The one-in-flight fence below is what keeps that honest -- the
// planned interval is a budget, and a host slower than the budget simply
// stretches it instead of queueing batches behind itself.
export const JUICEFS_USAGE_BATCH_MAX_ENTRIES = 32;
/** How far down the global queue to look for an org that may be sampled. Bounded
 * so an ineligible tenant cannot cost an unbounded scan, and larger than one
 * batch so a single such tenant cannot hide every eligible volume behind it. */
export const JUICEFS_USAGE_BATCH_HEAD_SCAN = 200;
export const JUICEFS_USAGE_BATCH_DISPATCHES_PER_MINUTE = 2;

export function juicefsUsageBatchSamplingPlan(volumeCount: number): { intervalMinutes: number; maxEntries: number } {
  const volumes = Number.isFinite(volumeCount) && volumeCount > 0 ? Math.floor(volumeCount) : 0;
  const perMinute = JUICEFS_USAGE_BATCH_MAX_ENTRIES * JUICEFS_USAGE_BATCH_DISPATCHES_PER_MINUTE;
  return {
    intervalMinutes: Math.max(JUICEFS_USAGE_MIN_INTERVAL_MINUTES, Math.ceil(volumes / perMinute)),
    maxEntries: JUICEFS_USAGE_BATCH_MAX_ENTRIES,
  };
}

/** Per-host spacing for batch dispatch. In-process like the failure backoff
 * above: this is rate control, and correctness never depends on it. */
const juicefsUsageBatchLastDispatch = new Map<string, number>();

export function juicefsUsageBatchDispatchDue(hostId: string, nowMs = Date.now()): boolean {
  const last = juicefsUsageBatchLastDispatch.get(hostId);
  const spacingMs = 60_000 / JUICEFS_USAGE_BATCH_DISPATCHES_PER_MINUTE;
  if (last !== undefined && last > nowMs - spacingMs) return false;
  juicefsUsageBatchLastDispatch.set(hostId, nowMs);
  return true;
}

/** Test-only: clear the in-process batch dispatch spacing. */
export function __resetJuicefsUsageBatchSpacing(): void { juicefsUsageBatchLastDispatch.clear(); }

export function juicefsUsageSamplingPlan(volumeCount: number): { intervalMinutes: number; perCycleLimit: number } {
  const volumes = Number.isFinite(volumeCount) && volumeCount > 0 ? Math.floor(volumeCount) : 0;
  return {
    intervalMinutes: Math.max(JUICEFS_USAGE_MIN_INTERVAL_MINUTES, Math.ceil(volumes / JUICEFS_USAGE_SAMPLES_PER_MINUTE)),
    perCycleLimit: Math.max(1, Math.ceil(JUICEFS_USAGE_SAMPLES_PER_MINUTE / JUICEFS_USAGE_CYCLES_PER_MINUTE)),
  };
}

/**
 * A sample that FAILED must not be re-dispatched on the next 10-second cycle.
 *
 * The failure path clears juicefsUsageOperationId and deliberately leaves
 * usage_reconciled_at alone — it is a public field meaning "last COMPLETED
 * reconciliation" and must not be stamped by a failure. That left a volume
 * whose sample keeps failing eligible again immediately, for ever, which is the
 * multiplier that turned a steady ~10/min into the 43/min that was measured.
 *
 * In-process, so a control-plane restart costs at most one extra attempt per
 * volume. This is rate control, not a fence: correctness never depends on it.
 */
const juicefsUsageDeferredUntil = new Map<string, number>();
const JUICEFS_USAGE_FAILURE_BACKOFF_MS = 15 * 60_000;

export function deferJuicefsUsageSample(volumeId: string, nowMs = Date.now()): void {
  juicefsUsageDeferredUntil.set(volumeId, nowMs + JUICEFS_USAGE_FAILURE_BACKOFF_MS);
}

export function juicefsUsageSampleDeferred(volumeId: string, nowMs = Date.now()): boolean {
  const until = juicefsUsageDeferredUntil.get(volumeId);
  if (until === undefined) return false;
  if (until <= nowMs) { juicefsUsageDeferredUntil.delete(volumeId); return false; }
  return true;
}

/** Test-only: clear the in-process usage backoff. */
export function __resetJuicefsUsageBackoff(): void { juicefsUsageDeferredUntil.clear(); }

/** The per-volume path, unchanged, for a host that does not accept a batch.
 * A mixed fleet runs both: this is what a v0 host keeps receiving. */
async function dispatchJuicefsUsagePerVolume(
  selectedHost: typeof hosts.$inferSelect, fingerprint: string, limit: number,
): Promise<number> {
  const [sampled] = await db.execute(sql`
    SELECT count(*)::int AS count FROM ${volumes}
     WHERE driver = 'juicefs' AND state = 'available' AND deleted_at IS NULL
  `) as unknown as Array<{ count: number }>;
  const plan = juicefsUsageSamplingPlan(Number(sampled?.count ?? 0));
  const staleBefore = new Date(Date.now() - plan.intervalMinutes * 60_000);
  const candidates = await db.select().from(volumes).where(and(
    eq(volumes.driver, 'juicefs'), eq(volumes.state, 'available'), isNull(volumes.deletedAt),
    isNull(volumes.juicefsUsageOperationId),
    // A bare Date interpolated into a `sql` template is bound with drizzle's
    // noop encoder, so postgres-js reaches Buffer.byteLength(Date) and throws
    // before the query is ever sent. cycle() is a flat await chain, so that
    // throw took out every reconciler step after this one. Typed lt() encodes
    // the timestamp properly; keep comparisons on Date columns in operators.
    or(isNull(volumes.usageReconciledAt), lt(volumes.usageReconciledAt, staleBefore)),
    // NULLS FIRST, EXPLICITLY. `usage_reconciled_at IS NULL` means "never
    // observed at all", which is the OLDEST a volume can be — but Postgres
    // orders ASC NULLS LAST by default, so a bare `ORDER BY usage_reconciled_at`
    // put never-sampled volumes LAST, behind every volume that already has a
    // reading. With perCycleLimit fixed at 1, a tenant that bulk-creates (the
    // rate limits allow 1,000/min) builds a backlog that a newly-created volume
    // then queues behind in its entirety: simulated against this exact predicate
    // and limit, a new volume's FIRST usage sample was delayed 0.3 h at 200
    // volumes, 2.4 h at 1,000 and 5.1 h at 2,000, versus immediately once the
    // never-sampled volume sorts first. It is the one candidate whose usage is
    // completely unknown, so it is the one that must not wait.
  )).orderBy(sql`${volumes.usageReconciledAt} ASC NULLS FIRST`)
    // Read past the per-cycle limit, then take eligible volumes up to it. With
    // perCycleLimit of 1, a single volume whose org cannot be sampled sat at the
    // head of the queue and the cycle dispatched nothing -- every cycle, for as
    // long as that volume stayed there, starving every eligible tenant behind it.
    .limit(Math.max(Math.min(Math.max(limit, 0), plan.perCycleLimit), JUICEFS_USAGE_BATCH_HEAD_SCAN));
  const eligible = candidates
    .filter((candidate) => juicefsBillingEvidenceEnabled(candidate.orgId)
      && candidate.storageConfigFingerprint === fingerprint && candidate.inodeQuota)
    .slice(0, Math.min(Math.max(limit, 0), plan.perCycleLimit));
  const bucket = Math.floor(Date.now() / (15 * 60_000));
  let scheduled = 0;
  for (const candidate of eligible) {
    if (juicefsUsageSampleDeferred(candidate.id)) continue;
    const hostId = await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId);
      const [volume] = await tx.select().from(volumes).where(and(eq(volumes.id, candidate.id), eq(volumes.orgId, candidate.orgId))).limit(1).for('update');
      if (!volume || volume.driver !== 'juicefs' || volume.state !== 'available' || volume.deletedAt || volume.deletionStartedAt
        || volume.snapshottingAt || volume.writeLocked || volume.juicefsResizeOperationId
        || volume.storageConfigFingerprint !== fingerprint || volume.juicefsUsageOperationId || !volume.inodeQuota
        || (volume.usageReconciledAt && volume.usageReconciledAt > staleBefore)) return null;
      const activeIncoming = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
        or(eq(juicefsVolumeOperations.volumeId, volume.id), eq(juicefsVolumeOperations.targetVolumeId, volume.id)),
        inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete']),
        inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
      )).limit(1).for('update');
      if (activeIncoming.length) return null;
      const [host] = await tx.select().from(hosts).where(and(eq(hosts.id, selectedHost.id), eq(hosts.state, 'ready'),
        sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(fingerprint))).limit(1).for('update');
      if (!host || !hostSupportsJuicefs(host, fingerprint)) return null;
      const clientRequest = { volumeId: volume.id, background: true };
      const created = await getOrCreateJuicefsOperation(tx, {
        orgId: volume.orgId, kind: 'usage', idempotencyKey: `system-usage:${volume.id}:${volume.generation}:${bucket}`,
        request: clientRequest,
        expected: { clientRequest, volumeId: volume.id, quotaBytes: volume.sizeGb * 1024 ** 3, inodeQuota: volume.inodeQuota, volumeGeneration: volume.generation },
        volumeId: volume.id, hostId: host.id,
      });
      if (!created.created) return null;
      const claimed = await tx.update(volumes).set({ juicefsUsageOperationId: created.row.id })
        .where(and(eq(volumes.id, volume.id), isNull(volumes.juicefsUsageOperationId))).returning({ id: volumes.id });
      if (!claimed.length) return null;
      const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_usage', payload: {
        operationId: created.row.id, volumeId: volume.id, organizationId: volume.orgId,
        quotaBytes: volume.sizeGb * 1024 ** 3, inodeQuota: volume.inodeQuota,
        volumeGeneration: volume.generation, namespaceFingerprint: fingerprint,
      } }, tx);
      await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
        .where(and(eq(juicefsVolumeOperations.id, created.row.id), eq(juicefsVolumeOperations.state, 'pending')));
      return host.id;
    });
    if (hostId) { scheduled++; wakeHost(hostId); }
  }
  return scheduled;
}

/** The batched path. One command, one org, up to 32 volumes, N operation rows.
 *
 * Batching is PER ORG so the whole claim runs under one org advisory lock, in
 * the same order admission and completion take it (org -> volume -> operation).
 * The measured problem was one large tenant crowding its own host's queue, and
 * an org-sized batch covers it without introducing a multi-org lock shape on a
 * path that has only ever held one.
 *
 * Every volume keeps its own operation row, its own idempotency key and its own
 * `juicefsUsageOperationId` claim. Only the COMMAND is shared, so the fence, the
 * evidence record and the completion logic are all untouched by batching. */
async function dispatchJuicefsUsageBatch(
  selectedHost: typeof hosts.$inferSelect, fingerprint: string,
): Promise<number> {
  if (!juicefsUsageBatchDispatchDue(selectedHost.id)) return 0;
  const [sampled] = await db.execute(sql`
    SELECT count(*)::int AS count FROM ${volumes}
     WHERE driver = 'juicefs' AND state = 'available' AND deleted_at IS NULL
  `) as unknown as Array<{ count: number }>;
  const plan = juicefsUsageBatchSamplingPlan(Number(sampled?.count ?? 0));
  const staleBefore = new Date(Date.now() - plan.intervalMinutes * 60_000);
  const stale = () => and(
    eq(volumes.driver, 'juicefs'), eq(volumes.state, 'available'), isNull(volumes.deletedAt),
    isNull(volumes.juicefsUsageOperationId),
    or(isNull(volumes.usageReconciledAt), lt(volumes.usageReconciledAt, staleBefore)),
  );
  // The head candidate picks the ORG, by the same ordering the per-volume path
  // uses -- NULLS FIRST, so a never-sampled volume is still the first thing
  // sampled anywhere in the fleet rather than queued behind every volume that
  // already has a reading.
  //
  // Read SEVERAL heads, not one, and take the first whose org may actually be
  // sampled. A single head belonging to an org without the evidence grant made
  // the whole cycle dispatch nothing and then do it again next cycle: one
  // ineligible tenant at the head of the queue starved every eligible tenant
  // behind it, indefinitely.
  const heads = await db.select().from(volumes).where(stale())
    .orderBy(sql`${volumes.usageReconciledAt} ASC NULLS FIRST`).limit(JUICEFS_USAGE_BATCH_HEAD_SCAN);
  const head = heads.find((candidate) => juicefsBillingEvidenceEnabled(candidate.orgId));
  if (!head) return 0;
  const bucket = Math.floor(Date.now() / (15 * 60_000));

  const dispatched = await db.transaction(async (tx) => {
    await lockJuicefsVolumeOrgInTransaction(tx, head.orgId);
    // ONE batch in flight per host. Checked inside the transaction and after
    // the host row lock below, or two reconciler cycles can both pass it.
    const candidates = await tx.select().from(volumes)
      .where(and(stale(), eq(volumes.orgId, head.orgId)))
      .orderBy(sql`${volumes.usageReconciledAt} ASC NULLS FIRST`).limit(plan.maxEntries);
    if (!candidates.length) return 0;
    const [host] = await tx.select().from(hosts).where(and(
      eq(hosts.id, selectedHost.id), eq(hosts.state, 'ready'),
      sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsUsageBatchHostSqlGate(fingerprint),
    )).limit(1).for('update');
    if (!host || !hostSupportsJuicefsUsageBatch(host, fingerprint)) return 0;
    const [inFlight] = await tx.execute(sql`
      SELECT 1 AS present FROM ${hostCommands}
       WHERE host_id = ${host.id} AND op = 'volume.juicefs_usage_batch' AND finished_at IS NULL
       LIMIT 1
    `) as unknown as Array<{ present: number }>;
    if (inFlight) return 0;

    const entries: Array<Record<string, unknown>> = [];
    const operationIds: string[] = [];
    for (const candidate of candidates) {
      if (!juicefsBillingEvidenceEnabled(candidate.orgId) || candidate.storageConfigFingerprint !== fingerprint || !candidate.inodeQuota) continue;
      if (juicefsUsageSampleDeferred(candidate.id)) continue;
      // Re-read under the row lock. A volume that moved on is SKIPPED, never a
      // reason to abandon the batch: the others are still worth sampling.
      const [volume] = await tx.select().from(volumes)
        .where(and(eq(volumes.id, candidate.id), eq(volumes.orgId, candidate.orgId))).limit(1).for('update');
      if (!volume || volume.driver !== 'juicefs' || volume.state !== 'available' || volume.deletedAt || volume.deletionStartedAt
        || volume.snapshottingAt || volume.writeLocked || volume.juicefsResizeOperationId
        || volume.storageConfigFingerprint !== fingerprint || volume.juicefsUsageOperationId || !volume.inodeQuota
        || (volume.usageReconciledAt && volume.usageReconciledAt > staleBefore)) continue;
      const activeIncoming = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
        or(eq(juicefsVolumeOperations.volumeId, volume.id), eq(juicefsVolumeOperations.targetVolumeId, volume.id)),
        inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete']),
        inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
      )).limit(1).for('update');
      if (activeIncoming.length) continue;
      const clientRequest = { volumeId: volume.id, background: true };
      // Identical key, request and expected to the per-volume path: batching
      // must not change what an operation IS, only how it is carried.
      const created = await getOrCreateJuicefsOperation(tx, {
        orgId: volume.orgId, kind: 'usage', idempotencyKey: `system-usage:${volume.id}:${volume.generation}:${bucket}`,
        request: clientRequest,
        expected: { clientRequest, volumeId: volume.id, quotaBytes: volume.sizeGb * 1024 ** 3, inodeQuota: volume.inodeQuota, volumeGeneration: volume.generation },
        volumeId: volume.id, hostId: host.id,
      });
      if (!created.created) continue;
      const claimed = await tx.update(volumes).set({ juicefsUsageOperationId: created.row.id })
        .where(and(eq(volumes.id, volume.id), isNull(volumes.juicefsUsageOperationId))).returning({ id: volumes.id });
      if (!claimed.length) continue;
      operationIds.push(created.row.id);
      entries.push({
        operationId: created.row.id, volumeId: volume.id,
        quotaBytes: volume.sizeGb * 1024 ** 3, inodeQuota: volume.inodeQuota,
        volumeGeneration: volume.generation,
      });
    }
    if (!entries.length) return 0;
    const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_usage_batch', payload: {
      batchId: `jfub_${ulid()}`, version: JUICEFS_USAGE_BATCH_WIRE_VERSION,
      organizationId: head.orgId, namespaceFingerprint: fingerprint, entries,
    } }, tx);
    await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
      .where(and(inArray(juicefsVolumeOperations.id, operationIds), eq(juicefsVolumeOperations.state, 'pending')));
    return entries.length;
  });
  if (dispatched) wakeHost(selectedHost.id);
  return dispatched;
}

export async function reconcileScheduledJuicefsUsage(limit = 20): Promise<number> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return 0;
  // Prefer a batch-capable host, so a mixed fleet converges on batching rather
  // than alternating with whichever host beat most recently.
  const [selectedHost] = await db.select().from(hosts).where(and(
    eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(fingerprint),
  )).orderBy(sql`${hosts.juicefsUsageBatchV} DESC`, sql`${hosts.lastHeartbeat} DESC`).limit(1);
  if (!selectedHost || !hostSupportsJuicefs(selectedHost, fingerprint)) return 0;
  // One switch withdraws batching fleet-wide without redeploying a host.
  if (process.env.PT_JUICEFS_USAGE_BATCH_DISABLED !== '1'
    && hostSupportsJuicefsUsageBatch(selectedHost, fingerprint)) {
    return dispatchJuicefsUsageBatch(selectedHost, fingerprint);
  }
  return dispatchJuicefsUsagePerVolume(selectedHost, fingerprint, limit);
}

type JuicefsJoinResult = {
  filesystemUuid: string;
  bootstrapConfigFingerprint: string;
  configFingerprint: string;
  storageIdentityHash: string;
};

/** The join result intentionally contains only the already-durable filesystem
 * UUID plus non-secret bootstrap/full fingerprints. A mount path, metadata
 * URL and object-store coordinates are never accepted at this CP boundary. */
export function safeJuicefsJoinResult(
  result: Record<string, unknown> | null | undefined,
  filesystemUuid: string,
  bootstrapConfigFingerprint: string,
  configFingerprint: string,
  storageIdentityHash: string,
): JuicefsJoinResult | null {
  const value = result ?? {};
  const uuid = typeof value.filesystemUuid === 'string' ? value.filesystemUuid.toLowerCase() : '';
  const fingerprint = typeof value.bootstrapConfigFingerprint === 'string' ? value.bootstrapConfigFingerprint : '';
  const fullFingerprint = typeof value.configFingerprint === 'string' ? value.configFingerprint : '';
  const storageHash = typeof value.storageIdentityHash === 'string' ? value.storageIdentityHash : '';
  if (uuid !== filesystemUuid.toLowerCase() || fingerprint !== bootstrapConfigFingerprint || fullFingerprint !== configFingerprint
    || storageHash !== storageIdentityHash || !/^[0-9a-f]{64}$/.test(fullFingerprint) || !/^[0-9a-f]{64}$/.test(storageHash)) return null;
  return { filesystemUuid: uuid, bootstrapConfigFingerprint: fingerprint, configFingerprint: fullFingerprint, storageIdentityHash: storageHash };
}

type JuicefsJoinCompletion =
  | { kind: 'succeeded'; result: Record<string, unknown> }
  | { kind: 'failed' }
  | { kind: 'uncertain' };

/** A join is its own durable desired state, not a tenant volume lifecycle
 * operation. Its status receipt has the same operation-id fencing as volume
 * status, but is deliberately narrower: no tenant ID or volume identifiers
 * are meaningful for a host-only mount enrollment. */
function juicefsJoinCompletion(
  commandOp: string,
  commandStatus: string,
  result: Record<string, unknown> | null,
  operationId: string,
): JuicefsJoinCompletion {
  if (commandOp !== 'volume.juicefs_status') {
    if (commandStatus === 'done' && result && typeof result === 'object') return { kind: 'succeeded', result };
    return commandStatus === 'failed' ? { kind: 'failed' } : { kind: 'uncertain' };
  }
  const receipt = result ?? {};
  if (commandStatus !== 'done' || receipt.operationId !== operationId || receipt.kind !== 'join' || typeof receipt.state !== 'string') {
    return { kind: 'uncertain' };
  }
  if (receipt.state === 'failed') return { kind: 'failed' };
  if (receipt.state !== 'succeeded' || receipt.commandOp !== 'volume.juicefs_join' || !receipt.result || typeof receipt.result !== 'object' || Array.isArray(receipt.result)) {
    return { kind: 'uncertain' };
  }
  return { kind: 'succeeded', result: receipt.result as Record<string, unknown> };
}

/**
 * After the sole formatter records a ready identity, converge every fresh
 * Development host through a *non-formatting* join. A fresh host begins v0;
 * this dispatcher never treats that as a compatible mount, never sends the
 * raw storage configuration, and never allows a join result to qualify the
 * host until its next heartbeat advertises the exact scheduler fingerprint.
 *
 * `operation_id` is stable per namespace/host. A host restart, lost response,
 * or later upgraded host therefore replays a join receipt instead of racing a
 * second format or allocating a new filesystem identity.
 */
// Automatic re-drives of an exhausted join receipt before the enrollment is
// handed to an operator. Deliberately small: a join that fails this many times
// is failing for a reason a retry will not change, and an unbounded re-drive
// would just be the 307-attempt spin this replaced, with extra host commands.
const JOIN_REDRIVE_MAX_ATTEMPTS = 8;

// One line per host per interval for an enrollment that needs an operator.
const STUCK_JOIN_LOG_INTERVAL_MS = 10 * 60_000;
const stuckJoinLogged = new Map<string, number>();

export async function reconcileJuicefsHostEnrollments(): Promise<void> {
  // Default-off gates suppress all background mount enrollment. Existing
  // desired state is preserved for a later explicit re-enable, but no host is
  // mutated merely because the control plane restarted.
  const grantsEnabled = juicefsVolumeGrantsActive();
  const [recoveryAtStart] = await db.select({ state: juicefsFilesystemRecoveryEpochs.state }).from(juicefsFilesystemRecoveryEpochs)
    .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1);
  if (!grantsEnabled && (!recoveryAtStart || recoveryAtStart.state === 'completed')) return;

  const [bootstrap] = await db.select({
    state: juicefsFilesystemBootstraps.state,
    filesystemUuid: juicefsFilesystemBootstraps.filesystemUuid,
    bootstrapConfigFingerprint: juicefsFilesystemBootstraps.bootstrapConfigFingerprint,
    configFingerprint: juicefsFilesystemBootstraps.configFingerprint,
    storageIdentityHash: juicefsFilesystemBootstraps.storageIdentityHash,
  }).from(juicefsFilesystemBootstraps)
    .where(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace())).limit(1);
  if (!bootstrap || bootstrap.state !== 'ready' || !bootstrap.filesystemUuid || !bootstrap.configFingerprint || !bootstrap.storageIdentityHash) return;

  const schedulerFingerprint = await readyJuicefsConfigFingerprint();
  // A CP configuration mismatch cannot be repaired by a host join. Keep hosts
  // v0/unschedulable and wait for the explicit configuration correction.
  if (!schedulerFingerprint) return;

  const candidates = await db.select({
    id: hosts.id,
    juicefsVolumeV: hosts.juicefsVolumeV,
    juicefsConfigFingerprint: hosts.juicefsConfigFingerprint,
    juicefsBootstrapV: hosts.juicefsBootstrapV,
    juicefsBootstrapConfigFingerprint: hosts.juicefsBootstrapConfigFingerprint,
  }).from(hosts).where(and(
    eq(hosts.state, 'ready'),
    sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
    // A joined mount is already converged. A v0 host gets a join only after
    // proving the same root-only carrier that was required for formatting.
    or(
      juicefsHostSqlGate(schedulerFingerprint),
      juicefsBootstrapHostSqlGate(bootstrap.bootstrapConfigFingerprint),
    ),
  )).limit(100);

  // Re-driven after the per-host transactions: resumeJuicefsHostJoin owns its
  // own transaction and re-checks the whole command lineage itself, so it must
  // not be called from inside one of these.
  const stuckJoins: Array<{ hostId: string; operationId: string }> = [];

  for (const host of candidates) {
    await db.transaction(async (tx) => {
      // Membership and mount availability are separate facts. A root incident
      // deliberately retracts v3 capability, but still needs the previously
      // proved membership to dispatch cleanup and repair to that exact host.
      const [recovery] = await tx.select({ state: juicefsFilesystemRecoveryEpochs.state }).from(juicefsFilesystemRecoveryEpochs)
        .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('share');
      const recovering = recovery && recovery.state !== 'completed';
      const mounted = hostSupportsJuicefs(host, schedulerFingerprint);
      const carrier = hostSupportsJuicefsBootstrap(host, bootstrap.bootstrapConfigFingerprint);
      if (!mounted && !carrier) return;
      const existing = await tx.select().from(juicefsHostEnrollments).where(and(
        eq(juicefsHostEnrollments.namespace, juicefsNamespace()),
        eq(juicefsHostEnrollments.hostId, host.id),
      )).limit(1).for('update');
      let enrollment = existing[0];
      if (!enrollment) {
        if (recovering && !mounted) return;
        const [inserted] = await tx.insert(juicefsHostEnrollments).values({
          namespace: juicefsNamespace(), hostId: host.id, operationId: `jfenroll_${ulid()}`,
          state: 'pending', attempt: 0,
        }).onConflictDoNothing().returning();
        enrollment = inserted;
        if (!enrollment) {
          [enrollment] = await tx.select().from(juicefsHostEnrollments).where(and(
            eq(juicefsHostEnrollments.namespace, juicefsNamespace()),
            eq(juicefsHostEnrollments.hostId, host.id),
          )).limit(1).for('update');
        }
      }
      if (!enrollment) return;

      // A host can have joined while the CP was unavailable. Persist the
      // desired enrollment as complete, but do not send it a redundant join
      // command or treat that completion as a fresh formatter signal.
      if (mounted) {
        // A retained join owner can already be physically mounted after its
        // journal reached ready but before the exact operation receipt reached
        // CP. Keep its command lineage until the receipt-completion loop proves
        // it; a heartbeat is availability evidence, not command completion.
        //
        // Wait only while that receipt can still arrive. Every JuiceFS command
        // carries maxAttempts=1 (hostCommandPolicy.ts), so a join that ends
        // `retryable` is exhausted on its first attempt and the queue will
        // never redeliver it. This branch then deferred to the receipt loop
        // while the receipt loop deferred straight back -- it declines to act
        // on a non-`done` command for a host that is mounted -- and the
        // enrollment stayed `dispatched` for good on a host whose mount was
        // perfectly healthy. Measured on the rig: both hosts parked this way,
        // one at attempt 3 and one at 307, with zero `done` join receipts ever
        // recorded. Membership is still only taken from a verified receipt:
        // when the owning command can no longer produce one, re-drive it.
        if (enrollment.state === 'dispatched' && enrollment.commandId) {
          const [owner] = await tx.select({ status: hostCommands.status, attempts: hostCommands.attempts,
            maxAttempts: hostCommands.maxAttempts, finishedAt: hostCommands.finishedAt })
            .from(hostCommands).where(eq(hostCommands.id, enrollment.commandId)).limit(1);
          const exhausted = !!owner && ['failed', 'timeout', 'cancelled', 'retryable'].includes(owner.status)
            && owner.attempts >= owner.maxAttempts;
          const settled = !!owner?.finishedAt && Date.now() - owner.finishedAt.getTime() > 60_000;
          if (!owner || !exhausted || !settled || enrollment.attempt >= JOIN_REDRIVE_MAX_ATTEMPTS) {
            // Rate-limited: a permanently stuck enrollment is re-examined on
            // every reconciler tick, and an unconditional warn here buried the
            // rest of the log within minutes on the rig.
            if (owner && exhausted && settled && enrollment.attempt >= JOIN_REDRIVE_MAX_ATTEMPTS
              && Date.now() - (stuckJoinLogged.get(host.id) ?? 0) > STUCK_JOIN_LOG_INTERVAL_MS) {
              stuckJoinLogged.set(host.id, Date.now());
              console.warn(`[juicefs] host ${host.id} enrollment is stuck in dispatched after `
                + `${enrollment.attempt} attempts; its join receipt cannot complete and automatic `
                + 're-drive is exhausted. Operator action: POST /v1/admin/juicefs/filesystem-recovery/hosts/'
                + `${host.id}/join-retry`);
            }
            return;
          }
          stuckJoins.push({ hostId: host.id, operationId: enrollment.operationId });
          return;
        }
        if (enrollment.state !== 'succeeded') {
          await tx.update(juicefsHostEnrollments).set({
            state: 'succeeded', commandId: null, error: null, completedAt: new Date(), updatedAt: new Date(),
          }).where(and(
            eq(juicefsHostEnrollments.namespace, juicefsNamespace()),
            eq(juicefsHostEnrollments.hostId, host.id),
            inArray(juicefsHostEnrollments.state, ['pending', 'dispatched', 'failed', 'uncertain']),
          ));
        }
        return;
      }

      if (recovering) {
        if (enrollment.state === 'succeeded') return;
        // Rolling repair for older CPs that reset succeeded -> pending on v0
        // and overwrote their current join command. Recover only a previously
        // authenticated exact receipt; the carrier alone proves no membership.
        const history = await tx.select({ id: hostCommands.id, op: hostCommands.op,
          status: hostCommands.status, result: hostCommands.result, finishedAt: hostCommands.finishedAt })
          .from(hostCommands).where(and(eq(hostCommands.hostId, host.id), eq(hostCommands.status, 'done'),
            inArray(hostCommands.op, ['volume.juicefs_join', 'volume.juicefs_status']),
            sql`(${hostCommands.op} = 'volume.juicefs_join' OR ${hostCommands.result}->>'state' = 'succeeded')`,
            sql`${hostCommands.payload}->>'operationId' = ${enrollment.operationId}`))
          .orderBy(sql`${hostCommands.createdAt} DESC`).limit(100);
        const verified = history.find(command => {
          const completion = juicefsJoinCompletion(command.op, command.status, command.result as Record<string, unknown> | null, enrollment.operationId);
          return completion.kind === 'succeeded' && safeJuicefsJoinResult(completion.result,
            bootstrap.filesystemUuid!, bootstrap.bootstrapConfigFingerprint, bootstrap.configFingerprint!, bootstrap.storageIdentityHash!);
        });
        // The original formatter may have been enrolled from its matching
        // heartbeat without ever receiving a join command. Its validated
        // durable bootstrap result is equally strong historical membership.
        const [formatter] = verified ? [] : await tx.select({ completedAt: juicefsVolumeOperations.completedAt }).from(juicefsVolumeOperations)
          .where(and(eq(juicefsVolumeOperations.hostId, host.id), eq(juicefsVolumeOperations.kind, 'bootstrap'),
            eq(juicefsVolumeOperations.state, 'succeeded'),
            sql`${juicefsVolumeOperations.result}->>'filesystemUuid' = ${bootstrap.filesystemUuid}`,
            sql`${juicefsVolumeOperations.result}->>'bootstrapConfigFingerprint' = ${bootstrap.bootstrapConfigFingerprint}`,
            sql`${juicefsVolumeOperations.result}->>'configFingerprint' = ${bootstrap.configFingerprint}`,
            sql`${juicefsVolumeOperations.result}->>'storageIdentityHash' = ${bootstrap.storageIdentityHash}`)).limit(1);
        if (verified || formatter) {
          await tx.update(juicefsHostEnrollments).set({ state: 'succeeded', commandId: verified?.id ?? null,
            error: null, completedAt: verified?.finishedAt ?? formatter?.completedAt ?? new Date(), updatedAt: new Date() })
            .where(and(eq(juicefsHostEnrollments.namespace, juicefsNamespace()), eq(juicefsHostEnrollments.hostId, host.id),
              eq(juicefsHostEnrollments.operationId, enrollment.operationId), eq(juicefsHostEnrollments.state, enrollment.state)));
        }
        return;
      }
      if (!grantsEnabled) return;

      // A host agent restart may intentionally clear its capability. The
      // successful desired enrollment remains reusable: rerun the same opaque
      // operation id so the host re-verifies/mounts rather than reformatting.
      if (enrollment.state === 'succeeded') {
        if (hostSupportsJuicefs(host, schedulerFingerprint)) return;
        const [reset] = await tx.update(juicefsHostEnrollments).set({
          state: 'pending', commandId: null, error: null, completedAt: null, updatedAt: new Date(),
        }).where(and(
          eq(juicefsHostEnrollments.namespace, juicefsNamespace()),
          eq(juicefsHostEnrollments.hostId, host.id),
          eq(juicefsHostEnrollments.state, 'succeeded'),
        )).returning();
        enrollment = reset ?? enrollment;
      }

      // A configuration fix can make a previously failed fresh host usable;
      // avoid a tight loop while its root-only carrier is still wrong.
      if (enrollment.state === 'failed') {
        const ageMs = Date.now() - enrollment.updatedAt.getTime();
        if (ageMs < 60_000) return;
        const [reset] = await tx.update(juicefsHostEnrollments).set({
          state: 'pending', commandId: null, error: null, completedAt: null, updatedAt: new Date(),
        }).where(and(
          eq(juicefsHostEnrollments.namespace, juicefsNamespace()),
          eq(juicefsHostEnrollments.hostId, host.id),
          eq(juicefsHostEnrollments.state, 'failed'),
        )).returning();
        enrollment = reset ?? enrollment;
      }
      if (enrollment.state !== 'pending') return;

      const commandId = await enqueueHostCommand({
        hostId: host.id,
        sandboxId: null,
        op: 'volume.juicefs_join',
        payload: {
          operationId: enrollment.operationId,
          filesystemUuid: bootstrap.filesystemUuid,
          bootstrapFingerprint: bootstrap.bootstrapConfigFingerprint,
          configFingerprint: bootstrap.configFingerprint,
        },
      }, tx);
      await tx.update(juicefsHostEnrollments).set({
        commandId, state: 'dispatched', attempt: enrollment.attempt + 1,
        error: null, updatedAt: new Date(),
      }).where(and(
        eq(juicefsHostEnrollments.namespace, juicefsNamespace()),
        eq(juicefsHostEnrollments.hostId, host.id),
        eq(juicefsHostEnrollments.operationId, enrollment.operationId),
        eq(juicefsHostEnrollments.state, 'pending'),
      ));
      wakeHost(host.id);
    });
  }

  // resumeJuicefsHostJoin re-arms only the original command, with the original
  // payload, under the same operation id -- the host re-verifies rather than
  // reformatting -- and refuses outright if any part of that lineage is
  // ambiguous. It is the same call the operator endpoint makes; doing it
  // automatically for an exhausted receipt just removes the toil.
  for (const stuck of stuckJoins) {
    try {
      const result = await resumeJuicefsHostJoin(stuck.hostId, stuck.operationId);
      console.log(`[juicefs] re-drove the exhausted join receipt for host ${stuck.hostId} `
        + `(command ${result.commandId}, replayed=${result.replayed})`);
    } catch (error) {
      // A refusal here is the safety check doing its job, not an outage: leave
      // the enrollment exactly as it is for the operator endpoint.
      const code = error instanceof JuicefsOperationRecoveryError ? error.code : 'unexpected';
      console.warn(`[juicefs] could not re-drive the join for host ${stuck.hostId}: ${code}`);
    }
  }

  const terminal = await db.execute(sql`
    SELECT e.namespace, e.host_id, e.operation_id, e.command_id,
           c.op AS command_op, c.status AS command_status, c.result
      FROM ${juicefsHostEnrollments} e
      JOIN ${hostCommands} c ON c.id = e.command_id
     WHERE e.namespace = ${juicefsNamespace()} AND e.state = 'dispatched'
       AND c.status IN ('done', 'failed', 'timeout', 'cancelled', 'retryable')
     ORDER BY c.finished_at ASC NULLS LAST
     LIMIT 100
  `) as Array<{
    namespace: string; host_id: string; operation_id: string; command_id: string;
    command_op: string; command_status: string; result: Record<string, unknown> | null;
  }>;
  for (const row of terminal) {
    await db.transaction(async (tx) => {
      const [enrollment] = await tx.select().from(juicefsHostEnrollments).where(and(
        eq(juicefsHostEnrollments.namespace, row.namespace),
        eq(juicefsHostEnrollments.hostId, row.host_id),
      )).limit(1).for('update');
      if (!enrollment || enrollment.state !== 'dispatched' || enrollment.commandId !== row.command_id || enrollment.operationId !== row.operation_id) return;
      const [currentHost] = await tx.select({ juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint })
        .from(hosts).where(eq(hosts.id, row.host_id)).limit(1).for('share');
      // A mounted host can publish its capability before the original join
      // receipt is durable at CP. Retained retry/failure rows remain owned by
      // that exact command for explicit replay; only a verified `done` receipt
      // may transition this enrollment to succeeded.
      if (row.command_op === 'volume.juicefs_join' && row.command_status !== 'done'
        && hostSupportsJuicefs(currentHost, schedulerFingerprint)) return;
      const completion = juicefsJoinCompletion(row.command_op, row.command_status, row.result, row.operation_id);
      if (completion.kind === 'uncertain') {
        await tx.update(juicefsHostEnrollments).set({
          state: 'uncertain', error: 'host join completion is ambiguous; awaiting same-operation verification', updatedAt: new Date(),
        }).where(and(eq(juicefsHostEnrollments.namespace, row.namespace), eq(juicefsHostEnrollments.hostId, row.host_id), eq(juicefsHostEnrollments.commandId, row.command_id), eq(juicefsHostEnrollments.state, 'dispatched')));
        return;
      }
      const joinResult = completion.kind === 'succeeded'
        ? safeJuicefsJoinResult(completion.result, bootstrap.filesystemUuid!, bootstrap.bootstrapConfigFingerprint, bootstrap.configFingerprint!, bootstrap.storageIdentityHash!)
        : null;
      if (completion.kind === 'failed' || !joinResult) {
        await tx.update(juicefsHostEnrollments).set({
          state: 'failed', error: completion.kind === 'failed' ? 'juicefs_host_join_failed' : 'invalid JuiceFS join completion evidence', completedAt: new Date(), updatedAt: new Date(),
        }).where(and(eq(juicefsHostEnrollments.namespace, row.namespace), eq(juicefsHostEnrollments.hostId, row.host_id), eq(juicefsHostEnrollments.commandId, row.command_id), eq(juicefsHostEnrollments.state, 'dispatched')));
        return;
      }
      // A join receipt is host-authenticated through the same exact
      // bootstrap/full fingerprints. Persist only its redacted hash so the
      // Admin audit has an immediate host-side record before the next normal
      // heartbeat; raw storage coordinates never cross this boundary.
      await tx.update(hosts).set({ juicefsStorageIdentityHash: joinResult.storageIdentityHash })
        .where(eq(hosts.id, row.host_id));
      await tx.update(juicefsHostEnrollments).set({
        state: 'succeeded', error: null, completedAt: new Date(), updatedAt: new Date(),
      }).where(and(eq(juicefsHostEnrollments.namespace, row.namespace), eq(juicefsHostEnrollments.hostId, row.host_id), eq(juicefsHostEnrollments.commandId, row.command_id), eq(juicefsHostEnrollments.state, 'dispatched')));
    });
  }

  const uncertain = await db.select().from(juicefsHostEnrollments).where(and(
    eq(juicefsHostEnrollments.namespace, juicefsNamespace()),
    eq(juicefsHostEnrollments.state, 'uncertain'),
    sql`${juicefsHostEnrollments.updatedAt} < NOW() - INTERVAL '15 seconds'`,
  )).limit(100);
  for (const enrollment of uncertain) {
    await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(juicefsHostEnrollments).where(and(
        eq(juicefsHostEnrollments.namespace, enrollment.namespace),
        eq(juicefsHostEnrollments.hostId, enrollment.hostId),
      )).limit(1).for('update');
      if (!locked || locked.state !== 'uncertain' || locked.operationId !== enrollment.operationId) return;
      const commandId = await enqueueHostCommand({
        hostId: locked.hostId, sandboxId: null, op: 'volume.juicefs_status',
        payload: { operationId: locked.operationId, kind: 'join' },
      }, tx);
      await tx.update(juicefsHostEnrollments).set({
        commandId, state: 'dispatched', attempt: locked.attempt + 1, error: null, updatedAt: new Date(),
      }).where(and(eq(juicefsHostEnrollments.namespace, locked.namespace), eq(juicefsHostEnrollments.hostId, locked.hostId), eq(juicefsHostEnrollments.state, 'uncertain'), eq(juicefsHostEnrollments.operationId, locked.operationId)));
      wakeHost(locked.hostId);
      });
  }
}

/** Retention and interrupted-clone cleanup use the same immutable snapshot
 * delete command. The target is derived from IDs by the host; CP never stores
 * a hidden versions path. Reservations are released only after its verified
 * terminal receipt, so a failed delete cannot make a referenced clone vanish
 * from accounting. */
export async function reconcileJuicefsSnapshotRetention(): Promise<void> {
  // Retention is cleanup, not new-product admission. Disabling a grant or the
  // global create surface must never strand an expired/failed hidden version
  // (and its reservation) behind a gate that users can no longer re-enable.
  // Namespace/host fingerprint checks below still fail closed before any host
  // mutation; this only lets already-admitted artifacts converge to cleanup.
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return;
  // A global root-loss epoch owns all namespace mutations. Retention must not
  // mint a fresh snapshot-delete parent that the epoch quite correctly fences;
  // otherwise one due clone throws before the phase-two drain/fence pass runs
  // and recovery starves every reconciler tick.
  const [recoveryEpoch] = await db.select({ state: juicefsFilesystemRecoveryEpochs.state })
    .from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1);
  if (recoveryEpoch && recoveryEpoch.state !== 'completed') return;
  const candidates = await db.execute(sql`
    SELECT s.id AS snapshot_id, s.volume_id, s.org_id, s.state, s.staging_cleanup_after,
           v.size_gb, v.inode_quota, v.generation, v.storage_config_fingerprint
      FROM ${volumeSnapshots} s
      JOIN ${volumes} v ON v.id = s.volume_id
     WHERE s.driver = 'juicefs' AND s.deleted_at IS NULL
       AND ((s.state = 'ready' AND s.retention_until IS NOT NULL AND s.retention_until <= NOW())
         OR (s.state = 'failed' AND s.staging_cleanup_after IS NOT NULL AND s.staging_cleanup_after <= NOW()))
     ORDER BY COALESCE(s.retention_until, s.staging_cleanup_after)
     LIMIT 25
  `) as Array<{
    snapshot_id: string; volume_id: string; org_id: string; state: string;
    size_gb: number; inode_quota: number | null; generation: number; storage_config_fingerprint: string | null;
  }>;
  for (const candidate of candidates) {
    if (!candidate.inode_quota || candidate.storage_config_fingerprint !== fingerprint) continue;
    const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint, juicefsSnapshotV: hosts.juicefsSnapshotV })
      .from(hosts).where(and(eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsSnapshotHostSqlGate(fingerprint))).limit(1);
    if (!host || !hostSupportsJuicefsSnapshots(host, fingerprint)) continue;
    try { await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, candidate.org_id);
      const [snapshot] = await tx.select().from(volumeSnapshots).where(eq(volumeSnapshots.id, candidate.snapshot_id)).limit(1).for('update');
      const [volume] = await tx.select().from(volumes).where(eq(volumes.id, candidate.volume_id)).limit(1).for('update');
      if (!snapshot || !volume || snapshot.driver !== 'juicefs' || !['ready', 'failed'].includes(snapshot.state) || snapshot.deletedAt
        || volume.driver !== 'juicefs' || volume.storageConfigFingerprint !== fingerprint || volume.generation !== candidate.generation) return;
      const due = (snapshot.state === 'ready' && snapshot.retentionUntil && snapshot.retentionUntil <= new Date())
        || (snapshot.state === 'failed' && snapshot.stagingCleanupAfter && snapshot.stagingCleanupAfter <= new Date());
      if (!due) return;
      const activeRestore = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.orgId, volume.orgId),
        eq(juicefsVolumeOperations.snapshotId, snapshot.id),
        eq(juicefsVolumeOperations.kind, 'restore'),
        inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
      )).limit(1);
      if (activeRestore.length) return;
      // Failed cleanup attempts use a distinct durable attempt key. The old
      // terminal operation remains evidence; reusing it would return
      // `created=false` forever and strand the hidden clone.
      const retryRows = await tx.select({ count: sql<number>`count(*)::int` }).from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.orgId, volume.orgId), eq(juicefsVolumeOperations.snapshotId, snapshot.id),
        eq(juicefsVolumeOperations.kind, 'snapshot_delete'),
      ));
      const cleanupAttempt = Number(retryRows[0]?.count ?? 0) + 1;
      const created = await getOrCreateJuicefsOperation(tx, {
        orgId: volume.orgId, kind: 'snapshot_delete',
        idempotencyKey: `${snapshot.state === 'ready' ? 'retention' : 'staging'}:${snapshot.id}:${cleanupAttempt}`,
        request: { volumeId: volume.id, snapshotId: snapshot.id, volumeGeneration: volume.generation, cleanup: snapshot.state === 'failed' },
        volumeId: volume.id, snapshotId: snapshot.id, hostId: host.id,
      });
      if (!created.created || created.row.state !== 'pending') return;
      const commandId = await enqueueHostCommand({
        hostId: host.id, sandboxId: null, op: 'volume.juicefs_snapshot_delete',
        payload: {
          volumeId: volume.id, organizationId: volume.orgId, quotaBytes: volume.sizeGb * 1024 ** 3,
          inodeQuota: volume.inodeQuota, volumeGeneration: volume.generation, namespaceFingerprint: fingerprint,
          snapshotId: snapshot.id, checkpointLeaseId: created.row.id, operationId: created.row.id,
        },
      }, tx);
      await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
        .where(eq(juicefsVolumeOperations.id, created.row.id));
      await tx.update(volumeSnapshots).set({ state: 'deleting', error: null }).where(and(eq(volumeSnapshots.id, snapshot.id), inArray(volumeSnapshots.state, ['ready', 'failed'])));
      wakeHost(host.id);
    }); } catch (error) {
      // An incident may commit after the preflight read. It is not a retention
      // error and must never abort the recovery pass following this job.
      if (error instanceof JuicefsFilesystemRecoveryFenceError) continue;
      throw error;
    }
  }
}

/**
 * Make interrupted snapshot operations observable without guessing that a
 * partial multi-object restore is safe. Create can fail closed and release the
 * live-data barrier; restore/delete retain it for an exact idempotent retry.
 */
export async function reconcileSharedVolumeSnapshotOperations(): Promise<void> {
  const stale = await db.execute(sql`
    SELECT id, snapshot_operation, snapshot_operation_id
      FROM ${volumes}
     WHERE driver = 'object_fuse'
       AND deleted_at IS NULL
       AND snapshotting_at < NOW() - INTERVAL '5 minutes'
       AND snapshot_operation IS NOT NULL
       AND snapshot_operation_id IS NOT NULL
       AND snapshot_operation_error IS NULL
     ORDER BY snapshotting_at
     LIMIT 100
  `) as Array<{ id: string; snapshot_operation: 'create' | 'restore' | 'delete'; snapshot_operation_id: string }>;

  for (const candidate of stale) {
    await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        SELECT snapshot_operation, snapshot_operation_id, snapshot_operation_error
          FROM ${volumes}
         WHERE id = ${candidate.id}
           AND snapshotting_at < NOW() - INTERVAL '5 minutes'
         FOR UPDATE
      `) as Array<{
        snapshot_operation: 'create' | 'restore' | 'delete' | null;
        snapshot_operation_id: string | null;
        snapshot_operation_error: string | null;
      }>;
      const row = rows[0];
      if (!row || row.snapshot_operation_error !== null
        || row.snapshot_operation !== candidate.snapshot_operation
        || row.snapshot_operation_id !== candidate.snapshot_operation_id) return;

      if (row.snapshot_operation === 'create') {
        await tx.update(volumeSnapshots).set({
          state: 'failed',
          error: 'snapshot creation interrupted; create a new snapshot',
        }).where(and(
          eq(volumeSnapshots.id, row.snapshot_operation_id),
          eq(volumeSnapshots.volumeId, candidate.id),
          eq(volumeSnapshots.state, 'creating'),
        ));
        await tx.update(volumes).set({
          snapshottingAt: null,
          snapshotOperation: null,
          snapshotOperationId: null,
          snapshotOperationRunId: null,
          snapshotOperationError: null,
        }).where(eq(volumes.id, candidate.id));
        return;
      }

      const operation = row.snapshot_operation === 'restore' ? 'restore' : 'deletion';
      await tx.update(volumes).set({
        snapshotOperationError: `${operation} interrupted; retry this exact snapshot before writing`,
        snapshottingAt: new Date(),
      }).where(eq(volumes.id, candidate.id));
    });
  }
  if (stale.length) console.warn(`[reconciler] reconciled ${stale.length} interrupted shared-volume snapshot operation(s)`);
}

/** Converge asynchronous offline Local Volume snapshot host operations. */
export async function reconcileLocalVolumeSnapshotOperations(): Promise<void> {
  const terminal = await db.execute(sql`
    SELECT v.id AS volume_id, v.snapshot_operation, v.snapshot_operation_id,
           c.command_id, c.status, c.result
      FROM ${volumes} v
      JOIN LATERAL (
        SELECT hc.id AS command_id, status, result
          FROM ${hostCommands} hc
         WHERE hc.payload->>'volumeId' = v.id
           AND hc.payload->>'snapshotId' = v.snapshot_operation_id
           AND hc.id = v.snapshot_operation_run_id
           AND hc.op IN ('volume.local_snapshot', 'volume.local_restore', 'volume.local_snapshot_delete')
           AND hc.status IN ('done', 'failed', 'timeout', 'cancelled')
         ORDER BY hc.created_at DESC
         LIMIT 1
      ) c ON true
     WHERE v.type = 'local'
       AND v.deleted_at IS NULL
       AND v.snapshot_operation IS NOT NULL
       AND v.snapshot_operation_id IS NOT NULL
     LIMIT 100
  `) as Array<{
    volume_id: string; snapshot_operation: 'create' | 'restore' | 'delete';
    snapshot_operation_id: string; command_id: string; status: string;
    result: Record<string, unknown> | null;
  }>;

  for (const candidate of terminal) {
    await db.transaction(async (tx) => {
      const locked = await tx.execute(sql`
        SELECT snapshot_operation, snapshot_operation_id, snapshot_operation_run_id
          FROM ${volumes}
         WHERE id = ${candidate.volume_id}
         FOR UPDATE
      `) as Array<{ snapshot_operation: string | null; snapshot_operation_id: string | null; snapshot_operation_run_id: string | null }>;
      if (locked[0]?.snapshot_operation !== candidate.snapshot_operation
        || locked[0]?.snapshot_operation_id !== candidate.snapshot_operation_id
        || locked[0]?.snapshot_operation_run_id !== candidate.command_id) return;

      if (candidate.status === 'done') {
        if (candidate.snapshot_operation === 'create') {
          const size = Number(candidate.result?.sizeBytes ?? 0);
          await tx.update(volumeSnapshots).set({
            state: 'ready', sizeBytes: Number.isSafeInteger(size) && size >= 0 ? size : 0,
            objectCount: 1, error: null, completedAt: new Date(),
          }).where(and(
            eq(volumeSnapshots.id, candidate.snapshot_operation_id),
            eq(volumeSnapshots.volumeId, candidate.volume_id),
          ));
        } else if (candidate.snapshot_operation === 'delete') {
          // DESTROY(local-volume-snapshot-generation-delete): this is the
          // named offline Local Volume snapshot generation, not a sandbox.
          await tx.update(volumeSnapshots).set({ state: 'deleted', deletedAt: new Date(), error: null }).where(and(
            eq(volumeSnapshots.id, candidate.snapshot_operation_id),
            eq(volumeSnapshots.volumeId, candidate.volume_id),
          ));
        }
        await tx.update(volumes).set({
          snapshottingAt: null, snapshotOperation: null,
          snapshotOperationId: null, snapshotOperationRunId: null, snapshotOperationError: null,
        }).where(eq(volumes.id, candidate.volume_id));
        return;
      }

      if (candidate.snapshot_operation === 'create') {
        await tx.update(volumeSnapshots).set({
          state: 'failed', error: 'offline Local Volume snapshot failed',
        }).where(and(
          eq(volumeSnapshots.id, candidate.snapshot_operation_id),
          eq(volumeSnapshots.volumeId, candidate.volume_id),
        ));
        await tx.update(volumes).set({
          snapshottingAt: null, snapshotOperation: null,
          snapshotOperationId: null, snapshotOperationRunId: null, snapshotOperationError: null,
        }).where(eq(volumes.id, candidate.volume_id));
      } else {
        await tx.update(volumes).set({
          snapshottingAt: new Date(),
          snapshotOperationError: `offline Local Volume snapshot ${candidate.snapshot_operation} failed; retry this exact snapshot`,
        }).where(eq(volumes.id, candidate.volume_id));
      }
    });
  }
  if (terminal.length) console.log(`[reconciler] reconciled ${terminal.length} Local Volume snapshot operation(s)`);
}

export function startReconciler(): void {
  if (started) return;
  started = true;
  console.log('[reconciler] starting (cycle=' + CYCLE_MS + 'ms)');
  (async () => {
    while (true) {
      try { await cycle(); } catch (e: any) { console.warn(`[reconciler] cycle err: ${e.message}`); }
      await Bun.sleep(CYCLE_MS);
    }
  })();
}

/**
 * "This host owes us a heartbeat and has not sent one."
 *
 * Defined once because the blackout guard below MUST count exactly the
 * population the demotion acts on. Two hand-written copies of this predicate
 * would drift, and the guard would then be protecting a different set of hosts
 * than the one being evacuated — which is the failure it exists to prevent.
 */
const SILENT_HOST = sql`
  -- 'gone' belongs here beside 'lost'. A host an operator RETIRES is silent by
  -- definition: it is switched off. Without this it satisfies every clause
  -- below (state != 'lost', not installing/verifying, no heartbeat for 5
  -- minutes) and the demotion drags it straight back to 'lost' on the next
  -- cycle -- so a retirement never survives one, and status.ts, which counts
  -- the fleet as state <> 'gone', can never stop counting it. Live on prod
  -- 2026-09-21: 51.158.248.119 was set 'gone' and read 'lost' seconds later,
  -- holding the Compute component at 'degraded' with nothing wrong.
  h.state NOT IN ('lost', 'gone')
  -- A host mid-install has, by definition, not heartbeated yet: install.sh
  -- announces phase='installing' BEFORE apt + the cloud-hypervisor build +
  -- GRUB + a reboot, which is 5-8 minutes of work and then a bare-metal
  -- POST. Demoting it at the 5-minute mark destroys the ONLY two states
  -- /internal/hosts/register will accept for a retry (hosts.ts:532,
  -- midInstall), so the agent comes up, gets a 409 telling the operator
  -- to delete the host by hand, and the box can never join. That made the
  -- one-command bootstrap unusable for every host it has ever been run on.
  -- Install states get a long deadline instead of an exemption, so an
  -- ABANDONED install is still reaped rather than lingering forever.
  AND (h.state NOT IN ('installing', 'verifying')
       OR COALESCE(h.last_heartbeat, h.created_at) < NOW() - INTERVAL '2 hours')
  AND (h.last_heartbeat IS NULL OR h.last_heartbeat < NOW() - INTERVAL '5 minutes')
`;

/** A host that is in service and therefore expected to be heartbeating now. */
const EXPECTS_HEARTBEAT = sql`h.state NOT IN ('lost', 'gone', 'installing', 'verifying')`;

/**
 * Is the fleet-wide silence more likely to be OUR blindness than THEIR death?
 *
 * On 2026-08-08 the database ran out of connections. Heartbeat writes could
 * not land, so every host in the fleet crossed the 5-minute line inside the
 * same second, all three were marked 'lost', and the reconciler began
 * restoring every running sandbox from backup onto a fleet that was entirely
 * healthy. Those restores then queued on the same exhausted pool that was
 * blocking the heartbeats — the recovery action fed the fault that triggered
 * it. A customer's /start failed in the middle of it.
 *
 * Independent machines do not fail in the same second. Simultaneous total
 * silence is a statement about the observer, not the observed, so the correct
 * response is to do nothing and look again next cycle. A real total outage
 * (rack, switch, DC) loses nothing by waiting: the hosts stay down, the
 * silence persists, and a human is already being paged by host_silent.
 *
 * Requires at least two in-service hosts. With one host, "all hosts are
 * silent" and "the host died" are the same observation, and refusing to act
 * would break single-host failover — which is when failover matters most.
 */
export function isFleetWideBlackout(args: { silent: number; expected: number }): boolean {
  return args.expected >= 2 && args.silent >= args.expected;
}

/**
 * Step 0 of the cycle: demote hosts that have gone silent to 'lost'.
 *
 * Exported so the demotion window can be exercised against a real database
 * rather than paraphrased — the install-state carve-out above is the kind of
 * predicate that a unit test cannot see is wrong.
 */
export async function demoteSilentHosts(): Promise<{ id: string; prev_state: string }[]> {
  // Survey before acting. The guard needs the whole in-region picture, and a
  // count taken in a second statement could disagree with the UPDATE.
  const survey = await db.execute(sql`
    SELECT (${SILENT_HOST}) AS silent, (${EXPECTS_HEARTBEAT}) AS expected
      FROM hosts h
     WHERE h.state NOT IN ('lost', 'gone')
       AND ${regionScope(sql`h.region`)}
  `);
  const expected = (survey as any[]).filter((r) => r.expected).length;
  const silent = (survey as any[]).filter((r) => r.silent && r.expected).length;

  if (isFleetWideBlackout({ silent, expected })) {
    // Deliberately not a throw: the rest of the cycle is still useful and the
    // next cycle re-evaluates in CYCLE_MS. This pages because a control plane
    // that cannot see its fleet is an incident even when it correctly does
    // nothing about it.
    const { capabilityLost } = await import('./capabilityLoss');
    capabilityLost(
      'reconciler.fleet.blackout',
      `all ${expected} in-service host(s) went silent simultaneously — refusing to mark them lost or fail over ` +
        `their sandboxes. Independent hosts do not fail in the same second; this is far more likely to be the ` +
        `control plane's view of the fleet (database, network) than the fleet itself. Check the CP's DB pool and ` +
        `connectivity before assuming host loss.`,
      { silent, expected },
    );
    return [];
  }

  const justLost = await db.execute(sql`
    UPDATE hosts h SET state = 'lost'
      FROM hosts prev
     WHERE prev.id = h.id
       AND ${SILENT_HOST}
       AND ${regionScope(sql`h.region`)}
     RETURNING h.id, h.last_heartbeat, prev.state AS prev_state
  `);
  if ((justLost as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const h of (justLost as any[])) {
      // A QUARANTINED host going silent is not an incident — it is the operator's
      // own instruction taking effect. Quarantine is explicitly "out of service,
      // a human must re-enable me", so it is exactly what you set before handing
      // a machine to the datacentre for a rescue boot, a reseat or an RMA. Paging
      // for the silence you just arranged is the noise that trains people to
      // ignore the channel — and this channel carries real host failures.
      //
      // The state still becomes 'lost' (that is accurate, and the scheduler must
      // skip it either way); only the severity reflects that we knew.
      const planned = h.prev_state === 'quarantined';
      recordHostEvent({
        hostId: h.id,
        kind: 'host_lost',
        severity: planned ? 'info' : 'error',
        message: planned
          ? `quarantined host went silent — expected (operator took it out of service; rescue boot / maintenance / RMA)`
          : `host went silent — no heartbeat for >5 min`,
        context: { lastHeartbeat: h.last_heartbeat, prevState: h.prev_state, planned },
      });
    }
  }
  return justLost as any[];
}

/**
 * §3.9 Host CORDON / UNCORDON — the universal, symptom-based containment added
 * after the 2026-07-21 archive storm. Every prior guardrail keyed on FAILURE
 * events, but that host's boots were SLOW not FAILED (0 failed_start) and the
 * cpu-refuse read 66.8% while it was disk-saturated (92%) + load-30 and could
 * no longer boot guests — so nothing stopped new sessions landing on it. Cordon
 * is a metadata flag the scheduler excludes (hostHealthGate), NOT
 * state='draining' (which triggers cold-migration → MORE S3/NIC load mid-storm).
 * It only stops NEW placement, and it self-heals.
 *
 *   CORDON:   disk usedPct > 90; OR a ready host with ≥2 sandboxes stuck
 *             starting/provisioning (no internal_ip) past 90s that has ALSO
 *             completed no boot in 10 min and has a healthy peer to fall back
 *             on — see the two guards below for why both are required. That
 *             second limb is a SYMPTOM, not a diagnosis: it says work is not
 *             finishing here, and deliberately no longer says why (2026-08-13,
 *             where the why was a saturated disk on a host booting fine).
 *   UNCORDON: a cordoned host that recovered — no stuck boots AND disk < 82
 *             (hysteresis so it can't flap around the threshold).
 *
 * Exported so the predicate is driven against a real database rather than
 * paraphrased: this decides where customer sandboxes are placed, and a cordon
 * that fires wrongly withdraws the fleet from placement.
 */
export async function cordonUnhealthyHosts(): Promise<void> {
  // Measured from THIS BOOT ATTEMPT, not from the row's age.
  //
  // s.created_at is when the sandbox was first created, which is not "how long
  // this host has been trying to boot it", and the difference cordons healthy
  // hosts:
  //
  //   - our own seed baker inserts builder rows as 'provisioning', host-pinned,
  //     internal_ip NULL — and then waits 300s for them by design (a cold-boot
  //     8 GiB image with a first-time CAS materialize from S3). The CP was
  //     cordoning the host at 90s for work it is deliberately waiting 300s for.
  //   - a re-homed boot retry sets state='provisioning', internal_ip=NULL on an
  //     EXISTING row whose created_at is the original create time — already
  //     older than 90s before the new host has done anything at all. Two of
  //     those landing together cordoned a healthy receiving host instantly:
  //     cordon contagion from a sick host to a good one.
  //
  // Anchored to the live host_command that is driving the boot, so the clock
  // starts when THIS host picked the work up. A row with no live command is
  // still counted on its own age — that is the genuinely orphaned case, and
  // dropping it would blind the detector to the 2026-07-21 shape (boots slow,
  // not failed; zero failed_start; every command inside its own window).
  //
  // Parameterised by host alias because the peer guard below has to ask the
  // same question about a host's NEIGHBOURS, and two copies of this predicate
  // would drift.
  const stuckBootsFor = (host: SQL) => sql`(SELECT count(*) FROM ${sandboxes} s
           WHERE s.host_id = ${host} AND s.deleted_at IS NULL
             AND s.state IN ('starting','provisioning')
             AND s.internal_ip IS NULL
             AND COALESCE(
                   (SELECT MAX(COALESCE(hc.picked_at, hc.created_at))
                      FROM ${hostCommands} hc
                     WHERE hc.sandbox_id = s.id
                       AND hc.status IN ('pending','in_progress')),
                   s.created_at) < NOW() - INTERVAL '90 seconds')::int`;
  const stuckBootsExpr = stuckBootsFor(sql`h.id`);

  // GUARD 1 — the symptom has to be that work is not FINISHING here.
  //
  // stuck_boots is spawn QUEUE DEPTH, not host health. The host's own gates
  // manufacture it by design (heavyOpsGate 2, cloneGate 4), so it rises with
  // OFFERED LOAD: a create burst, a disk rebalance or a neighbouring backup
  // storm produces it on a perfectly healthy machine. Measured on prod, 30
  // days to 2026-08-13:
  //
  //   - 18 of the 21 slow_boot_cordon events had ZERO failed_start on that
  //     host within ±15 minutes. The median cordon lasted 3m51s and the
  //     reconciler cleared every one of them itself.
  //   - overnight 2026-08-13 a disk rebalance (9 of the day's 12
  //     rebalance_migrate landed in the 03:00 hour) slowed boots and cordoned
  //     ALL THREE hosts — 03:02:23, 03:02:49, 03:04:24. All 90 sandbox.create
  //     commands picked up in 02:55–03:15 finished status='done'; not one
  //     failed. The three hosts had COMPLETED 11, 14 and 18 boots respectively
  //     in the ten minutes before each was told it could not boot guests.
  //   - the CP's own cgroup OOM kill at 2026-08-09 02:58:19 was followed at
  //     03:01:48 by two hosts cordoned in the same statement, 67µs apart. The
  //     control plane's death paged as a host fault.
  //
  // So require the host to be making NO progress. A machine that completed a
  // boot in the last 10 minutes is demonstrably able to boot guests and is
  // merely busy; cordoning it takes capacity away from a fleet that is already
  // behind. Zero completions with ≥2 wedged is the 2026-07-21 shape, and that
  // still cordons at 90s.
  //
  // THE COST, stated because the first draft of this comment denied it: that
  // 90s only holds when boot_progress is ALREADY zero. A host that is serving
  // traffic and THEN wedges cannot be cordoned until its pre-sickness
  // completions age out of the 10-minute window — up to ~10 min, ~6.7x slower
  // than before this gate. Inside that window "busy with a queue" and "was
  // busy, just died" are indistinguishable by construction, and this trades the
  // second for the first deliberately.
  //
  // Why that trade is defensible, measured rather than assumed: prod averages
  // 2.2 boot-ops per 10 min fleet-wide (21.5 in the peak hour), so the window
  // is usually empty and 90s is the common case. And the motivating 2026-07-21
  // host was at 92% disk — the disk limb below is UNGATED by both guards, so it
  // still catches that host at 90s regardless of this window. The slow-boot
  // limb is not the only detector, which is what makes deferring it safe.
  //
  // Only ops that make a guest LIVE count. sandbox.backup/stop/delete keep
  // running on a host that cannot boot (10077 backups in 7 days on prod), so
  // counting them would re-admit the very false positive this removes. An op
  // missing from this list reads as less progress, i.e. it fails TOWARD
  // cordoning — never toward missing a real fault.
  const bootProgressExpr = sql`(SELECT count(*) FROM ${hostCommands} hc
           WHERE hc.host_id = h.id
             AND hc.op IN ('sandbox.create','sandbox.start','sandbox.restore_clone',
                           'sandbox.restore_from_backup','sandbox.unarchive')
             AND hc.status = 'done'
             AND hc.finished_at > NOW() - INTERVAL '10 minutes')::int`;

  // GUARD 2 — a cordon must never take the last placeable host.
  //
  // This is what makes a fleet-wide trip impossible rather than merely
  // unlikely: a host is cordoned for slow boots only if some OTHER ready host
  // is uncordoned, heartbeating, and NOT showing the same symptom. Read it
  // backwards — if every host shows it at once, no host has such a peer and
  // NONE are cordoned. A symptom the whole fleet shows simultaneously is
  // evidence about the workload, the CAS/S3 path or the control plane, not
  // about any one machine; it is evidence AGAINST a host defect. Same
  // reasoning as isFleetWideBlackout above, which exists for this exact shape
  // and which this path never consulted.
  //
  // It also closes the SEQUENTIAL drain, which is how the fleet actually
  // reached zero on 2026-08-13. The cordon query skips already-cordoned hosts,
  // so each host it cordoned vanished from its neighbours' view and the fleet
  // emptied one host per cycle over two minutes. An already-cordoned host is
  // not a healthy peer, so the last one always sees zero and is refused.
  //
  // Unlike isFleetWideBlackout this refuses on a ONE-host fleet too, and the
  // asymmetry is deliberate: marking a lone host lost still moves its
  // sandboxes somewhere (they restore from backup), whereas cordoning a lone
  // host moves nothing — it converts slow boots into 503 "no capacity" and
  // removes the only machine that could ever drain the queue.
  const healthyPeersExpr = sql`(SELECT count(*) FROM ${hosts} p
           WHERE p.id <> h.id
             AND p.state = 'ready'
             AND COALESCE(p.metadata->>'cordoned', '') <> 'true'
             AND p.last_heartbeat > NOW() - INTERVAL '90 seconds'
             AND ${stuckBootsFor(sql`p.id`)} < 2
             AND ${regionScope(sql`p.region`)})::int`;

  const cordoned = await db.execute(sql`
    WITH health AS (
      SELECT h.id, ${stuckBootsExpr} AS stuck_boots,
             ${bootProgressExpr} AS boot_progress,
             ${healthyPeersExpr} AS healthy_peers,
             -- REPORTED, never used in the verdict below. This is the number
             -- that explains the 2026-08-13 cordon (I/O stall, not a dead
             -- host), and it is deliberately NOT a placement input: it is new,
             -- so it is absent on any host-agent that hasn't rolled yet, and a
             -- gate keyed on a metric half the fleet lacks decides by rollout
             -- order. Left NULL when unreported — the message says so.
             (h.metadata->>'io_pressure_pct')::float AS io_pressure,
             COALESCE((1 - (h.metadata->'diskUsage'->>'fsAvailBytes')::float
                          / NULLIF((h.metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) AS disk_pct
        FROM hosts h
       WHERE h.state = 'ready'
         AND (h.metadata->>'cordoned') IS DISTINCT FROM 'true'
         AND ${regionScope(sql`h.region`)}
    ), verdict AS (
      SELECT *, (stuck_boots >= 2 AND boot_progress = 0 AND healthy_peers >= 1) AS slow_boot
        FROM health
    )
    UPDATE hosts h
       SET metadata = COALESCE(h.metadata, '{}'::jsonb) || jsonb_build_object(
             'cordoned', 'true',
             'cordonReason', CASE WHEN verdict.slow_boot THEN 'slow_boot' ELSE 'disk_pressure' END,
             'cordonedAt', now()::text)
      FROM verdict
     WHERE h.id = verdict.id
       -- The disk limb is untouched by the two guards above: >90% used is a
       -- direct local resource fact, not a proxy for one, and hostHealthGate
       -- already refuses placement at the same number independently.
       AND (verdict.slow_boot OR verdict.disk_pct > 90)
    RETURNING h.id, verdict.slow_boot, verdict.stuck_boots, verdict.disk_pct,
              verdict.boot_progress, verdict.healthy_peers, verdict.io_pressure
  `);
  if ((cordoned as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    const { captureException } = await import('./observability');
    for (const r of (cordoned as any[])) {
      // Read back the limb the QUERY decided on. Recomputing it here is how
      // the message and the action drift apart.
      const slow = r.slow_boot === true;
      // The message states what the query COUNTED, and stops there.
      //
      // It used to end "— can't boot guests". That is a CAUSE, and this step
      // has never had a signal for it. On prod ams-1, 2026-08-13 14:27:27 UTC,
      // the sentence was false in every particular: the host's own boot test
      // had passed at 14:16 in 897 ms, and all four boots it called wedged
      // finished 'done' (602 s, 359 s, 823 s, 1068 s from host_commands) with
      // zero failures. It was I/O-saturated — every wedged sandbox sat in D
      // state inside `cp --reflink=always` — and "0 boots completed in 10 min"
      // cannot tell a host that cannot boot from a host whose clones are 100×
      // slow. The cordon itself was RIGHT (stop placing here, two peers were
      // healthy) and is unchanged; only the claim is.
      //
      // The 10-minute window is what makes the inference unsafe rather than
      // merely imprecise: the last completion here was a restore_clone at
      // 14:17:18, NINE SECONDS outside it. Nothing about that boundary is
      // evidence of a broken machine.
      //
      // I/O pressure is quoted when the host reports it (host-agent ships
      // /proc/pressure/io some avg10) — that is the number that names the
      // state, 32.11% on ams-1 while cpu_used_pct read 7.4%. When the field is
      // missing the message says MISSING, because an unreported metric is not
      // a quiet host: FICLONE moves no data, so the disk can be pinned while
      // cpu% and load look ordinary, and "0%" would read as innocence.
      const io = r.io_pressure === null || r.io_pressure === undefined
        ? 'host I/O pressure not reported by this agent'
        : `host I/O pressure ${Number(r.io_pressure)}% (psi some avg10)`;
      const msg = slow
        ? `host cordoned: ${r.stuck_boots} sandboxes wedged in starting/provisioning >90s, 0 boots completed here in 10 min, ${io} — ${r.healthy_peers} healthy peer(s) still placeable`
        : `host cordoned: disk ${Math.round(Number(r.disk_pct))}% ≥ 90% hard-floor`;
      console.warn(`[reconciler] CORDON host ${r.id} — ${msg} → excluded from new placement (self-heals)`);
      recordHostEvent({
        hostId: r.id,
        kind: slow ? 'slow_boot_cordon' : 'disk_pressure_cordon',
        severity: 'error',
        message: msg,
        context: {
          stuckBoots: Number(r.stuck_boots),
          diskPct: Number(r.disk_pct),
          bootProgress: Number(r.boot_progress),
          healthyPeers: Number(r.healthy_peers),
          // null, not 0, on a host that doesn't report it — the timeline must
          // be able to tell "no I/O stall" from "we couldn't see".
          ioPressurePct: r.io_pressure === null || r.io_pressure === undefined ? null : Number(r.io_pressure),
        },
      });
      captureException(new Error(msg), { hostId: r.id, kind: slow ? 'slow_boot_cordon' : 'disk_pressure_cordon' } as any);
    }
  }
  const uncordoned = await db.execute(sql`
    WITH health AS (
      SELECT h.id, ${stuckBootsExpr} AS stuck_boots,
             COALESCE((1 - (h.metadata->'diskUsage'->>'fsAvailBytes')::float
                          / NULLIF((h.metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) AS disk_pct,
             (SELECT count(*) FROM host_events e
               WHERE e.host_id = h.id AND e.kind = 'failed_start' AND e.severity = 'error'
                 AND e.ts > NOW() - INTERVAL '10 minutes')::int AS recent_fails
        FROM hosts h
       WHERE h.state = 'ready'
         AND (h.metadata->>'cordoned') = 'true'
         -- A cgroup-isolation cordon is NOT ours to clear: disk and boot
         -- health say nothing about whether pt-vms.slice is loaded. It is
         -- lifted only by the host reporting vmSlice=true on a heartbeat
         -- (see cgroupIsolationCordon in api/hosts.ts).
         AND COALESCE(h.metadata->>'cordonReason', '') <> 'cgroup_isolation'
         -- Nor is a hardware-reset cordon ours to clear. Disk and boot health
         -- say nothing about a CPU throwing uncorrected cache errors, and
         -- silicon does not heal. Cleared by an operator, after an RMA.
         AND COALESCE(h.metadata->>'cordonReason', '') <> 'host_reset'
         -- Nor a probation cordon, and for a subtle reason: this step clears
         -- on the ABSENCE of failures, but a cordoned host is given no work,
         -- so absence is guaranteed. It would lift probation having proven
         -- nothing — precisely the false confidence that let the scheduler
         -- load .125 seven seconds after it came back on 2026-08-05.
         -- Probation is lifted only by verifyProbationHosts(), which boots a
         -- real sandbox on the host and requires it to succeed.
         AND COALESCE(h.metadata->>'cordonReason', '') <> 'probation'
         -- Nor an edge cordon: boot health and disk say nothing about whether
         -- the host's edge proxy answers on :80. It is lifted by the edge
         -- probe in hostHealth.ts the moment the proxy responds again.
         AND COALESCE(h.metadata->>'cordonReason', '') <> 'edge_down'
         AND ${regionScope(sql`h.region`)}
    )
    UPDATE hosts h
       SET metadata = (COALESCE(h.metadata, '{}'::jsonb) - 'cordoned' - 'cordonReason' - 'cordonedAt' - 'autoDrainedAt' - 'cordonAlertedAt')
      FROM health
     WHERE h.id = health.id
       AND health.stuck_boots = 0
       AND health.disk_pct < 82
       AND health.recent_fails = 0
    RETURNING h.id
  `);
  if ((uncordoned as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const r of (uncordoned as any[])) {
      console.log(`[reconciler] UNCORDON host ${r.id} — recovered (no stuck boots, disk < 82%) → back in scheduling`);
      recordHostEvent({ hostId: r.id, kind: 'host_uncordoned', severity: 'info', message: 'cordoned host recovered → returned to scheduling' });
    }
  }
}

/** Release a Local Volume only after its sandbox is terminally deleted.
 * `failed-start` remains restartable and therefore retains exclusive ownership
 * of the host-local ext4 image. */
export async function reconcileTerminalLocalVolumeLeases(client: any = db): Promise<string[]> {
  // DESTROY(local-volume-lease-release) — the matched literal describes the
  // already-deleted sandbox; this statement only releases a Local Volume row.
  const rows = await client.execute(sql`
    UPDATE ${volumes} v
       SET attached_to = NULL,
           state = 'available',
           attached_device_path = NULL,
           attached_at = NULL
      FROM ${sandboxes} s
     WHERE v.attached_to = s.id
       AND v.type = 'local'
       AND v.state = 'attached'
       AND (s.deleted_at IS NOT NULL OR s.state = 'deleted')
     RETURNING v.id
  `) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/**
 * How long an inconsistency must have STOOD STILL before this pass acts on it.
 *
 * Deliberately layered on top of evidence that is already slow to produce: the
 * phantom reaper will not write `failed-start` until a sandbox has been absent
 * from 60 s of heartbeats (PHANTOM_ABSENCE_MS), and the synthetic CH-death path
 * only writes it when the agent itself reports the process gone. Two more
 * minutes on top of that is not a liveness test — it is a margin against the
 * ONE case this pass could get wrong, which is a row observed mid-write by
 * another writer whose transaction had not committed yet.
 */
export const ORPHAN_VOLUME_ATTACHMENT_GRACE_SECONDS = 120;

/** A live attachment this pass has settled, with the evidence it acted on. */
export type SettledOrphanVolumeAttachment = {
  attachmentId: string;
  volumeId: string;
  sandboxId: string;
  sandboxState: string;
  reason: 'sandbox_deleted' | 'lease_already_released';
};

/**
 * Settle a live volume attachment that no live sandbox can still be holding.
 *
 * THE DEFECT. A host-level SIGKILL of `cloud-hypervisor` is reported to the CP
 * as a synthetic CH-death (api/hosts.ts). That path flips the sandbox to
 * `failed-start` and releases the Local Volume PROJECTION — `volumes.state`
 * becomes `available`, `attached_to` becomes NULL — but it never touches
 * `volume_attachments`. The row stays live (`detached_at IS NULL`, state
 * `attached`), so `GET /v1/volumes/:id` answers `state: available` together
 * with `attachment_count: 1`: the volume advertises itself as free while still
 * carrying an attachment. The next attach then collides with
 * `volume_attachments_one_live_rw_per_legacy_volume_uq` and is refused, and
 * nothing clears it short of deleting the sandbox.
 *
 * WHAT COUNTS AS EVIDENCE. This repository has already reaped four live
 * customer VMs (prod, 2026-09-16, node-5) because one control-plane pass
 * concluded a sandbox was gone from a single partial view. So absence is never
 * the input here. Two DURABLE facts qualify a row, both read from the
 * `sandboxes` table, and each one is independently sufficient:
 *
 *   (A) `sandbox_deleted` — `deleted_at IS NOT NULL OR state = 'deleted'`.
 *       Terminal and irreversible: nothing un-deletes a sandbox. The delete
 *       handler already settles these rows inline; this is the safety net for
 *       a CP that died between its two writes.
 *
 *   (B) `lease_already_released` — the sandbox is in `failed-start` AND the
 *       control plane has ALREADY published the volume as free to every other
 *       caller (`volumes.attached_to` no longer names this sandbox, or
 *       `volumes.state` is no longer `attached`).
 *
 * WHY (B) IS NOT A REAP. `failed-start` is a recoverable state in this API —
 * `/start` retries it when `started_at` is set and `/resize` cold-boots it from
 * its own overlay — and `reconcileTerminalLocalVolumeLeases` above is explicit
 * that such a sandbox KEEPS its ext4 image. Branch (B) does not contradict
 * that, because it never takes a lease away: it only fires where the lease is
 * already gone. Once the volume reads `available`, a competing attach can be
 * admitted at any moment; the surviving attachment row protects nothing and
 * does nothing except refuse that attach with an index violation. Settling it
 * is therefore strictly safer than leaving it. Where the lease is INTACT
 * (`attached_to = sandbox_id AND state = 'attached'`) — an ordinary stop, or a
 * failed-start that kept its volume — this pass matches nothing at all, which
 * is what keeps a stop/start cycle's mount (matrix case 1) untouched.
 *
 * Branch (B) is further restricted to `driver = 'local'`, because that is the
 * only driver for which the legacy projection IS the lease. A shared volume is
 * multi-attach by design and its projection says nothing about who holds it.
 *
 * DRIVER SCOPE. `local` and `object_fuse` — exactly the set the colliding
 * partial unique index covers, and exactly the set the sandbox-delete path
 * settles. `juicefs` is deliberately excluded: the host keeps the attachment
 * state file, the virtiofsd export and the cross-host RW marker alive on the
 * shared filesystem, so tombstoning the CP row would make the CP believe a
 * volume is free while the host still holds it. Those rows already have an
 * owner in `dispatchDeletedSandboxJuicefsDetaches`, which drives a real host
 * detach instead of a bookkeeping write.
 *
 * NO HOST WORK. The VM is gone; there is nothing to unmount and no process to
 * tell. This pass enqueues no `volume.detach` and touches no guest. It also
 * skips any attachment whose `operation_command_id` is still live, so a detach
 * that IS in flight keeps its own completion path.
 *
 * Failing to reconcile is always safer than reconciling something alive: every
 * predicate above is re-proved inside the transaction, under the same row locks
 * the attach path takes and in the same order, and a row that moved is skipped
 * rather than forced.
 */
export async function reconcileOrphanedVolumeAttachments(
  client: any = db,
  limit = 200,
): Promise<SettledOrphanVolumeAttachment[]> {
  const grace = sql.raw(String(Number(ORPHAN_VOLUME_ATTACHMENT_GRACE_SECONDS)));
  const candidates = await client.execute(sql`
    SELECT a.id            AS attachment_id,
           a.volume_id     AS volume_id,
           a.sandbox_id    AS sandbox_id,
           a.state         AS attachment_state,
           a.attach_epoch  AS attach_epoch,
           a.driver        AS driver,
           a.mount_path    AS mount_path,
           v.org_id        AS org_id,
           v.state         AS volume_state,
           v.attached_to   AS volume_attached_to,
           s.state         AS sandbox_state,
           -- Written as IN rather than an equality, so this READ of a terminal
           -- state cannot be mistaken for a write of one by the
           -- destructive-path guard (destructivePaths.guard.test.ts).
           CASE WHEN (s.deleted_at IS NOT NULL OR s.state IN ('deleted'))
                THEN 'sandbox_deleted' ELSE 'lease_already_released' END AS reason
      FROM ${volumeAttachments} a
      JOIN ${volumes} v    ON v.id = a.volume_id
      JOIN ${sandboxes} s  ON s.id = a.sandbox_id
     WHERE a.detached_at IS NULL
       AND a.state IN ('pending', 'attached', 'detaching')
       AND a.driver IN ('local', 'object_fuse')
       -- A checkpoint lease is a deliberate, still-owned re-export of a live
       -- attachment. It is never an orphan.
       AND a.checkpoint_lease_id IS NULL
       AND a.updated_at < NOW() - make_interval(secs => ${grace})
       AND NOT EXISTS (
             SELECT 1 FROM ${hostCommands} c
              WHERE c.id = a.operation_command_id
                AND c.status IN ('pending', 'in_progress'))
       AND (
             (s.deleted_at IS NOT NULL OR s.state IN ('deleted'))
             OR (
                  a.driver = 'local'
              AND s.state = 'failed-start'
              AND s.stopped_at IS NOT NULL
              AND s.stopped_at < NOW() - make_interval(secs => ${grace})
              AND (v.attached_to IS DISTINCT FROM a.sandbox_id OR v.state <> 'attached')
                )
           )
     ORDER BY a.updated_at ASC
     LIMIT ${Math.max(0, Math.min(limit, 500))}
  `) as Array<{
    attachment_id: string;
    volume_id: string;
    sandbox_id: string;
    attachment_state: string;
    attach_epoch: number;
    driver: string;
    mount_path: string;
    org_id: string;
    volume_state: string;
    volume_attached_to: string | null;
    sandbox_state: string;
    reason: 'sandbox_deleted' | 'lease_already_released';
  }>;

  const settled: SettledOrphanVolumeAttachment[] = [];
  for (const row of candidates) {
    const applied = await client.transaction(async (tx: any) => {
      // Lock order is the attach path's order — sandbox, then volume, then the
      // attachment (api/volumes.ts). Taking these in any other order would
      // deadlock against a concurrent attach instead of serialising with it.
      const [sbx] = await tx.execute(sql`
        SELECT id, state, deleted_at, stopped_at
          FROM ${sandboxes} WHERE id = ${row.sandbox_id} FOR UPDATE
      `) as Array<{ id: string; state: string; deleted_at: Date | null; stopped_at: Date | null }>;
      if (!sbx) return null;
      const deleted = sbx.deleted_at !== null || sbx.state === 'deleted';
      // Re-prove the qualification against the LOCKED row. A sandbox that was
      // restarted between the scan and this transaction leaves here untouched.
      if (!deleted) {
        if (row.reason !== 'lease_already_released') return null;
        if (row.driver !== 'local' || sbx.state !== 'failed-start') return null;
        if (!sbx.stopped_at
          || Date.now() - new Date(sbx.stopped_at).getTime() < ORPHAN_VOLUME_ATTACHMENT_GRACE_SECONDS * 1000) return null;
      }

      const [vol] = await tx.execute(sql`
        SELECT id, state, attached_to, deleted_at
          FROM ${volumes} WHERE id = ${row.volume_id} FOR UPDATE
      `) as Array<{ id: string; state: string; attached_to: string | null; deleted_at: Date | null }>;
      if (!vol) return null;
      // Branch (B) only ever settles a row whose lease the control plane has
      // already given up. If the lease came back under the lock, stop.
      if (!deleted && vol.attached_to === row.sandbox_id && vol.state === 'attached') return null;

      const [att] = await tx.execute(sql`
        SELECT id, state, detached_at, attach_epoch, driver, checkpoint_lease_id, operation_command_id
          FROM ${volumeAttachments} WHERE id = ${row.attachment_id} FOR UPDATE
      `) as Array<{
        id: string; state: string; detached_at: Date | null; attach_epoch: number;
        driver: string; checkpoint_lease_id: string | null; operation_command_id: string | null;
      }>;
      if (!att || att.detached_at !== null || att.checkpoint_lease_id !== null) return null;
      if (att.driver !== row.driver || att.attach_epoch !== row.attach_epoch) return null;
      if (!['pending', 'attached', 'detaching'].includes(att.state)) return null;
      if (att.operation_command_id) {
        const [cmd] = await tx.execute(sql`
          SELECT status FROM ${hostCommands} WHERE id = ${att.operation_command_id}
        `) as Array<{ status: string }>;
        if (cmd && ['pending', 'in_progress'].includes(cmd.status)) return null;
      }

      // The VM is gone, so the terminal state is a statement about the record,
      // not a request to the host: `detached` when the sandbox itself is gone,
      // `failed` when the attachment outlived a VM that died under it.
      const terminalState = deleted ? 'detached' : 'failed';
      const attachmentError = deleted
        ? null
        : `sandbox ${row.sandbox_id} is ${sbx.state} and the volume lease was already released; attachment settled by the control plane`;
      await tx.execute(sql`
        UPDATE ${volumeAttachments}
           SET state = ${terminalState},
               detached_at = NOW(),
               updated_at = NOW(),
               error = ${attachmentError}
         WHERE id = ${row.attachment_id}
           AND detached_at IS NULL
      `);
      // Converge the legacy projection in the SAME transaction, and only while
      // it still names this sandbox — so a volume that has since been deleted,
      // or re-attached elsewhere, is never resurrected to `available` here.
      await tx.execute(sql`
        UPDATE ${volumes}
           SET attached_to = NULL,
               state = 'available',
               attached_device_path = NULL,
               attached_at = NULL
         WHERE id = ${row.volume_id}
           AND attached_to = ${row.sandbox_id}
           AND state IN ('attaching', 'attached', 'detaching')
           AND deleted_at IS NULL
      `);
      return {
        attachmentId: row.attachment_id,
        volumeId: row.volume_id,
        sandboxId: row.sandbox_id,
        sandboxState: sbx.state,
        reason: (deleted ? 'sandbox_deleted' : 'lease_already_released') as SettledOrphanVolumeAttachment['reason'],
      };
    });
    if (!applied) continue;
    settled.push(applied);
    console.warn(
      `[reconciler] settled orphan volume attachment ${applied.attachmentId} `
      + `volume=${applied.volumeId} sandbox=${applied.sandboxId} `
      + `(sandbox_state=${applied.sandboxState}, driver=${row.driver}, reason=${applied.reason}) `
      + '— the VM is gone, so this is control-plane bookkeeping only: no host command was enqueued',
    );
    void auditRaw({
      orgId: row.org_id,
      action: 'volume.attachment_reconciled',
      actorType: 'system',
      status: 'ok',
      resourceType: 'volume',
      resourceId: applied.volumeId,
      metadata: {
        attachment_id: applied.attachmentId,
        sandbox_id: applied.sandboxId,
        sandbox_state: applied.sandboxState,
        reason: applied.reason,
        driver: row.driver,
        mount_path: row.mount_path,
        attachment_state_before: row.attachment_state,
        volume_state_before: row.volume_state,
      },
    });
  }
  return settled;
}

async function cycle(): Promise<void> {
  // 0) Mark hosts as 'lost' when no heartbeat for >5 min. Lets the admin panel
  // hide them and the scheduler skip them. We capture the transition as a
  // host_event so the operator can see "host went down at 14:32" in the
  // timeline — without this, host-loss is invisible until the failover step
  // (1.5) actually moves a sandbox 10 minutes later.
  await demoteSilentHosts();

  // 0.5) Safety-net for host_recovered. /heartbeat is supposed to emit the
  // recovered edge directly, but recordHostEvent is fire-and-forget — a
  // transient DB hiccup at insert time silently drops the row and the
  // operator sees a host_lost with no matching host_recovered. This step
  // re-emits when state='ready' has a recent host_lost with no recovery
  // following it. recordHostEvent's dedupeWithinMinutes makes the call a
  // no-op when /heartbeat already wrote one, so this only fires when the
  // primary path actually dropped its insert.
  const stranded = await db.execute(sql`
    SELECT h.id AS id, last_lost.ts AS lost_ts
      FROM hosts h
      JOIN LATERAL (
        SELECT ts FROM host_events
         WHERE host_id = h.id AND kind = 'host_lost'
           AND ts > NOW() - INTERVAL '1 hour'
         ORDER BY ts DESC LIMIT 1
      ) AS last_lost ON TRUE
     WHERE h.state = 'ready'
       AND ${regionScope(sql`h.region`)}
       AND NOT EXISTS (
         SELECT 1 FROM host_events r
          WHERE r.host_id = h.id AND r.kind = 'host_recovered'
            AND r.ts > last_lost.ts
       )
     LIMIT 50
  `);
  if ((stranded as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const row of (stranded as any[])) {
      recordHostEvent({
        hostId: row.id,
        kind: 'host_recovered',
        severity: 'info',
        message: `host heartbeat resumed (reconciler safety-net)`,
        context: { reEmittedFromReconciler: true, lostAt: row.lost_ts },
        dedupeWithinMinutes: 60,
      });
    }
  }

  // 1) Causal state propagation: if a sandbox's driving cmd reached a
  // terminal status but the host-agent's completion stateUpdate never
  // landed (CP killed mid-POST, network blip, etc.), the row state is
  // out of sync with reality. Drive the row from the cmd. No time-based
  // grace — cmd visibility_timeout (per-op, hostCommandPolicy.ts) bounds
  // how long it takes for an in_progress cmd to reach 'failed'; this
  // sweep then propagates the terminal status within the next cycle.
  //
  // (a) Provisioning rows whose latest creating cmd is terminal → failed.
  await reconcileProvisioningRows();
  // (b) Pool snapshot-builder rows whose latest template.snapshot cmd is
  // terminal → deleted. (They stop being useful once the snapshot is
  // taken — host-agent kills the CH locally, this just brings the DB
  // row + capacity in line.)
  await reconcileSnapshotBuilderRows();
  // (c) Restoring rows whose restore_from_backup failed. Retry on a
  // different host up to PT_RESTORE_MAX_ATTEMPTS (default 3); after that,
  // mark terminal failed-start. Otherwise the sandbox would sit at
  // 'restoring' forever after one host-side failure (e.g. kernel missing).
  await reconcileRestoringFailures();
  // (c.2) NEVER-502 GUARD: cold-boot sandboxes that failed-start because the
  // in-VM agent never came up (vsock never bound / guest boot flaked) get
  // RE-DRIVEN onto a DIFFERENT host up to PT_BOOT_MAX_ATTEMPTS. So an
  // intermittent boot failure (or a whole bad host) is masked by a retry that
  // succeeds elsewhere; only after exhausting hosts does the row go terminal —
  // never an infinite 'provisioning'/502. Cause-independent: it doesn't matter
  // WHY the boot flaked, the session recovers or fails fast + clearly.
  await reconcileFailedColdBoots();
  // (d) Sandboxes stranded in a transitional state (stopping/starting/
  // resuming) because a lifecycle command was lost — host-agent crash/restart
  // or a duplicate unit stealing it from the queue. The command reconciler
  // marks the COMMAND terminal but nothing transitions the row, so it sits
  // there forever (a sandbox was found stuck 'stopping' for a day). Converge
  // it against the guest's actual liveness.
  await reconcileStuckTransitions();
  // (e) archive/unarchive aren't ping-based (no running guest) so they're not
  // covered by (d). A lost stateUpdate, or a CP death mid-/start (unarchive cmd
  // done but 'starting' never set), or /start's 60s wait elapsing while a big
  // S3 unarchive finished later, strands the row in 'unarchiving'/'archiving'
  // forever. Drive from the terminal cmd. Verified case: kortix-class archive
  // pull > 60s → /start returns 500, row stuck 'unarchiving'.
  await reconcileStuckArchive();
  // (f) Converge deleted tombstones after lost/raced completions. Failed starts
  // retain their local recovery files even when an older archive exists in S3.
  await reconcileDriftedTombstones();

  // (f2) ORPHANED WARM REPLICAS. A sandbox_replicas row pins a multi-GB jaildir
  // on a host that does not own the sandbox, and nothing ever removed one. On
  // 2026-08-17 that was 1137 rows for archived sandboxes and 68 for deleted
  // ones, holding ~3.9 TiB of the 5.4 TiB we had left before the 85% valve.
  await reconcileOrphanedReplicas();

  // (g) DUPLICATE GUEST IP guard. Two live VMs on one host booted with the same
  // 10.42.x.y ARP-fight: DNS keeps working (a short UDP round trip to the
  // gateway) while every TCP connection dies, so it reads to the user as "my
  // sandbox has no internet" with nothing failing anywhere we look.
  await reconcileDuplicateGuestIps();

  // (h2) TEMPLATE PREWARM. Assemble hot template rootfs images on hosts that
  // lack them, so the FIRST create of a new template generation on a host does
  // not spend p50 11s / p95 13.6s assembling ~20k chunks inside a user's session
  // start. Not awaited and never fatal — it is an optimisation, and the host
  // runs it under heavyOp so a booting guest always wins the disk.
  void (await import('./templatePrewarm')).prewarmTemplates()
    .catch((e: any) => console.warn(`[prewarm] pass failed: ${e?.message ?? e}`));

  // (h) PROBATION verification. A host returning from 'lost' is cordoned until
  // it proves — by booting a real sandbox through the real create path — that it
  // can actually serve. See probation.ts for the 2026-08-05 incident this closes.
  // NOT awaited: a cold first boot pulls an entire rootfs out of S3 and can take
  // minutes, and the cycle behind it does capacity, billing and failover. The
  // pass guards its own re-entry and swallows its own errors.
  void (await import('./probation')).verifyProbationHosts();

  // 1.6) Seamless host drain. Cold-migrate STOPPED sandboxes off draining hosts
  // (no connected user → invisible; auto-resumes on the new host on next access).
  await reconcileDrainingHosts();

  try {
    await (await import('./snapRepush')).repushStaleStopSnaps();
  } catch (e: any) {
    console.warn(`[reconciler] snap re-push pass failed: ${e.message}`);
  }

  // 1.6c) Fleet rebalance. Move stopped sandboxes DOWN the disk gradient so a
  // host never climbs alone into the 90% cordon, and so a newly added host
  // absorbs EXISTING load instead of only future placements. Declines on its own
  // whenever a drain is in flight, the fleet is level, or it moved recently.
  try {
    await rebalanceFleet();
  } catch (e: any) {
    // Purely an optimisation — it must never be able to break a reconcile cycle
    // that also does capacity, billing and failover.
    console.warn(`[reconciler] rebalance pass failed: ${e.message}`);
  }

  // 1.7) Stuck-'migrating' reaper (FMEA G4): a CP death mid-migrate (or a host
  // lost while migrating) strands a row in 'migrating' forever — no other pass
  // covers it (the stuck-transition sweep deliberately excludes 'migrating').
  // After a deadline far longer than any real migration (240s refs-poll + 600s
  // fetch + starts ≈ 15 min ceiling), converge to 'stopped' — recoverable via
  // /start; the source bytes are intact (migrate Step 5 cleanup is success-only).
  // Keyed on migratingSince (stamped by the migrate atomic claim).
  const stuckMig = await db.execute(sql`
    UPDATE ${sandboxes} SET state = 'stopped'
     WHERE state = 'migrating' AND deleted_at IS NULL
       AND (metadata#>>'{migratingSince}') ~ '^[0-9]+$'
       AND (metadata#>>'{migratingSince}')::bigint < ${Math.floor(Date.now() / 1000) - 900}
    RETURNING id`);
  if ((stuckMig as any[]).length) console.warn(`[reconciler] swept ${(stuckMig as any[]).length} stuck 'migrating' row(s) → stopped (orphaned mid-migrate)`);

  // 1.5) Host-loss auto-failover — see reconcileLostHostSandboxes().
  await reconcileLostHostSandboxes();

  // 1.51) A stop that could not snapshot leaves the sandbox unresumable while
  // reporting success (pause.go:427 and :443 both return nil). Recover from the
  // BACKUP — never from the stale stop-snap, and never past the freshness
  // window. See restoreLostStopSnap().
  try { await restoreLostStopSnap(); }
  catch (e: any) { console.warn(`[reconciler] lost-stop-snap restore err: ${e.message}`); }

  // 1.52) The other half of §1.5: a host that hard-resets and comes BACK never
  // becomes 'lost', so its sandboxes are phantom-reaped rather than failed over.
  // See restorePhantomReaped().
  try { await recreateHostManagedReaped(); }
  catch (e: any) { console.warn(`[reconciler] recreateHostManagedReaped: ${e?.message ?? e}`); }
  try { await restorePhantomReaped(); }
  catch (e: any) { console.warn(`[reconciler] phantom-restore err: ${e.message}`); }

  // 1.55) TEMPLATE-BUILD host-loss reaper — the §1.5 pattern above, but for
  // host_commands rather than sandboxes. See reconcileWedgedTemplateBuilds()
  // (bottom of file) for the full writeup of the bug and the fix.
  await reconcileWedgedTemplateBuilds();

  // 2) Phantom running — POOL VMs ONLY. We don't phantom-check user sandboxes here
  // because (a) the warmPool ping was producing false negatives under burst load
  // (TCP transient fail even against alive VMs), and (b) for user sandboxes the
  // truth-source is the host-agent's CH-process liveness, which propagates as a
  // 'failed-start' state via the command queue. User-visible reachability is
  // pinged at a slower cadence (every ~5th tick = ~50s) so the dashboard's
  // green badge isn't a lie when a guest kernel-panics or invm-agent dies —
  // users were getting "running" + 502 on every exec until manual delete.
  // Pool VMs are pinged every tick so warm-pool refills churn-free.
  const userPingTick = (phantomTickCounter++) % 5 === 0;
  // Skip sandboxes with an in-flight snapshot/backup/pause command — the
  // host pauses the guest VCPU for the duration (8 GiB kortix dumps clock
  // ~80 s), so invm-agent pings are GUARANTEED to fail in that window.
  // Without this exclusion the phantom counter ratchets to 3 mid-snapshot,
  // we deleted_at-flip the row, and the host-agent's next heartbeat reaps
  // CH with SIGKILL — surfacing as `snapshot: signal: killed`. Observed
  // in e2e flow 34 against the kortix fixture.
  const candidates = await db.execute(sql`
    SELECT s.id, s.internal_ip, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus, s.org_id,
           -- Billing attribution for the residual flush on the reap below. The
           -- pool marker is read here rather than assumed from org_id: this pass
           -- deliberately includes builder-org VMs, and they must not be billed.
           s.created_by, (s.metadata->>'pool') AS pool
      FROM ${sandboxes} s
     WHERE s.state = 'running'
       AND s.internal_ip IS NOT NULL
       AND s.deleted_at IS NULL
       -- Region scope: only ping guests on THIS CP's hosts. invm-agent dials the
       -- guest via the host's region-local proxy; a foreign-region CP can't reach
       -- it → false phantom-reap. Single-region → regionScope=true (no-op).
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND ( s.org_id = ${BUILDER_ORG_ID}
             ${userPingTick ? sql`OR s.started_at < NOW() - INTERVAL '60 seconds'` : sql`AND false`} )
       AND s.started_at IS NOT NULL
       AND s.started_at < NOW() - INTERVAL '30 seconds'
       -- Recent successful exec / file-op proves the guest is alive even when
       -- invm-agent is briefly unresponsive to a fresh ping (heavy CUDA init,
       -- multi-GB pip install, long-running ML inference). Without this the
       -- phantom counter ratchets to 3 while torch.cuda is busy loading
       -- cuBLAS/cuDNN, and we reap a perfectly healthy GPU sandbox.
       AND ( s.last_activity_at IS NULL
             OR s.last_activity_at < NOW() - INTERVAL '90 seconds' )
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} hc
          WHERE hc.sandbox_id = s.id
            AND hc.status IN ('pending','in_progress')
            AND hc.op IN ('sandbox.snapshot','sandbox.backup','sandbox.pause','template.snapshot')
       )
     ORDER BY s.started_at ASC NULLS FIRST
     LIMIT 400
  `);
  const rows = candidates as any[];
  const CONCURRENCY = 32;
  const results: PingResult[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    const batch = rows.slice(i, i + CONCURRENCY);
    // 5 s ping window — generous enough that heavy GPU init (CUDA context
    // creation, cudnn cache warmup), large dlopens, fsync-heavy installs,
    // or in-VM short stalls don't trip a phantom miss. The 3-miss threshold
    // below + 50 s userPingTick cadence still gives a hung-guest a ceiling
    // of ~2.5–3 min before reaping, which is the right SLA.
    // In-flight exec means user is actively driving the guest right now —
    // even if ping times out (CUDA loading cuBLAS, ML inference, big pip
    // install holding vsock), the sandbox is provably alive. Short-circuit
    // those without spending a vsock round-trip.
    const r = await Promise.all(batch.map(row =>
      hasInFlightExec(row.id)
        ? Promise.resolve<PingResult>('alive')
        : pingInvm(row.id, 5000).catch(() => 'host-unreachable' as PingResult)
    ));
    for (let j = 0; j < r.length; j++) results[i + j] = r[j];
  }
  // Per-host tally: if a host's pings are ALL coming back as host-unreachable,
  // that's a CP→host connectivity problem (firewall, TLS rotation, mTLS cert
  // gap, network blip) — not a guest-side failure. We log it loudly so ops
  // sees it, but we do NOT reap any sandbox on that host.
  const hostStats = new Map<string, { unreach: number; dead: number; total: number }>();
  for (let i = 0; i < rows.length; i++) {
    const h = rows[i].host_id as string | null;
    if (!h) continue;
    const s = hostStats.get(h) ?? { unreach: 0, dead: 0, total: 0 };
    s.total++;
    if (results[i] === 'host-unreachable') s.unreach++;
    if (results[i] === 'guest-dead') s.dead++;
    hostStats.set(h, s);
  }
  // Mass-guest-dead circuit breaker. When EVERY pinged candidate on a host
  // (≥3 of them) comes back 'guest-dead' in the same cycle, the far more
  // likely explanation is a broken CP→guest path (proxy misroute, vsock-proxy
  // cert/auth gap, host-side jail relocation) than 3+ guests dying in the
  // same 10 s window — verified incident 2026-06-11: a misrouted ping path
  // returned ENOENT/'guest-dead' for every sandbox and the reaper destroyed
  // 12 healthy VMs. Suppress reaping for that host and emit a host_event so
  // ops sees it. Escape hatch: if the all-dead condition PERSISTS ~5 min
  // (30 cycles) the verdict is almost certainly real (host up, host-agent
  // answering, guests consistently gone) — resume reaping so genuinely dead
  // fleets still converge. Counter resets the moment any guest answers.
  const suppressDead = new Set<string>();
  for (const [hostId, s] of hostStats) {
    if (s.total >= 3 && s.unreach === s.total) {
      console.log(`[reconciler] host ${hostId}: ${s.unreach}/${s.total} pings host-unreachable — CP→host comms broken, suppressing reaps on this host`);
    }
    if (s.total >= 3 && s.dead === s.total) {
      const streak = (hostAllDeadStreak.get(hostId) ?? 0) + 1;
      hostAllDeadStreak.set(hostId, streak);
      if (streak <= 30) {
        suppressDead.add(hostId);
        console.warn(`[reconciler] host ${hostId}: ${s.dead}/${s.total} pings guest-dead in one cycle — likely CP→guest path failure, suppressing reaps (streak ${streak}/30)`);
        const { recordHostEvent } = await import('./hostEvents');
        recordHostEvent({
          hostId,
          kind: 'mass_guest_dead',
          severity: 'error',
          message: `all ${s.dead} pinged sandboxes returned guest-dead in one cycle — reaps suppressed; check CP→guest vsock path`,
          context: { dead: s.dead, total: s.total, streak },
          dedupeWithinMinutes: 60,
        });
      } else {
        console.warn(`[reconciler] host ${hostId}: all-guest-dead persisted ${streak} cycles — treating as real, reaping resumes`);
      }
    } else {
      hostAllDeadStreak.delete(hostId);
    }
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const id: string = row.id;
    const r = results[i];
    if (r === 'alive') { phantomMisses.delete(id); continue; }
    // 'host-unreachable': CP can't talk to the host-agent. No truth-source about
    // the guest — must not reap. Leave the miss counter as-is so a transient
    // blip doesn't reset progress against a genuinely hung guest.
    if (r === 'host-unreachable') continue;
    // Circuit breaker tripped for this host — don't even count the miss;
    // a path-level failure says nothing about the individual guest.
    if (row.host_id && suppressDead.has(row.host_id)) continue;
    // 'guest-dead': host-agent reached, vsock socket missing or guest didn't
    // reply. This IS a guest-side failure; count toward reaping.
    const misses = (phantomMisses.get(id) ?? 0) + 1;
    phantomMisses.set(id, misses);
    if (misses >= 3) {
      // NO deleted_at here — same rule the heartbeat phantom reaper
      // (hosts.ts) already follows: leave a VISIBLE failed-start tombstone.
      // GET /v1/sandboxes and the dashboard filter deleted_at IS NULL, so
      // stamping deleted_at made wrongly-reaped sandboxes vanish without a
      // trace (verified incident 2026-06-11, 12 healthy VMs). The
      // failed-start TTL purge below ages tombstones out via
      // COALESCE(deleted_at, stopped_at). state='running' guard: a
      // concurrent /stop may have transitioned the row between the ping
      // and this write — don't clobber it back to failed-start.
      const reaped = (await db.execute(sql`
        UPDATE ${sandboxes}
           SET state = 'failed-start',
               error_message = 'reconcile: invm-agent unreachable',
               stopped_at = NOW()
         WHERE id = ${id} AND deleted_at IS NULL AND state = 'running'
        RETURNING id, stopped_at
      `) as any[])[0];
      // Bill what the reap ended, at the instant it ended. The state guard above
      // is what makes computeUntil unconditionally true here: the row was
      // 'running' when this statement matched it, and 'failed-start' is outside
      // the sampler's candidate states, so this is the last chance to charge
      // either compute or storage for that span.
      if (reaped) {
        await settleTransition({
          id, orgId: row.org_id, userId: row.created_by ?? null,
          cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb,
          endAt: new Date(reaped.stopped_at), computeUntil: true,
          pool: String(row.pool ?? '') === 'true', label: 'phantom reap',
        });
      }
      if (row.host_id) {
        await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        const { recordHostEvent } = await import('./hostEvents');
        recordHostEvent({
          hostId: row.host_id,
          sandboxId: id,
          kind: 'invm_unreachable',
          severity: 'error',
          message: `invm-agent didn't respond after 3 consecutive pings — sandbox marked failed-start`,
          context: { internalIp: row.internal_ip, misses },
        });
      }
      phantomMisses.delete(id);
      console.log(`[reconciler] phantom running → failed-start: ${id} (${row.internal_ip})`);
    }
  }

  // 3) Orphan host_commands: pending >10min and sandbox already deleted.
  const orphans = await db.execute(sql`
    UPDATE ${hostCommands} hc
       SET status = 'failed',
           error_message = 'reconcile: orphan (target sandbox deleted)',
           finished_at = NOW()
      FROM ${sandboxes} s
     WHERE hc.sandbox_id = s.id
       AND hc.status = 'pending'
       AND hc.created_at < NOW() - (${ORPHAN_CMD_AGE_MS / 1000} || ' seconds')::INTERVAL
       AND s.deleted_at IS NOT NULL
     RETURNING hc.id
  `);
  for (const row of (orphans as any[])) {
    console.log(`[reconciler] orphan cmd → failed: ${row.id}`);
  }

  // 3.1) Stuck `in_progress` host_commands. The host-agent picks a command,
  // sets status='in_progress' + picked_at, then crashes / restarts before
  // posting completion. Without a reaper these stay non-terminal forever.
  // Per-cmd visibility timeout (apps/api/src/hostCommandPolicy.ts) lets
  // interactive ops (sandbox.exec → 60s) fail-loud at minute 1 instead of
  // waiting the global 30-min default. Re-enqueue if attempts < max_attempts
  // (transient agent-crash retries); else mark failed.
  const { retried: stuckRetry, expired: stuckCmds } = await reapExpiredHostCommands();
  if ((stuckRetry as any[]).length) {
    console.log(`[reconciler] re-enqueued ${(stuckRetry as any[]).length} stuck in_progress commands for retry`);
  }
  if ((stuckCmds as any[]).length) {
    console.log(`[reconciler] reaped ${(stuckCmds as any[]).length} stuck in_progress commands (max_attempts exhausted)`);
  }

  // (sandbox-state ⇆ cmd-status reconciliation lives in cycle's §1 — see
  // reconcileProvisioningRows / reconcileSnapshotBuilderRows below.)

  // 3.15) WEDGE GUARD: terminalize templates stuck in state='building' whose
  // build is no longer live. The template-state transition (building → ready/
  // failed) lives ONLY in the /commands/complete handler (hosts.ts). When a
  // template.build_* command goes terminal WITHOUT that handler running — the
  // stuck-in_progress reaper above (3.1) marks the host_command 'failed' on
  // visibility-timeout, or a duplicate/late completion is dropped as a no-op —
  // NOTHING flips the templates row. It polls 'building' forever: verified live
  // 2026-07-22, host_commands 'failed' at 04:42 while templates.state stayed
  // 'building' 8.5 h later, so Kortix polled a ppwarm build that would never
  // resolve and the session never got a sandbox.
  //
  // Fire causally, not purely on time: a template is wedged iff it has been
  // building past a grace floor AND has NO live (pending/in_progress) build
  // command referencing it. The grace (45 min) sits above the build op's
  // visibility_timeout (1800s = 30 min default, hostCommandPolicy.ts) so the
  // command has always had its chance to go terminal + the 3.1 reaper to fire
  // first — this is the BACKSTOP, the primary path is the host reporting the
  // failure through /commands/complete. created_at is the build-start clock:
  // the row is inserted state='building' at enqueue and leaves 'building' the
  // instant it reaches ready/failed, so a stale created_at can never re-fire.
  // Scoped UPDATE + host_event mirrors the other reaper steps; ne(deprecated)
  // guards a mid-build DELETE. build_logs preserves any partial logs.
  const wedgedTpls = await dbGlobal.execute(sql`
    UPDATE templates t
       SET state = 'failed',
           build_logs = COALESCE(NULLIF(t.build_logs, ''), '')
             || E'\n[reconcile] build wedged in state=building > 45 min with no live build command — terminalized to failed so callers stop polling forever (see host_commands for the underlying failure).'
     WHERE t.state = 'building'
       AND t.created_at < NOW() - INTERVAL '45 minutes'
       -- Region scope: only reap templates whose build host is on THIS CP's
       -- hosts (or that were already un-pinned). A foreign-region CP must not
       -- terminalize another region's in-flight build. Single-region → no-op.
       AND (t.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = t.host_id AND ${regionScope(sql`rh.region`)}))
       -- No live PRODUCING command => the build is provably not running anymore.
       -- Exact op allow-list (buildOps.ts), NOT a LIKE template.build_ pattern: a
       -- lingering template.build_cancel must NOT count as "a build is still
       -- live" (it would suppress this terminalize), and template.patch MUST
       -- count (it produces an artifact but is not named build_*).
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} hc
          WHERE hc.op IN ${BUILD_PRODUCING_OPS_SQL}
            AND hc.payload->>'templateId' = t.id
            AND hc.status IN ('pending', 'in_progress')
       )
    RETURNING t.id, t.host_id, t.org_id, t.name
  `);
  if ((wedgedTpls as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const r of (wedgedTpls as any[])) {
      console.warn(`[reconciler] template ${r.id} (${r.name}) wedged in 'building' > 45 min with no live build cmd → failed`);
      if (r.host_id) {
        recordHostEvent({
          hostId: r.host_id,
          kind: 'template_build_wedged',
          severity: 'error',
          message: `template ${r.name} stuck 'building' > 45 min with no live build command — terminalized to failed`,
          context: { templateId: r.id, orgId: r.org_id, name: r.name },
          dedupeWithinMinutes: 60,
        });
      }
      // Notify the owning org (parity with the /commands/complete build result)
      // so an SDK subscribed to template lifecycle sees the failure and retries/
      // falls back instead of polling a build that will never resolve.
      try {
        const { fireWebhook } = await import('./webhookEmitter');
        if (r.org_id) fireWebhook(r.org_id, 'template.state_updated', {
          template_id: r.id, state: 'failed', reason: 'build_wedged',
        });
      } catch {}
    }
  }

  // 3.16) STALL-DETECTION reaper — the LIVE-host counterpart to the §3.15
  // wedge-guard above. §3.15 only fires once the underlying host_command has
  // ALREADY gone terminal (NOT EXISTS a live command); this covers the case
  // where the command is STILL live (host hasn't crashed, isn't 'lost') but
  // the build itself has gone silent past a threshold. Deliberately kept
  // disjoint from a host-loss reaper (any future one gated on h.state='lost',
  // e.g. the templates.build_* host-loss fix under review as PR #190) by
  // gating on h.state <> 'lost' here — the two can never claim the same row.
  // See reconcileStalledTemplateBuilds() (bottom of file) for the full writeup.
  await reconcileStalledTemplateBuilds();

  // 3.2) Reap orphan host_commands: sandbox row got hard-deleted (legacy
  // data path). The DB integrity migration scrubbed existing ones; this
  // catches future drift so the count stays at 0 instead of growing.
  // pg_stat_statements showed this query as the #1 by total exec time
  // (56 ms × every 10 s cycle = 5 % of one core burned). Two fixes:
  //   (a) Only check commands created in the last 7 days (older ones
  //       were validated by a prior sweep and host_commands TTL purges
  //       finalised ones at >7 d anyway).
  //   (b) Only run every 30th cycle (~5 min). Ghost commands are a
  //       legacy-drift safety net, not a hot path.
  if ((phantomTickCounter % 30) === 0) {
    const ghosts = await db.execute(sql`
      DELETE FROM ${hostCommands} c
       WHERE c.sandbox_id IS NOT NULL
         AND c.created_at > NOW() - INTERVAL '7 days'
         AND NOT EXISTS (SELECT 1 FROM ${sandboxes} s WHERE s.id = c.sandbox_id)
       RETURNING c.id
    `);
    if ((ghosts as any[]).length) {
      console.log(`[reconciler] deleted ${(ghosts as any[]).length} ghost host_commands`);
    }
  }

  // 3.3) Sweep orphan pending volumes. Extracted below so the exact predicate
  // is testable and so a failure cannot cost the rest of the cycle.
  await sweepOrphanPendingVolumes();

  // Shared Volume deletion is explicitly asynchronous. The user-visible
  // tombstone is committed by DELETE /v1/volumes/:id first; this bounded,
  // idempotent pass eventually removes only that volume's isolated data
  // namespace. It is deliberately detached from the control-loop await path:
  // provider throttling must not delay host-loss/failover reconciliation.
  void reapDeletedSharedVolumes();
  if (Date.now() - lastSharedVolumeUsageReconcileAt >= 15 * 60_000) {
    lastSharedVolumeUsageReconcileAt = Date.now();
    void reconcileSharedVolumeUsage();
  }

  // An attach/detach request intentionally stops waiting after the command's
  // visibility budget. The host can still complete after that HTTP response,
  // so command completion—not request timing—is the authority for attachment
  // state. This also releases a retry lease only after a definitive failure.
  await reconcileSharedVolumeAttachments();
  // A durability barrier is committed before its response is written, so a
  // control plane that died between the two left a `pending` receipt with no
  // verdict. Re-drive it here rather than leaving a caller polling a row
  // nothing will ever advance.
  await reconcileVolumeBarriers();
  await reconcileJuicefsVolumeOperations();
  await replayUncertainJuicefsOperations();
  // Runs after the replayer, never before: an operation that is about to be
  // re-driven this cycle must get that chance before anything retires it.
  await retireExhaustedJuicefsOperations();
  await dispatchDeletedSandboxJuicefsDetaches();
  await reconcileJuicefsHostEnrollments();
  await reconcileJuicefsSnapshotRetention();
  await reconcileJuicefsEmergencyWriteLock();
  // An old attach can have succeeded physically after its CP epoch CAS lost.
  // This runs separately from emergency locking because it targets the exact
  // original host/epoch and never repurposes a later desired attachment.
  await reconcileJuicefsManualAttachTransportFences();
  // Phase two happens only after normal lifecycle reconciliation has had a
  // chance to drain writes admitted before the root-loss incident. It then
  // locks current roots and snapshots immutable repair identities.
  await advanceJuicefsFilesystemRecoveryRootFencing();
  await reconcileJuicefsTransportClosure();
  await dispatchJuicefsTransportClosure();
  await advanceJuicefsQuotaRecoveryHandoffs();
  // A v0 root-client incident owns the write fence before ordinary desired
  // attachment replay. It may use its exact incident host even while normal
  // scheduler capability is withdrawn.
  await dispatchPendingJuicefsQuotaRecovery();
  await dispatchPendingJuicefsGitProjectQuotaRecovery();
  await dispatchPendingJuicefsRootRecoveryAcks();
  await advanceJuicefsFilesystemRecoveryReattach();
  await dispatchPendingJuicefsCheckpoints();
  await dispatchPendingJuicefsAttachments();
  // Do not clear a per-volume recovery fence here. The global epoch is the
  // sole release authority after all volume and Git project reattaches prove
  // their new epochs; clearing one child early would resume a live writer.
  await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks();
  await finalizeJuicefsFilesystemRecoveryEpoch();
  await dispatchPendingJuicefsGitWorkspaceCreates();
  await reconcileJuicefsGitWorkspaceRetention();
  await dispatchPendingJuicefsGitWorkspaceDeletes();
  await reconcileScheduledJuicefsUsage();
  await reconcileJuicefsGitProjectUsage();
  await reconcileJuicefsUsageEvidenceOutbox();
  await reconcileJuicefsGitUsageEvidenceOutbox();

  // A CP process can disappear after admitting a multi-object generation
  // operation. Recover the admission state without ever declaring a partial
  // restore consistent or writable.
  await reconcileSharedVolumeSnapshotOperations();
  await reconcileLocalVolumeSnapshotOperations();

  // 3.4) Release Local Volume leases only when their sandbox is terminally
  // deleted. `failed-start` is recoverable: sandbox.start replays the same CH
  // disk graph, so clearing its DB lease while that sandbox can resume lets a
  // second VM acquire the same ext4 image. Cloud Hypervisor then rejects the
  // second writer (or, without its lock, both guests would corrupt the disk).
  const strandedVols = await reconcileTerminalLocalVolumeLeases(db);
  if (strandedVols.length) {
    console.log(`[reconciler] freed ${strandedVols.length} terminal Local Volume lease(s)`);
  }

  // 3.4a) The other half of the same pair. Step 3.4 converges the volume's
  // projection; nothing converged the ATTACHMENT row, so an abrupt VM death
  // left a volume reading `available` with a live attachment still on it —
  // free to every caller and attachable by none. Settles that row (and the
  // projection with it, in one transaction) only on durable evidence that no
  // live sandbox can still be holding it. See the function's own comment for
  // why `failed-start` qualifies for exactly one of the two branches.
  const orphanAttachments = await reconcileOrphanedVolumeAttachments(db);
  if (orphanAttachments.length) {
    console.log(`[reconciler] settled ${orphanAttachments.length} orphaned volume attachment(s)`);
  }

  // 3.4b) Detach volumes whose attached sandbox MOVED to a different host. v1
  // volumes are host-local and don't follow a sandbox across hosts (no
  // volume.transfer in the host-agent). The /migrate + cross-host /resume paths
  // now refuse up front (migration.ts), but the S3-reconstitution paths —
  // archived unarchive on a new host, /restore-from-backup, host-loss
  // auto-failover, restore-retry — re-place the sandbox on a fresh host and
  // leave the volume row state='attached' pointing at a sandbox that's no
  // longer co-located: falsely "in use", un-reattachable, and its data sitting
  // on the old host_id (gone, if that host was lost). This single sweep catches
  // every such path: detach it (data stays on its host_id where reachable) and
  // surface a volume_stranded event so the user knows the sandbox lost its
  // volume. Fires within 10s of any cross-host re-placement.
  const movedVols = await db.execute(sql`
    UPDATE ${volumes} v
       SET attached_to = NULL, state = 'available',
           attached_device_path = NULL, attached_at = NULL
      FROM ${sandboxes} s
     WHERE v.attached_to = s.id
       AND v.state = 'attached'
       AND v.deleted_at IS NULL
       AND s.deleted_at IS NULL
       AND s.host_id IS NOT NULL
       AND s.host_id IS DISTINCT FROM v.host_id
     RETURNING v.id, v.host_id AS vol_host, s.id AS sandbox_id, s.host_id AS sbx_host
  `);
  if ((movedVols as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const r of (movedVols as any[])) {
      recordHostEvent({
        hostId: (r.vol_host ?? r.sbx_host) as string,
        sandboxId: r.sandbox_id as string,
        kind: 'volume_stranded',
        severity: 'error',
        message: `volume ${r.id} detached: sandbox moved to host ${r.sbx_host} but v1 volumes are host-local — data remains on ${r.vol_host}`,
        context: { volumeId: r.id, volumeHost: r.vol_host, sandboxHost: r.sbx_host },
        dedupeWithinMinutes: 60,
      });
    }
    console.log(`[reconciler] detached ${(movedVols as any[]).length} cross-host-stranded volume(s)`);
  }

  // 3.45 + 3.46) TTL sweeps — gated to every 30th cycle (~5 min).
  // The retention windows are 7 days / 30 days, so a 5-min lag is
  // irrelevant. Before the gate, each TTL DELETE was running every
  // 10s and burning ~45 ms on a 67k-row scan even when 0 rows were
  // eligible (pg_stat_statements showed it as a top-3 hot query).
  // Pairs with the same pattern already used for the ghost-cmd sweep.
  if ((phantomTickCounter % 30) === 0) {
    // host_commands: drop done/failed > 7 days. audit_events keeps the
    // longer log (org rows: per-org caps below; platform rows: indefinitely);
    // this table is just the queue.
    const reapedCmds = await db.execute(sql`
      DELETE FROM ${hostCommands}
       WHERE status IN ('done', 'failed')
         AND COALESCE(finished_at, created_at) < NOW() - INTERVAL '7 days'
       RETURNING id
    `);
    if ((reapedCmds as any[]).length > 100) {
      console.log(`[reconciler] purged ${(reapedCmds as any[]).length} old host_commands (>7d)`);
    }

    // audit_events retention — PER-ORG caps. Trim each org to its most-recent
    // auditMaxRows AND drop rows older than auditMaxAgeDays, both resolved via
    // orgLimits() (default → tier → org override); admin-editable, no deploy.
    // ORG-SCOPED rows only (org_id NOT NULL): platform forensics — admin.access.*,
    // config.*, admin.impersonation_*, admin.user_*, org-less rows — stay exempt
    // (SECURITY.md leans on them). auth.admin_token_used carries the admin org id
    // so exclude it by action too. Candidate orgs = those over the SMALLEST cap
    // anywhere (default or any override) so a lowered per-org cap is never missed;
    // each is then trimmed to its exact resolved limits. Per-org DELETE is batched
    // (LIMIT) so a big backlog drains over subsequent ~5-min ticks without blowing
    // the 30s statement_timeout. Rides audit_org_time_idx.
    // audit_events is a global table (db/ownership.ts): retention runs in the home region only.
    if (isHomeRegion()) try {
      const ov = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) || {};
      const ovNums = (k: string) => Object.values(ov).map((e: any) => Number(e?.[k])).filter((n) => Number.isFinite(n) && n > 0);
      const minRows = Math.max(1, Math.min(cfgNumber(K.AUDIT_MAX_ROWS), ...ovNums('auditMaxRows')));
      const minAge  = Math.max(1, Math.min(cfgNumber(K.AUDIT_MAX_AGE_DAYS), ...ovNums('auditMaxAgeDays')));
      const heavy = await db.execute(sql`
        SELECT org_id FROM ${auditEvents}
         WHERE org_id IS NOT NULL AND action <> 'auth.admin_token_used'
         GROUP BY org_id
        HAVING count(*) > ${minRows}
            OR min(created_at) < NOW() - make_interval(days => ${minAge})
      `);
      let auditReaped = 0;
      for (const row of heavy as any[]) {
        const lim = orgLimits(row.org_id);
        const reaped = await db.execute(sql`
          DELETE FROM ${auditEvents}
           WHERE id IN (
             SELECT id FROM (
               SELECT id, created_at,
                      row_number() OVER (ORDER BY created_at DESC) AS rn
                 FROM ${auditEvents}
                WHERE org_id = ${row.org_id} AND action <> 'auth.admin_token_used'
             ) t
             WHERE t.rn > ${lim.auditMaxRows}
                OR t.created_at < NOW() - make_interval(days => ${lim.auditMaxAgeDays})
             LIMIT 20000
           )
           RETURNING id
        `);
        auditReaped += (reaped as any[]).length;
      }
      if (auditReaped > 100) {
        console.log(`[reconciler] purged ${auditReaped} audit_events across ${(heavy as any[]).length} org(s) (per-org rows/age caps)`);
      }
    } catch (e: any) {
      console.warn(`[reconciler] audit retention err: ${e?.message ?? e}`);
    }

    await purgeSoftDeletedSandboxes();

    // failed-start: a tighter TTL on terminal-failure rows. The general 30 d
    // sweep above still applies, but failed-start rows have no UX value past
    // a day (the user's SDK has reacted long before), and at scale they
    // accumulate in admin views + GET /v1/sandboxes responses. Tunable via
    // PT_FAILED_START_TTL_HOURS (default 24).
    const failedStartTTL = Math.max(1, parseInt(process.env.PT_FAILED_START_TTL_HOURS ?? '24'));
    // COALESCE(deleted_at, stopped_at): reaper-minted tombstones (ping +
    // heartbeat phantom reapers) deliberately leave deleted_at NULL so the
    // row stays visible — they age out here via the stopped_at the reap
    // stamped. created_at backstop for legacy rows with neither.
    //
    // THIS IS THE AMPLIFIER, and it is why #606 never actually saved anything.
    // Every non-destructive mark above deliberately leaves deleted_at NULL so the
    // row stays visible and the disk stays kept by reapDisk — and then this
    // statement HARD-DELETED it 24 h later, at which point the row is gone, so no
    // walk-back can find it and reapDisk's keep-set no longer contains the id.
    // The automatic recovery window (PHANTOM_RESTORE_WINDOW_MS) is 60 MINUTES; a
    // human has 24 h and no notification. So a mark that "kept the data" was a
    // deletion on a one-day delay.
    //
    // Split by the same proof: rows that never held data keep the 24 h TTL (they
    // are the accumulation this TTL was written for — failed creates). Rows that
    // DID hold data are retained instead, BOUNDED so this is not a leak:
    //   - by age: FAILED_START_KEEP_DAYS, the 30-day horizon the tombstone sweep
    //     above already uses. Not a new number.
    //   - by count: FAILED_START_KEEP_MAX, oldest destroyed first, so a runaway
    //     marker cannot fill the fleet. Derivation is at the constant.
    // Exhaustion is LOUD in both directions: a warn at half the cap (before
    // anything is lost) and a per-row warn naming the S3 keys when the bound
    // finally destroys a last copy, because that must never be silent.
    //
    // RETURNING id is enough HERE and only here: since migration 0044 the
    // sandbox_deletions trigger fires on DELETE too and captures org_id plus
    // every S3 key at the instant of the delete. This statement returning `id`
    // alone is how the orphaned backup objects in S3 became unattributable —
    // there was no record of what they were or whose. That is now the ledger's
    // job, in one place, for every writer including a hand-run psql DELETE.
    const reapedFailedStart = await db.execute(sql`
      DELETE FROM ${sandboxes}
       WHERE state = 'failed-start'
         AND ${NEVER_HELD_DATA_SQL}
         AND COALESCE(deleted_at, stopped_at, created_at) < NOW() - (${failedStartTTL} || ' hours')::INTERVAL
       RETURNING id
    `);
    if ((reapedFailedStart as any[]).length > 0) {
      console.log(`[reconciler] purged ${(reapedFailedStart as any[]).length} failed-start rows (>${failedStartTTL}h, never held data)`);
    }
    const keptWithData = await db.execute(sql`
      SELECT count(*)::int AS n FROM ${sandboxes}
       WHERE state = 'failed-start' AND deleted_at IS NULL AND NOT ${NEVER_HELD_DATA_SQL}
    `) as any[];
    const keptN = keptWithData[0]?.n ?? 0;
    if (keptN >= FAILED_START_KEEP_MAX / 2) {
      console.warn(`[reconciler] RETENTION PRESSURE: ${keptN}/${FAILED_START_KEEP_MAX} failed-start rows retained for their data. `
        + `At the cap the OLDEST are destroyed with their disks — triage them.`);
    }
    const reapedWithData = await db.execute(sql`
      DELETE FROM ${sandboxes}
       WHERE id IN (
         SELECT id FROM ${sandboxes} s
          WHERE s.state = 'failed-start' AND NOT ${NEVER_HELD_DATA_SQL}
            AND (COALESCE(s.deleted_at, s.stopped_at, s.created_at) < NOW() - (${FAILED_START_KEEP_DAYS} || ' days')::INTERVAL
                 OR s.id NOT IN (
                   SELECT id FROM ${sandboxes}
                    WHERE state = 'failed-start' AND NOT ${NEVER_HELD_DATA_SQL}
                    ORDER BY COALESCE(deleted_at, stopped_at, created_at) DESC
                    LIMIT ${FAILED_START_KEEP_MAX}))
       )
       RETURNING id, org_id, backup_s3_key, archive_s3_key, snap_refs_rootfs_key
    `) as any[];
    for (const r of reapedWithData) {
      // The row goes; the S3 objects deliberately do NOT get reaped here (unlike
      // the 30-day tombstone sweep above), so these keys stay restorable by hand.
      // Bounded by the same 30 d / 200 rows, which is what makes that affordable.
      console.warn(`[reconciler] DROPPING RETAINED failed-start row ${r.id} (org=${r.org_id}): bound reached `
        + `(${FAILED_START_KEEP_DAYS}d / ${FAILED_START_KEEP_MAX} rows). S3 objects KEPT — backup=${r.backup_s3_key ?? '-'} archive=${r.archive_s3_key ?? '-'} snap=${r.snap_refs_rootfs_key ?? '-'}`);
    }

    // sandbox_idempotency_keys: 24 h TTL. Gated to at most hourly on top of the
    // 5-min gate above — the table is tiny and opt-in, and an unbounded DELETE
    // on a 10 s cycle is exactly the pattern the TTL gate exists to avoid.
    // Batched via ctid so a backlog drains over subsequent hours instead of
    // risking the statement timeout. No leader election is needed: multiple CP
    // instances racing this is idempotent by construction.
    if (Date.now() - lastIdemPurgeAt > 3_600_000) {
      lastIdemPurgeAt = Date.now();
      try {
        const reapedKeys = await db.execute(sql`
          DELETE FROM sandbox_idempotency_keys
           WHERE ctid IN (
             SELECT ctid FROM sandbox_idempotency_keys
              WHERE created_at < NOW() - INTERVAL '24 hours'
              LIMIT 5000
           )
           RETURNING key
        `);
        if ((reapedKeys as any[]).length > 0) {
          console.log(`[reconciler] purged ${(reapedKeys as any[]).length} idempotency keys (>24h)`);
        }
      } catch (e: any) {
        console.warn(`[reconciler] idempotency-key purge err: ${e?.message ?? e}`);
      }
    }

    // templates: hard-delete rows in state='deprecated' once zero sandboxes
    // (live OR soft-deleted) reference them. By the time the sandbox purge
    // above has drained, mock/inline/old-version templates have no FK refs
    // left and can be dropped — keeping them around is just admin-view
    // clutter and confusing for operators picking a template. On-disk
    // rootfs.ext4 files stay until an operator runs the cleanup script;
    // we don't auto-rm them from a reconciler because the wrong delete is
    // unrecoverable.
    const reapedTpls = await dbGlobal.execute(sql`
      DELETE FROM templates t
       WHERE t.state = 'deprecated'
         AND NOT EXISTS (SELECT 1 FROM ${sandboxes} s WHERE s.template_id = t.id)
       RETURNING id
    `);
    if ((reapedTpls as any[]).length > 0) {
      console.log(`[reconciler] purged ${(reapedTpls as any[]).length} deprecated templates (0 sandbox refs)`);
    }
  }

  // 3.5) Auto-lifecycle enforcement.
  //   auto_stop_minutes:   running, no activity for N min  →  queue sandbox.stop
  //   auto_archive_days:   stopped for N days              →  queue sandbox.archive
  //   auto_delete_days:    archived for N days             →  set deleted_at
  // 0 disables a given step. Auto-stop lives in enforceIdleStop() (extracted so
  // the exact idle-clock predicates are fence-testable — this is where a subtle
  // started_at/last_activity_at COALESCE nuance let idle boxes run for weeks;
  // see the function).
  await enforceIdleStop();

  await enforceAutoArchive();
  await reapNeverUsedTemplates();
  await reapSupersededTemplates();
  await enforceAutoDelete();

  // 3.52) Negative-balance reaper (billing enforcement). Orgs whose prepaid
  // balance has been below zero longer than the grace window get their running
  // sandboxes STOPPED — never deleted: disk is kept, and /start works again
  // the moment the balance recovers (the spend gate 402s until then). Grace
  // exists because debits land on the 60s sampler cadence — a box legitimately
  // runs a little past $0 before its debit posts. Internal orgs, pool VMs, and
  // the builder org are exempt; the allowlist scopes pilot rollouts. Same
  // stop mechanics as auto-stop above (UPDATE → 'stopping' + sandbox.stop).
  // try/catch so a reaper failure (bad allowlist value, missing column on a
  // drifted env) can never starve the later cycle steps — 3.55 disk-pressure
  // and step 4 capacity self-heal run every cycle no matter what.
  try { await reapNegativeBalances(); }
  catch (e: any) { console.warn(`[reconciler] negative-balance reap err: ${e.message}`); }

  // 3.52a) Suspension cleanup. A suspended org whose optional cleanup grace has
  // elapsed gets its running sandboxes STOPPED, on exactly the same terms as the
  // negative-balance reaper above: stopped, never archived and never deleted, so
  // unsuspending and starting restores the tenant intact. Orgs suspended without
  // a grace (the default) are untouched — their boxes keep running, they just
  // can't start new ones. Own try/catch for the same starvation reason.
  try { await reapSuspendedOrgs(); }
  catch (e: any) { console.warn(`[reconciler] suspension cleanup reap err: ${e.message}`); }

  // 3.52b) Tier-upgrade safety-net sweep. The event hooks (checkout grant,
  // auto-topup settle, card capture, email verification) cover the moment
  // qualification changes, but this catches what they can't: reclaim (a
  // refund/chargeback/card-removal revoking a condition) and rolling-30d
  // window expiry. Flag-gated and never throws on its own; try/catch here
  // only mirrors the guard every other sweep in this cycle already uses, so
  // a defensive bug in it can't starve the steps after it.
  try { await sweepTierUpgrades(); }
  catch (e: any) { console.warn(`[reconciler] tier-upgrade sweep err: ${e.message}`); }

  // 3.53) FINALIZE the metering watermark for soft-deleted sandboxes. This is the
  // net under every terminal path the reconciler owns (host-loss failover,
  // restore/boot budget exhaustion, phantom reap, auto-delete, /sweep-failed) plus
  // any delete whose own flush failed or never ran.
  //
  // It used to be one set-based UPDATE that stamped finalized_at and nothing else.
  // Blind-stamping is a silent revenue drop AND a race: whenever this cycle beat
  // the delete handler's flush, it closed the watermark first and the residual
  // interval — everything since the last 60s sample — was thrown away with no
  // error anywhere. Now each open row is FINALIZED for real (billed, charged, then
  // stamped, all in one transaction), and the flush's compare-and-swap makes the
  // two paths mutually exclusive: whoever gets there second sees finalized_at set
  // and writes nothing.
  await closeDeletedWatermarks();

  // 3.54) REPAIR: adopt any live sandbox that has no watermark row.
  //
  // The sampler INNER JOINs the watermark, so an orphan is billed $0 FOREVER and
  // every health counter stays green (`lost=0`, and the candidates===0 warning
  // needs the WHOLE fleet to bill nothing, so one healthy box masks any number of
  // orphans). Orphans are created by the deploy itself: the migrator runs before
  // the swap, so the old color serves POST /v1/sandboxes with no ensureWatermark
  // for the length of the rollout. ensureWatermark is also fire-and-forget, so a
  // DB blip after the create transaction commits leaves one behind.
  //
  // Adopting at now() deliberately forfeits the un-anchored past rather than
  // guessing created_at, which would retro-bill up to MAX_SAMPLE_SECS per box on a
  // fleet that has just finished deploying. Under-bill once, then meter correctly.
  try {
    const adopted = await db.execute(sql`
      INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at)
      SELECT s.id, now(), now(), now()
        FROM ${sandboxes} s
        LEFT JOIN sandbox_billing_watermark w ON w.sandbox_id = s.id
       WHERE w.sandbox_id IS NULL
         AND s.deleted_at IS NULL
      ON CONFLICT (sandbox_id) DO NOTHING
      RETURNING sandbox_id
    `) as any[];
    if (adopted.length) {
      console.warn(`[reconciler] adopted ${adopted.length} sandbox(es) with no billing watermark — they were billing $0`);
    }
  } catch (e: any) { console.warn(`[reconciler] watermark repair err: ${e.message}`); }

  // 3.55) In-VM disk pressure. host-agent polls each running sandbox's
  // statfs("/") every ~30 s and ships it in heartbeat as sandboxDiskStats[].
  // We persist that onto sandboxes.metadata.vmDisk (see hosts.ts heartbeat
  // handler). Here we read it back and emit graduated events.
  //
  // This closes the gap that wedged the kortix-computer Suna flow today:
  // /tmp leaked bun-PTY .so files to 100% rootfs → opencode SQLite hit
  // ENOSPC → 500 on every endpoint → kortix-master proxy stuck "starting"
  // → admin saw a green "running" badge for hours. With this step the
  // operator sees vm_disk_pressure in the events tab before the cascade.
  const vmWarnPct = parseInt(process.env.PT_VM_DISK_WARN_PCT ?? '85');
  const vmCritPct = parseInt(process.env.PT_VM_DISK_CRIT_PCT ?? '95');
  const vmPressureRows = await db.execute(sql`
    SELECT id, host_id,
           (metadata->'vmDisk'->>'usedPct')::int    AS used_pct,
           (metadata->'vmDisk'->>'availBytes')::bigint AS avail_bytes
      FROM ${sandboxes}
     WHERE state = 'running'
       AND deleted_at IS NULL
       AND (metadata->'vmDisk'->>'usedPct')::int >= ${vmWarnPct}
       -- Region scope: the critical-band self-heal dials freeTempSpaceInvm on the
       -- guest (region-local); a foreign CP can't reach it. Single-region → no-op.
       AND (host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = host_id AND ${regionScope(sql`rh.region`)}))
     LIMIT 100
  `);
  if ((vmPressureRows as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    const { freeTempSpaceInvm } = await import('./invmAgent');
    for (const r of (vmPressureRows as any[])) {
      const used = r.used_pct as number;
      const critical = used >= vmCritPct;
      // dedupeWithinMinutes=60: each band only emits once per hour per
      // sandbox so a long-stuck guest doesn't bury the events feed.
      recordHostEvent({
        hostId: r.host_id,
        sandboxId: r.id,
        kind: 'vm_disk_pressure',
        severity: critical ? 'error' : 'warn',
        message: `in-VM rootfs ${used}% used${critical ? ' (critical)' : ''}`,
        context: { usedPct: used, availBytes: r.avail_bytes, threshold: critical ? vmCritPct : vmWarnPct },
        dedupeWithinMinutes: 60,
      });
      // Self-heal at critical only. Rate-limited by the same dedup logic
      // on vm_disk_freed: we don't fire free_temp_space more than once per
      // hour per sandbox, so a permanently-leaking service doesn't get
      // its /tmp wiped every 10 s.
      if (critical) {
        const recent = await db.execute(sql`
          SELECT 1 FROM host_events
           WHERE sandbox_id = ${r.id} AND kind = 'vm_disk_freed'
             AND ts > NOW() - INTERVAL '1 hour' LIMIT 1
        `);
        if (!(recent as any[]).length) {
          try {
            const res = await freeTempSpaceInvm(r.id);
            const freed = res?.freed_bytes ?? 0;
            recordHostEvent({
              hostId: r.host_id,
              sandboxId: r.id,
              kind: 'vm_disk_freed',
              severity: 'info',
              message: `self-heal freed ${(freed / (1024 * 1024)).toFixed(1)} MiB`,
              context: { freedBytes: freed, usedPctBefore: used },
            });
          } catch (e: any) {
            console.warn(`[reconciler] free_temp_space failed for ${r.id}: ${e?.message ?? e}`);
          }
        }
      }
    }
  }

  // 3.6) Disk-pressure emergency archive. When a host's filesystem fills
  // past PT_HOST_DISK_PRESSURE_PCT (default 85), force-archive its oldest
  // stopped sandbox to free local jail-dir bytes. Rate-limited to one per
  // reconciler cycle per host so we don't tar-storm IO. Acts as a safety
  // net for ops that don't set auto_archive_days; the primary lifecycle
  // path stays time-based.
  const pressureThreshold = parseFloat(process.env.PT_HOST_DISK_PRESSURE_PCT ?? '85') / 100;
  const pressureRows = await db.execute(sql`
    WITH stressed AS (
      SELECT id,
             (metadata->'diskUsage'->>'fsTotalBytes')::bigint AS total,
             (metadata->'diskUsage'->>'fsAvailBytes')::bigint AS avail
        FROM ${hosts}
       WHERE state = 'ready'
         AND extract(epoch from now() - last_heartbeat) < 60
         AND (metadata->'diskUsage'->>'fsTotalBytes') IS NOT NULL
         AND ${regionScope(sql`region`)}
    )
    SELECT id FROM stressed
     WHERE total > 0
       AND (total::float - avail::float) / total::float >= ${pressureThreshold}
  `);
  for (const h of (pressureRows as any[])) {
    // Backpressure (2026-07-21 archive-storm): don't queue another archive on a
    // host that already has some in flight. Without this, a slow/failing S3
    // upload lets the 10s cadence stack dozens of concurrent archives → NIC
    // saturation → every upload deadlines → disk never frees → more archives.
    // The host-agent now caps archive CONCURRENCY too; this caps what we QUEUE.
    const inflight = (await db.execute(sql`
      SELECT count(*)::int AS n FROM ${sandboxes}
       WHERE host_id = ${h.id} AND state = 'archiving' AND deleted_at IS NULL
    `) as any[])[0].n as number;
    if (inflight >= 2) continue;
    // One oldest stopped sandbox per pressured host per cycle. Skips pool
    // sandboxes (they're managed by the warm-pool maintenance loop).
    const victim = await db.execute(sql`
      UPDATE ${sandboxes}
         SET state = 'archiving'
       WHERE id = (
         SELECT id FROM ${sandboxes}
          WHERE host_id = ${h.id}
            AND deleted_at IS NULL
            AND state = 'stopped'
            AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
          ORDER BY stopped_at NULLS FIRST, created_at
          LIMIT 1
       )
       RETURNING id, host_id
    `);
    const victRow = (victim as any[])[0];
    if (victRow) {
      await enqueueHostCommand({
        hostId: victRow.host_id, sandboxId: victRow.id, op: 'sandbox.archive',
        payload: { sandboxId: victRow.id },
      });
      console.warn(`[reconciler] disk-pressure: archived ${victRow.id} on host ${h.id} (>=${pressureThreshold * 100}% full)`);
      const { recordHostEvent } = await import('./hostEvents');
      recordHostEvent({
        hostId: h.id,
        sandboxId: victRow.id,
        kind: 'disk_pressure_archive',
        severity: 'warn',
        message: `host fs ≥ ${pressureThreshold * 100}% full — force-archived oldest stopped sandbox`,
        context: { threshold: pressureThreshold },
      });
    }
  }

  // 3.7) host_events retention purge. Bounded — at 10k events/day × 7 days
  // we're talking ~70k rows / 14 MB max, but a long-running deploy with
  // chatty hosts could push higher. Keep the table from growing unbounded.
  const retentionDays = parseInt(process.env.PT_HOST_EVENTS_RETENTION_DAYS ?? '7');
  if (retentionDays > 0) {
    await db.execute(sql`
      DELETE FROM host_events WHERE ts < NOW() - (${retentionDays} || ' days')::interval
    `);
  }

  // 3.7b) host_cas_tier_hourly retention, at most hourly (the rows ARE
  // hourly). ~hosts × 720 rows at the 30-day default.
  if (Date.now() - lastCasTierPurgeAt > 3_600_000) {
    lastCasTierPurgeAt = Date.now();
    const casTierDays = parseInt(process.env.PT_CAS_TIER_STATS_RETENTION_DAYS ?? '30');
    if (casTierDays > 0) {
      await purgeCasTierStats(casTierDays)
        .catch((e: any) => console.warn(`[reconciler] cas tier stats purge err: ${e?.message ?? e}`));
    }
  }

  // 3.8) Health-based auto-drain. When a host has had more than
  // PT_HOST_HEALTH_AUTO_DRAIN_ERRORS error-severity events in the last
  // 5 min, flip it to 'draining' so the scheduler stops placing new work.
  // Sticky: requires operator un-drain (intentional — repeated errors mean
  // something needs investigation, not just "wait it out"). Default 10
  // errors / 5 min; disable by setting to 0.
  //
  // CRITICAL: only count HOST-HEALTH errors, never WORKLOAD failures. A bad
  // template, a broken warm-pool refill, or a failing image must NOT drain the
  // whole host for every tenant — that turns a pool/software bug into a
  // cluster-wide scheduling outage. This is a POSITIVE allow-list of genuine
  // host-health kinds, NOT a deny-list: a deny-list silently re-introduces the
  // outage every time a new per-sandbox error kind is added (ch_died and
  // invm_unreachable — both error-severity, both per-sandbox, neither deduped —
  // slipped past the old `NOT IN (failed_start, cmd_failed)` filter and could
  // drain a whole host when one bad image panicked ~10 guests). Per-sandbox
  // workload outcomes (failed_start, cmd_failed, ch_died, invm_unreachable,
  // warm_pool_fail, restore_*, vm_disk_*, volume_stranded, …) never count;
  // genuine host death still surfaces via heartbeat loss, self-test failures,
  // and the CP→host reachability gate, all of which ARE in the allow-list.
  const autoDrainThr = parseInt(process.env.PT_HOST_HEALTH_AUTO_DRAIN_ERRORS ?? '10');
  if (autoDrainThr > 0) {
    const drained = await db.execute(sql`
      WITH bad AS (
        SELECT host_id, count(*) AS n
          FROM host_events
         WHERE severity = 'error'
           -- HOST_HEALTH_KINDS, kept literal here because this is a drizzle
           -- template and pinned to the shared list by a test (hostHealthKinds.test.ts)
           AND kind IN ('self_test_fail', 'host_lost', 'proxy_unreachable')
           AND ts > NOW() - INTERVAL '5 minutes'
         GROUP BY host_id
        HAVING count(*) >= ${autoDrainThr}
      )
      UPDATE hosts h SET state = 'draining'
        FROM bad
       WHERE h.id = bad.host_id
         AND h.state = 'ready'
         AND ${regionScope(sql`h.region`)}
      RETURNING h.id, bad.n
    `);
    if ((drained as any[]).length) {
      const { recordHostEvent } = await import('./hostEvents');
      for (const r of (drained as any[])) {
        recordHostEvent({
          hostId: r.id,
          kind: 'host_lost',  // closest matching kind for "auto-drain due to errors"
          severity: 'error',
          message: `auto-drained: ${r.n} error events in last 5 min (threshold=${autoDrainThr})`,
          context: { autoDrain: true, errorCount: r.n, threshold: autoDrainThr },
        });
      }
    }
  }

  // 3.8b) BOOT-HEALTH auto-cordon (host-defect detector). The allow-list above
  // deliberately ignores failed_start because ONE bad image/template must not
  // cordon a whole host. But a HOST defect — a bad host kernel, a vsock/KVM
  // regression, dead virtiofsd — makes cold-boots fail across EVERY template.
  // The tell-apart signal is DIVERSITY: count failed_start events whose
  // context.templateId is DISTINCT. When cold-boots fail across
  // >= PT_HOST_BOOT_DRAIN_TEMPLATES (default 3) different templates in 10 min,
  // that's the host, not a workload — CORDON it (reversible metadata flag, NOT
  // state='draining', which cold-migrates over host→host SSH and wedges the host
  // forever when that SSH is broken) so the never-502 retry re-homes sessions
  // onto a healthy host while this one is excluded and self-heals.
  // This is exactly the node-2/6.8.0-134 kernel-drift class: 45 failed_start
  // across many kortix-default/ppwarm gens while node-1 was healthy.
  const bootDrainTpls = parseInt(process.env.PT_HOST_BOOT_DRAIN_TEMPLATES ?? '3');
  if (bootDrainTpls > 0) {
    // CORDON (reversible metadata flag), NOT state='draining'. Draining triggers
    // cold-migration (rsync-over-SSH host→host); when that SSH is broken it wedges
    // the host in 'draining' FOREVER (2026-07-22: a transient boot burst drained a
    // healthy .119 whose migration to .121 failed on publickey, so it could never
    // recover — fleet dropped to one host). Cordon only stops NEW placement and
    // self-heals via the uncordon step below once boots are healthy again — no
    // migration, no SSH, no wedge. Same containment as the disk/slow-boot cordon.
    const bootCordoned = await db.execute(sql`
      WITH bad AS (
        SELECT host_id,
               count(DISTINCT (context->>'templateId')) AS tpls,
               count(*) AS n
          FROM host_events
         WHERE kind = 'failed_start'
           AND severity = 'error'
           AND context->>'templateId' IS NOT NULL
           AND ts > NOW() - INTERVAL '10 minutes'
         GROUP BY host_id
        HAVING count(DISTINCT (context->>'templateId')) >= ${bootDrainTpls}
      )
      UPDATE hosts h
         SET metadata = COALESCE(h.metadata, '{}'::jsonb) || jsonb_build_object(
               'cordoned', 'true', 'cordonReason', 'boot_health', 'cordonedAt', now()::text)
        FROM bad
       WHERE h.id = bad.host_id
         AND h.state = 'ready'
         AND (h.metadata->>'cordoned') IS DISTINCT FROM 'true'
         AND ${regionScope(sql`h.region`)}
      RETURNING h.id, bad.tpls, bad.n
    `);
    if ((bootCordoned as any[]).length) {
      const { recordHostEvent } = await import('./hostEvents');
      const { captureException } = await import('./observability');
      for (const r of (bootCordoned as any[])) {
        const msg = `host cordoned: ${r.n} cold-boot failures across ${r.tpls} distinct templates in 10 min (host defect, not one bad image; threshold=${bootDrainTpls})`;
        console.warn(`[reconciler] BOOT-HEALTH cordon: host ${r.id} — ${msg} → excluded from new placement (self-heals)`);
        recordHostEvent({
          hostId: r.id,
          kind: 'boot_health_cordon',
          severity: 'error',
          message: msg,
          context: { autoCordon: true, distinctTemplates: Number(r.tpls), failedStarts: Number(r.n), threshold: bootDrainTpls },
        });
        captureException(new Error(msg), { hostId: r.id, kind: 'boot_health_cordon' } as any);
      }
    }
  }

  // 3.9) Host CORDON / UNCORDON. Exported and driven from here so the predicate
  // can be exercised against a real database rather than paraphrased.
  await cordonUnhealthyHosts();


    // 1.6b) HARDWARE-RESET CONTAINMENT — cordon, then self-offload.
    //
    // A host whose CPU is failing hard-resets, takes every running VM with it,
    // and comes BACK in ~3.5 min. That is shorter than the 5-min "mark lost"
    // threshold, so §1.5 never fires and the host keeps taking placements as if
    // nothing happened. prod node-2 did this SIX times between 2026-07-05 and
    // 08-02 (BERT: "event severity: fatal", "IA32/X64 processor error",
    // "Error Structure Type: cache error", Processor Context Corrupt) while
    // still receiving ~37% of creates.
    //
    // The reliable signature is not the heartbeat gap — it is the orphaned VMs.
    // A reset ALWAYS phantom-reaps every box that was running on it, in one
    // burst. Real bursts on prod were 13 and 10 in a single minute; the only
    // other phantom_reaped event in 7 days was an isolated 1. >=4 separates
    // them with a wide margin.
    //
    // Two stages, proportionate to the evidence:
    //   1 burst  -> CORDON. Stop sending new work. One reset could be a power
    //              blip, and a cordon costs nothing but placement on one host.
    //   2 bursts -> DRAIN. A pattern, not an accident. state='draining' hands
    //              the host to the drain loop below, which cold-migrates its
    //              stopped sandboxes (those with S3 snap refs) onto healthy
    //              hosts at a bounded rate. Running boxes are deliberately left
    //              alone: moving them is disruptive, and if the host does reset
    //              they are restored from backup by §1.52 anyway.
    //
    // The cordon is STICKY — excluded from the un-cordon sweep below, exactly
    // like cgroup_isolation. Disk and boot health say nothing about whether a
    // CPU is throwing uncorrected cache errors, and silicon does not heal. An
    // operator clears it (after an RMA), or the host stays out of rotation.
    //
    // Never drains the last host: requires a healthy, uncordoned, same-family
    // peer to move onto, or the box would be evacuated to nowhere.
    const resetHosts = await findHardResetHosts();
    for (const r of (resetHosts as any[])) {
      const resets = Number(r.resets);
      const peers = Number(r.healthy_peers);
      const { recordHostEvent } = await import('./hostEvents');
      const { captureException } = await import('./observability');
      if (r.cordon_reason !== 'host_reset') {
        const msg = `host cordoned: ${resets} hard-reset(s) in 30d (worst lost ${r.worst} running sandboxes in one minute) — `
          + `hardware fault suspected; excluded from new placement until an operator clears it`;
        await db.execute(sql`
          UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
            'cordoned', 'true', 'cordonReason', 'host_reset', 'cordonedAt', now()::text)
           WHERE id = ${r.id}`);
        console.warn(`[reconciler] CORDON host ${r.id} — ${msg}`);
        recordHostEvent({ hostId: r.id as string, kind: 'host_reset_cordon', severity: 'error', message: msg,
          context: { resets, worstBurst: Number(r.worst), lastReset: r.last_reset } });
        captureException(new Error(msg), { hostId: r.id, kind: 'host_reset_cordon' } as any);
      }
      // ONCE per hardware fault, not once per cycle. /internal/hosts/:id/state
      // is host-agent callable ("self-test -> ready"), so a host that keeps
      // resetting posts itself back to 'ready' and this rule would re-drain it
      // every ~10 s reconciler tick — observed on prod node-2: four
      // host_reset_drain events in 35 seconds, each one paging. The drain
      // itself was harmless (nothing left to evacuate); the alert storm was
      // not.
      //
      // autoDrainedAt is the latch. It is cleared by the same operator action
      // that clears the sticky host_reset cordon — i.e. after an RMA — so a
      // machine that is genuinely returned to service can be drained again if
      // it starts resetting anew.
      const alreadyAutoDrained = !!r.auto_drained_at;
      if (resets >= 2 && r.state === 'ready' && peers > 0 && !alreadyAutoDrained) {
        await db.execute(sql`
          UPDATE hosts
             SET state = 'draining',
                 metadata = COALESCE(metadata, '{}'::jsonb)
                          || jsonb_build_object('autoDrainedAt', now()::text)
           WHERE id = ${r.id} AND state = 'ready'`);
        const msg = `host draining automatically: ${resets} hard-resets in 30d with ${peers} healthy peer(s) — `
          + `evacuating stopped sandboxes to other machines (running boxes stay; §1.52 restores them from backup if it resets again)`;
        console.warn(`[reconciler] AUTO-DRAIN host ${r.id} — ${msg}`);
        recordHostEvent({ hostId: r.id as string, kind: 'host_reset_drain', severity: 'error', message: msg,
          context: { resets, healthyPeers: peers } });
        captureException(new Error(msg), { hostId: r.id, kind: 'host_reset_drain' } as any);
      } else if (resets >= 2 && r.state === 'ready' && peers === 0 && !alreadyAutoDrained) {
        console.warn(`[reconciler] host ${r.id} has ${resets} resets but NO healthy same-family peer — cordoned only, not drained (nowhere to evacuate to)`);
      }
    }

  // 3.6) Continuous backup of running sandboxes. See claimDueBackups().
  const backupRows = await claimDueBackups();
  for (const row of (backupRows as any[])) {
    // Per-row isolation, and it is the wedge fix that makes it necessary.
    // enqueueHostCommand THROWS on a sandbox whose host cannot carry its live
    // secrets (withEgressReplay). Under the old backup_state gate that throw
    // silenced itself — the row stayed 'pending' for ever and was never claimed
    // again, the very bug being fixed here paying for the missing catch. Now
    // that a claim without a command self-heals, the same throw would abort the
    // REST of cycle() (capacity reconciliation, drains, GC) every 30 s. Log and
    // keep going; the row is re-claimed next cycle, and if it never succeeds the
    // staleBackups alert says so within BACKUP_STALE_MIN (alert-cron.ts).
    //
    // Not transactional with the claim above, and it does not need to be: the
    // reconciler is a region-LEADER singleton whose cycle is awaited end to end,
    // so nothing else in this process can observe the gap, and a CP death inside
    // it now heals on the next cycle instead of wedging the row for ever. The
    // one concurrent claimer is POST /:id/backup, which does claim+enqueue in a
    // single transaction; a request landing inside these few milliseconds costs
    // at worst one duplicate backup command (the host serialises them on
    // archiveGate and both write the same S3 key), never a wedge.
    try {
      const queued = await db.transaction(async (tx) => {
        const lockedSandbox = await tx.execute(sql`
          SELECT id, host_id, state, deleted_at
            FROM ${sandboxes}
           WHERE id = ${row.id}
           FOR UPDATE
        `) as Array<{ id: string; host_id: string | null; state: string; deleted_at: Date | null }>;
        const locked = lockedSandbox[0];
        if (!locked || locked.deleted_at || locked.state !== 'running' || !locked.host_id) return null;
        const busy = await tx.execute(sql`
          SELECT 1
           WHERE EXISTS (
             SELECT 1 FROM ${volumeAttachments}
              WHERE sandbox_id = ${row.id} AND detached_at IS NULL AND state <> 'attached'
           ) OR EXISTS (
             SELECT 1 FROM ${volumes}
              WHERE attached_to = ${row.id} AND type = 'local' AND deleted_at IS NULL AND state <> 'attached'
           ) OR EXISTS (
             SELECT 1 FROM ${hostCommands}
              WHERE sandbox_id = ${row.id} AND finished_at IS NULL
                AND op IN ('volume.attach', 'volume.detach', 'volume.shared_attach', 'volume.shared_detach')
           )
        `) as Array<{ '?column?': number }>;
        if (busy.length) {
          // Defer rather than mark a backup failed. The next reconciler cycle
          // will reclaim it once the attachment transition reaches a terminal
          // state, preserving a point-in-time attachment manifest.
          await tx.update(sandboxes).set({ backupState: null }).where(eq(sandboxes.id, row.id));
          return null;
        }
        // Backups exclude volume bytes, but retain the exact attached metadata.
        const [attachmentManifest] = await tx.execute(sql`
          WITH attached AS (
            SELECT a.volume_id AS "volumeId", v.type,
                   COALESCE(v.driver, CASE WHEN v.type = 'local' THEN 'local' ELSE 'object_fuse' END) AS driver,
                   a.mount_path AS "mountPath", a.subpath, a.mode
              FROM ${volumeAttachments} a JOIN ${volumes} v ON v.id = a.volume_id
             WHERE a.sandbox_id = ${row.id} AND a.detached_at IS NULL AND a.state = 'attached' AND v.deleted_at IS NULL
            UNION ALL
            -- Legacy local volumes can still be represented only by attached_to.
            -- They have no attachment row from which to read a driver, but their
            -- type is constrained to local so the canonical discriminator is local.
            SELECT v.id, v.type, 'local' AS driver, COALESCE(v.mount_path, '/mnt/data'), '', 'rw'
              FROM ${volumes} v
             WHERE v.attached_to = ${row.id} AND v.type = 'local' AND v.state = 'attached' AND v.deleted_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM ${volumeAttachments} a WHERE a.volume_id=v.id AND a.sandbox_id=${row.id} AND a.detached_at IS NULL)
          )
          SELECT COALESCE(jsonb_agg(jsonb_build_object('volumeId', "volumeId", 'type', type, 'driver', driver, 'mountPath', "mountPath", 'subpath', subpath, 'mode', mode)), '[]'::jsonb) AS manifest
            FROM attached
        `) as Array<{ manifest: unknown }>;
        await enqueueHostCommand({
          hostId: locked.host_id, sandboxId: row.id, op: 'sandbox.backup',
          payload: { sandboxId: row.id, volumeAttachmentManifest: attachmentManifest?.manifest ?? [] },
        }, tx);
        return locked.host_id;
      });
      if (queued) {
        wakeHost(queued);
        console.log(`[reconciler] backup queued: ${row.id} on ${queued}`);
      }
    } catch (e: any) {
      console.warn(`[reconciler] backup enqueue failed for ${row.id} on ${row.host_id}: ${e?.message ?? e}`);
    }
  }

  // 4) Capacity reconciliation — recompute hosts.cpu_allocated/ram_allocated/disk_allocated
  // from the truth (sum of LIVE sandboxes whose CH process is consuming
  // host resources) every cycle. Any drift from leaked allocations gets
  // healed here, so a buggy code path can't poison the host's
  // free-capacity calculation for more than 30 s.
  //
  // Exclusion list mirrors hosts.ts:206-213 (where releaseCapacity fires):
  // any state we release capacity FOR on transition must NOT be summed
  // here, otherwise the reconciler undoes the release on its next tick
  // (verified bug: cap=21 → /stop releases → cap=17 → reconciler tick →
  // cap=21 again. Stopped sandboxes became permanent capacity ghosts.)
  await db.execute(sql`
    WITH live AS (
      SELECT host_id,
             COALESCE(SUM(cpu), 0)::int      AS cpu,
             COALESCE(SUM(ram_mb), 0)::int   AS ram_mb,
             COALESCE(SUM(disk_gb), 0)::int  AS disk_gb,
             COALESCE(SUM(gpus), 0)::int     AS gpus
        FROM ${sandboxes}
       WHERE deleted_at IS NULL
         AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
       GROUP BY host_id
    )
    UPDATE hosts h
       SET cpu_allocated      = COALESCE(l.cpu, 0),
           ram_allocated_mb   = COALESCE(l.ram_mb, 0),
           disk_allocated_gb  = COALESCE(l.disk_gb, 0),
           gpu_allocated      = COALESCE(l.gpus, 0)
      FROM live l
     WHERE h.id = l.host_id
       AND ${regionScope(sql`h.region`)}
  `);
  // Hosts with zero live sandboxes need to be zeroed too.
  await db.execute(sql`
    UPDATE hosts h
       SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0
     WHERE NOT EXISTS (
       SELECT 1 FROM ${sandboxes} s
        WHERE s.host_id = h.id
          AND s.deleted_at IS NULL
          AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
     )
       AND (h.cpu_allocated > 0 OR h.ram_allocated_mb > 0 OR h.disk_allocated_gb > 0 OR h.gpu_allocated > 0)
       AND ${regionScope(sql`h.region`)}
  `);
}

// How many stopped sandboxes to evacuate per draining host per cycle. Rate-
// limited so a drain doesn't stampede one target with concurrent cold migrations
// (each is an S3 CAS transfer). The host empties over a few cycles.
const DRAIN_MIGRATIONS_PER_CYCLE = 3;

// ── Fleet rebalance (cycle step 1.6c) ─────────────────────────────────────
//
// The control law — thresholds, hysteresis, source/target selection — lives in
// rebalance.ts as a pure function so it can be tested against explicit fleet
// shapes. This half is the IO: read the gradient, ask the planner, move.
//
// Safe by construction, reusing exactly the filter the drain pass already proved
// on prod: only STOPPED sandboxes that have BOTH S3 snapshot refs move. Such a
// sandbox has no connected user and no running VM, and its bytes travel via S3
// CAS, so the move is invisible — it resumes on the new host on next access,
// which is the cold start it would have had anyway. A RUNNING sandbox is never
// touched.

/**
 * One rebalance step: move a small number of stopped sandboxes from the fullest
 * host to the emptiest, when the gap is wide enough to be worth the transfer.
 *
 * Returns what it did, or WHY IT DECLINED — the admin panel calls this directly
 * for a manual "rebalance now", and an operator who pushes a button deserves to
 * be told why nothing happened rather than getting a silent no-op.
 */
// Leader-side backoff for the case where the fullest host's movable sandboxes
// are ALL guest-IP-blocked on every relief target (the shared-address-range
// residual: once the movable-with-a-free-target rows have drained, what remains
// collides everywhere). Without this, a moved==0 cycle writes no cooldown marker
// and the reconciler re-scans and re-logs the same blocked rows every ~15 s
// forever — measured 1,576 skip lines / 45 min on prod node-1 for zero moves.
// In-memory on purpose: a swap or leader change simply re-scans once and backs
// off again. Keyed by source host so a different host that needs relieving is
// never suppressed. `force` (the manual button) bypasses it.
let rebalanceAllBlocked: { hostId: string; until: number } | null = null;
export async function rebalanceFleet(opts: { force?: boolean } = {}): Promise<{
  moved: number; reason: string;
  source?: string; target?: string; spreadPct?: number | null;
}> {
  const { migrateSandbox } = await import('./migration');
  const { planRebalance, rebalanceBackoffDecision, REBALANCE_MIGRATIONS_PER_CYCLE, REBALANCE_GUEST_IP_OVERFETCH, REBALANCE_COOLDOWN_SEC, REBALANCE_EPISODE_SEC } = await import('./rebalance');
  const { hostsHoldingGuestIp, pickTargetAvoidingGuestIp } = await import('./guestIpPlacement');

  // A drain is a stronger and more urgent signal than a gradient, and it targets
  // the lowest-CPU host while this targets the emptiest-disk host. Running both
  // at once would have them compete for the same stopped sandboxes and could
  // move one ONTO a host that is being evacuated. Drain wins.
  //
  // But only while it still has work to do. A host stays state='draining' from
  // the moment it is condemned until an operator removes it — node-2 sat there
  // awaiting an RMA after its 5th unplanned reboot — and gating on the mere
  // EXISTENCE of a draining host would disable rebalancing for that entire
  // period, which is exactly when the surviving hosts are absorbing its load and
  // most need levelling. So the test is whether anything is still queued to
  // evacuate, using the same movability filter the drain pass itself applies.
  const draining = await db.execute(sql`
    SELECT 1 FROM hosts h
     WHERE h.state = 'draining' AND ${regionScope(sql`h.region`)}
       AND EXISTS (
         SELECT 1 FROM ${sandboxes} s
          WHERE s.host_id = h.id AND s.state = 'stopped' AND s.deleted_at IS NULL
            AND (s.metadata->>'pool') IS NULL AND s.org_id <> ${BUILDER_ORG_ID}
            AND s.snap_refs_rootfs_key IS NOT NULL AND s.snap_refs_mem_key IS NOT NULL)
     LIMIT 1`);
  if ((draining as any[]).length) {
    // Unless a host is cordoned for disk: it cannot receive, and it cannot wait
    // for the drain to finish — node-5 drained for hours on 2026-09-16 while
    // node-6 sat on the 90 % floor with the rebalancer standing down. Two moves
    // per cycle behind a 120 s cooldown do not compete with a drain in any way
    // that matters, and the drain ranks its targets by disk too (drainTargets.ts).
    const cordonedSource = await db.execute(sql`
      SELECT 1 FROM hosts h
       WHERE h.state = 'ready' AND (h.metadata->>'cordoned') = 'true'
         AND (h.metadata->>'cordonReason') = 'disk_pressure' AND ${regionScope(sql`h.region`)}
       LIMIT 1`);
    if (!(cordonedSource as any[]).length) return { moved: 0, reason: 'a host is still evacuating — drain takes priority' };
  }

  // One query answers both questions. Inside the cooldown we must not move at
  // all (disk metrics have not caught up); inside the wider episode window we
  // are mid-run, which lowers the threshold so the run finishes levelling the
  // fleet instead of stopping on the line it started at.
  let inEpisode = false;
  if (!opts.force) {
    const [last] = await db.execute(sql`
      SELECT extract(epoch FROM NOW() - ts) AS age_sec
        FROM host_events
       WHERE kind = 'rebalance_migrate'
         AND ts > NOW() - make_interval(secs => ${REBALANCE_EPISODE_SEC})
       ORDER BY ts DESC LIMIT 1`) as any[];
    const ageSec = last ? Number(last.age_sec) : null;
    if (ageSec !== null && ageSec < REBALANCE_COOLDOWN_SEC) {
      return { moved: 0, reason: 'cooling down — waiting for disk metrics to settle' };
    }
    inEpisode = ageSec !== null;
  }

  // Viable participants: healthy, heartbeating, in our region, and actually
  // reporting disk. A cordoned host is excluded from BOTH ends — it must not
  // receive load (that is what cordon means), and pulling from it is the
  // drain's job — with ONE exception: a host cordoned for disk_pressure is
  // exactly the host that needs relieving, and the disk cordon self-heals at
  // 82%, so it joins as a SOURCE ONLY (never a receiver). Without this the
  // fullest host fell out of the plan the moment it crossed 90% and only an
  // operator drain could move its stopped sandboxes (prod node-5, 2026-09-16).
  const rows = await db.execute(sql`
    SELECT h.id, h.public_ip, h.family, h.region,
           COALESCE((1 - (h.metadata->'diskUsage'->>'fsAvailBytes')::float
                        / NULLIF((h.metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) AS disk_pct,
           ((h.metadata->>'cordoned') = 'true' AND (h.metadata->>'cordonReason') = 'disk_pressure') AS disk_cordoned
      FROM hosts h
     WHERE h.state = 'ready'
       AND ((h.metadata->>'cordoned') IS DISTINCT FROM 'true' OR (h.metadata->>'cordonReason') = 'disk_pressure')
       AND h.last_heartbeat > NOW() - INTERVAL '30 seconds'
       AND (h.metadata->'diskUsage'->>'fsTotalBytes') IS NOT NULL
       AND ${regionScope(sql`h.region`)}`) as any[];

  const plan = planRebalance(
    rows.map((h) => ({ id: h.id as string, publicIp: h.public_ip, family: h.family, region: h.region, diskPct: Number(h.disk_pct), sourceOnly: !!h.disk_cordoned })),
    { force: opts.force, inEpisode },
  );
  if (!plan.move) return { moved: 0, reason: plan.reason, spreadPct: plan.spreadPct };

  // Backing off from a source whose movable rows were ALL guest-IP-blocked last
  // cycle — skip the expensive movable-fetch + per-candidate IP probes rather
  // than repeat a scan that can only skip again until a holder frees an address.
  if (!opts.force && rebalanceAllBlocked && rebalanceAllBlocked.hostId === plan.source.id
      && Date.now() < rebalanceAllBlocked.until) {
    return { moved: 0, spreadPct: plan.spreadPct, source: plan.source.id, target: plan.target.id,
      reason: `${plan.source.publicIp ?? plan.source.id}: every movable sandbox is guest-IP-blocked on all relief targets — backing off` };
  }

  // The same population the drain pass moves, for the same reason: a stopped
  // sandbox with both S3 refs can be reconstituted anywhere in the region. Pool
  // and builder VMs are excluded — fleet infrastructure, cheap to recreate in
  // place, not worth a transfer.
  //
  // COLDEST FIRST. `sandboxes` has no updated_at, and ordering matters twice
  // over: the least recently used sandbox is the one least likely to be resumed
  // mid-move (a resume during migration is the one user-visible risk here), and
  // it drains the stalest bytes off the full host first.
  // THE SELECTION MUST MATCH WHAT MIGRATION CAN ACTUALLY DO.
  //
  // This asked only for rootfs+mem keys. migrateSandbox's S3 fast path needs
  // hasCompleteImmutableResumeRefs() — generation, descriptor and sidecar too.
  // A row with rootfs+mem but no descriptor is a LEGACY publisher's; migration
  // recognises it, skips the wait, and falls through to the rsync fallback.
  //
  // On this fleet that fallback cannot work: host-agent runs as root and prod
  // hosts refuse root login, so every attempt dies with
  // "Permission denied (publickey)". The rebalancer catches, logs
  // "failed (will retry)", and picks the SAME rows next cycle — forever.
  //
  // PROD 2026-08-17: two descriptor-less sandboxes, 46 failed sandbox.transfer
  // commands in six minutes, ~14 s apart, paging failed_commands the whole time
  // (10 → 26 → 38 in five-minute windows). Nothing was at risk — both stopped,
  // both backed up — but the queue and the pager were being burned indefinitely
  // by an OPTIONAL optimisation. The same shape burned 684 transfers on
  // 2026-07-21.
  //
  // The class, again: a guard measuring something ADJACENT to what it protects.
  // Selecting on "has S3 keys" is not the same question as "can be moved", and
  // the two predicates drifted apart silently because a rebalance failure is
  // deliberately non-escalating.
  //
  // These are the cheap NECESSARY conditions for complete immutable refs — the
  // full check (generation-path consistency, /resume-v2.json suffix, bounded
  // sizes) stays in hasCompleteImmutableResumeRefs, which migration still
  // applies. Narrowing here can only skip rows that would have failed anyway;
  // it can never block a sandbox that was movable.
  // Over-fetch: a candidate whose guest IP the target already claims is
  // skipped this cycle (the target would refuse its resume) and the next
  // candidate takes its slot, so one colliding address cannot stall a batch.
  const movable = await db.execute(sql`
    SELECT id, internal_ip FROM ${sandboxes}
     WHERE host_id = ${plan.source.id} AND state = 'stopped' AND deleted_at IS NULL
       AND (metadata->>'pool') IS NULL AND org_id <> ${BUILDER_ORG_ID}
       AND snap_refs_rootfs_key IS NOT NULL AND snap_refs_mem_key IS NOT NULL
       AND snap_refs_descriptor_key IS NOT NULL AND snap_refs_sidecar_key IS NOT NULL
       AND snap_refs_bucket IS NOT NULL AND snap_refs_descriptor_etag IS NOT NULL
       AND COALESCE(snap_refs_generation, '') <> ''
     ORDER BY COALESCE(last_activity_at, stopped_at, created_at) ASC
     LIMIT ${REBALANCE_MIGRATIONS_PER_CYCLE * REBALANCE_GUEST_IP_OVERFETCH}`) as any[];

  if (!movable.length) {
    return { moved: 0, spreadPct: plan.spreadPct, source: plan.source.id, target: plan.target.id,
      reason: `nothing movable on ${plan.source.publicIp ?? plan.source.id} (no stopped sandboxes with S3 snapshots)` };
  }

  const { recordHostEvent } = await import('./hostEvents');
  let moved = 0;
  let attempted = 0;
  let blocked = 0;
  let failed = 0;
  for (const s of movable) {
    if (attempted >= REBALANCE_MIGRATIONS_PER_CYCLE) break;
    try {
      // Prefer the emptiest disk-relief target that does NOT already claim this
      // sandbox's guest IP, instead of only trying the single emptiest and
      // skipping on a collision — that left the rebalancer spinning on the same
      // stopped rows while the source kept filling (prod 2026-09-18: node-1 at
      // 67%, 1,608 skips of 8 rows in 45 min, all naming the one emptiest host,
      // moved=0). The drain pass already falls back this way (guestIpPlacement.ts).
      const holders = await hostsHoldingGuestIp(s.internal_ip as string | null, s.id as string);
      const pick = pickTargetAvoidingGuestIp(plan.receivers, holders);
      if (!pick || holders.includes(pick.target.id)) {
        // Every relief target claims the address. Moving a STOPPED sandbox onto
        // one would only relocate the resume bounce, so leave it for a cycle
        // where a holder has freed the IP rather than moving it somewhere it
        // cannot later resume.
        blocked++;
        console.log(`[reconciler] rebalance: ${s.id} skipped — guest IP ${s.internal_ip} is claimed on all ${plan.receivers.length} relief target(s)`);
        continue;
      }
      attempted++;
      await migrateSandbox(s.id as string, { targetHostId: pick.target.id, keepStopped: true });
      moved++;
      console.log(`[reconciler] rebalance: ${s.id} ${plan.source.publicIp ?? plan.source.id} → ${pick.target.publicIp ?? pick.target.id} (${plan.spreadPct.toFixed(0)}pp)`
        + (pick.avoided ? ` [avoided IP-holder ${plan.target.publicIp ?? plan.target.id}]` : ''));
    } catch (e: any) {
      // Non-fatal and non-escalating: the gradient is still there next cycle, so a
      // transient S3 hiccup simply retries. Logged at warn and NOT captured as an
      // exception — a failed optional optimisation must never page anyone.
      failed++;
      console.warn(`[reconciler] rebalance: ${s.id} failed (will retry): ${e.message}`);
    }
  }

  if (moved) {
    // One event per batch, which doubles as the cooldown marker read above.
    recordHostEvent({
      hostId: plan.source.id,
      kind: 'rebalance_migrate',
      severity: 'info',
      message: `rebalance: moved ${moved} stopped sandbox(es) ${plan.describe}`,
      context: { targetHostId: plan.target.id, moved, srcDiskPct: plan.source.diskPct, tgtDiskPct: plan.target.diskPct, spreadPct: plan.spreadPct },
    });
  }

  const decision = rebalanceBackoffDecision({ moved, blocked, failed });
  if (decision === 'backoff') {
    // Every movable row was guest-IP-blocked on all relief targets and nothing
    // merely failed transiently — re-running immediately would only repeat the
    // same scan. Back off for the cooldown window; when a holder frees an address
    // (an archive, a delete, a resume elsewhere) the next scan moves the row.
    rebalanceAllBlocked = { hostId: plan.source.id, until: Date.now() + REBALANCE_COOLDOWN_SEC * 1000 };
    console.log(`[reconciler] rebalance: all ${blocked} movable candidate(s) on ${plan.source.publicIp ?? plan.source.id} `
      + `are guest-IP-blocked on every relief target — backing off ${REBALANCE_COOLDOWN_SEC}s`);
  } else {
    // Progress, a transient failure to retry, or nothing blocked — never keep a
    // stale backoff that would suppress the next genuine cycle.
    rebalanceAllBlocked = null;
  }
  return {
    moved, source: plan.source.id, target: plan.target.id, spreadPct: plan.spreadPct,
    reason: moved ? `moved ${moved} ${plan.describe}`
      : decision === 'backoff' ? `all ${blocked} movable candidate(s) guest-IP-blocked on every relief target — backing off`
      : 'all migrations failed (will retry)',
  };
}

// ── Terminal metering close-out (cycle step 3.53) ─────────────────────────

// Per-cycle bound. Each row is its own transaction (claim + rows + debit), so an
// unbounded pass would be an unbounded charging run — exactly the kind of thing
// that must not be able to run away on a backlog or a bad deploy. The set drains
// over a few cycles; nothing is lost, because the watermark stays open until it
// is finalized.
const RESIDUAL_CLOSE_PER_CYCLE = 100;

// Residuals are billed only for sandboxes deleted inside this window. Anything
// older is stamped closed WITHOUT billing: a watermark still open days after the
// delete means its flush never ran at all, and quietly charging a customer today
// for an interval that ended last month — dated last month, against a balance
// they have since topped up — is worse than forfeiting it. Bounds the blast
// radius of this step to one day of deletes.
export const RESIDUAL_BILL_MAX_AGE_HOURS = 24;

/**
 * Finalize the metering watermark of every soft-deleted sandbox: bill the
 * residual interval, charge it, then stamp finalized_at — one transaction each.
 *
 * Cannot double-bill against the delete handler's own flush: both go through
 * finalizeInterval's compare-and-swap under a row lock, so the second one to
 * arrive sees finalized_at already set and writes nothing.
 *
 * `flags` is the same DI seam as reapNegativeBalances: tests drive enforcement
 * against real rows without touching the process-global config cache.
 */
export async function closeDeletedWatermarks(flags?: GateFlags): Promise<void> {
  try {
    const open = await db.execute(sql`
      SELECT s.id, s.org_id, s.created_by, s.cpu, s.ram_mb, s.disk_gb, s.state,
             s.stopped_at, s.deleted_at
        FROM sandbox_billing_watermark w
        JOIN ${sandboxes} s ON s.id = w.sandbox_id
       WHERE s.deleted_at IS NOT NULL
         AND s.deleted_at > now() - (${RESIDUAL_BILL_MAX_AGE_HOURS} || ' hours')::interval
         AND w.finalized_at IS NULL
         -- Pool VMs are platform inventory, not customer compute. The sampler
         -- excludes them by exactly this predicate; a close-out that billed them
         -- would charge the pool's org for a whole lifetime of un-sampled
         -- seconds. They are stamped closed below instead.
         AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'
       ORDER BY s.deleted_at DESC
       LIMIT ${RESIDUAL_CLOSE_PER_CYCLE}
    `) as any[];
    for (const r of open) {
      const deletedAt = new Date(r.deleted_at);
      const compute = isComputeState(r.state);
      // The interval ends when the sandbox died, NEVER at now(): the DELETE
      // handler leaves the row in 'stopping' (a compute state) with deleted_at
      // stamped, so billing to now() here would charge running rates for every
      // cycle the row sat around — the exact over-bill the fenced primitive was
      // written to kill. A box that was already stopped ends at its stopped_at.
      const endAt = compute ? deletedAt : (r.stopped_at ? new Date(r.stopped_at) : deletedAt);
      try {
        const res = await finalizeInterval({
          spec: {
            sandboxId: r.id, orgId: r.org_id, userId: r.created_by ?? null,
            cpu: r.cpu, ramMb: r.ram_mb, diskGb: r.disk_gb,
          },
          endAt,
          computeUntil: compute,
          terminal: true,
          flags,
        });
        // A deferral leaves the watermark OPEN, so this row comes back next
        // cycle — but only while its deleted_at is still inside the window
        // above, after which the stale sweep stamps it closed unbilled. Counted
        // and said out loud like every other call site.
        if (res.deferred) {
          noteDeferredSettlement(r.id, 'close-out');
        } else if (res.billed) {
          console.log(`[reconciler] close-out ${r.id}: compute=${res.computeSecs}s storage=${res.storageSecs}s ` +
                      `micros=${Math.round(res.micros)} debited=${res.debitedMicros}`);
        }
      } catch (e: any) {
        // Left OPEN deliberately: an un-finalized watermark is retried next
        // cycle, a wrongly-stamped one is money gone for good.
        console.warn(`[reconciler] close-out failed for ${r.id}: ${e?.message ?? e}`);
      }
    }
  } catch (e: any) { console.warn(`[reconciler] watermark close err: ${e.message}`); }

  // Everything the billing pass does not own — deleted longer ago than the
  // window, and pool VMs — is stamped closed so no later cycle can resurrect an
  // interval for a sandbox that is gone. Set-based and cheap: the WHERE only
  // matches rows that are deleted AND still open.
  try {
    // ONE snapshot for this whole stale close-out, not re-read per row: the
    // set-based UPDATE below and the segment close it drives must agree on
    // whether segments exist to close.
    const accWrite = billingSinks().accumulators;
    await db.transaction(async (tx) => {
      const closed = await tx.execute(sql`
        UPDATE sandbox_billing_watermark w
           SET finalized_at = now(), updated_at = now()
          FROM ${sandboxes} s
         WHERE s.id = w.sandbox_id
           AND s.deleted_at IS NOT NULL
           AND w.finalized_at IS NULL
           AND ((s.deleted_at <= now() - (${RESIDUAL_BILL_MAX_AGE_HOURS} || ' hours')::interval
                 -- NOT WHEN THE FENCE IS WHY IT NEVER SETTLED.
                 --
                 -- This arm stamps finalized_at with no settlement in between, on
                 -- the reasoning that a residual nobody could bill in 24 hours is
                 -- not going to be billed. That reasoning fails for exactly one
                 -- cause: the DATABASE refused the settlement. closeDeletedWatermarks
                 -- runs on the reconciler leader and the lease carries no version
                 -- predicate, so if the leader is a build with no segment writer
                 -- every retry is fenced -- and then this sweep closes the row and
                 -- the interval is forfeited for good. The fence is supposed to
                 -- RETAIN the money until a compatible writer arrives; a deadline
                 -- that expires it turns a refusal into a write-off.
                 --
                 -- So leave those rows open. They stay visible to the same
                 -- close-out, they keep paging through the fence-hit alert, and a
                 -- compatible leader settles them whenever it appears.
                 AND NOT EXISTS (
                   SELECT 1 FROM billing_writer_fence_hits f
                    WHERE f.sandbox_id = w.sandbox_id
                      AND f.terminal
                      AND f.refused_at >= s.deleted_at))
                -- Pool boxes are stamped closed deliberately and bill nothing, so
                -- no interval can be forfeited here.
                OR (s.metadata->>'pool')::text IS NOT DISTINCT FROM 'true')
         RETURNING w.sandbox_id
      `) as any as any[];
      // These sandboxes are stamped finalized with no settlement in between —
      // the fenced close-out this file runs on the fast path never ran for
      // them, so any segment still open would sit there forever, read by a
      // windowed usage query as still accruing right up to whenever that query
      // happens to run. Closing them here with the terminal reason is the only
      // thing that ever will.
      if (accWrite && closed.length > 0) {
        await closeOpenSegments(tx, 'delete', { sandboxIds: closed.map((row: any) => row.sandbox_id) });
      }
    });
  } catch (e: any) { console.warn(`[reconciler] stale watermark close err: ${e.message}`); }

  await closeOrphanWatermarks();
}

/**
 * Stamp closed every watermark whose SANDBOX ROW IS GONE.
 *
 * The sweep above only ever sees rows it can join to `sandboxes`, so it cannot
 * reach these: sandbox_billing_watermark has no foreign key (usage must outlive
 * its sandbox — see the table comment in db/schema.ts), and both hard-delete
 * paths, purgeSoftDeletedSandboxes at 30 days and the failed-start TTL purge,
 * delete the sandbox and leave the watermark behind, open forever. A live
 * database had four of them.
 *
 * An open orphan watermark is a standing claim on money: anything holding a
 * stale id can hand it to finalizeInterval, which reads its anchors from this
 * table alone. That flush now refuses (it checks the sandbox row inside the
 * settlement transaction), and this closes the row out so nothing has to.
 *
 * STAMPED, NEVER DELETED. finalized_at is precisely "no further interval is ever
 * billed for this sandbox" in this schema; the row itself carries the lifetime
 * usage totals and the org/user attribution that the sandbox row no longer can,
 * and deleting a financial record to tidy up a claim is not a trade this codebase
 * makes anywhere else.
 *
 * Bounded per cycle exactly like the billing pass above — a sweep over a table
 * with no join is the one that can run away on a backlog — and nothing is lost
 * by the bound: an orphan that misses this cycle is still an orphan on the next.
 *
 * `only` scopes the sweep to specific ids. Test seam, the same one the flags DI
 * gives the passes above: this is otherwise fleet-wide, and a suite that ran it
 * unscoped against a shared dev database would stamp rows it does not own.
 */
export async function closeOrphanWatermarks(only?: readonly string[]): Promise<number> {
  if (only && only.length === 0) return 0;
  // Inlined, VALIDATED ids — drizzle binds a JS array as one text parameter,
  // which Postgres rejects as a malformed array literal. Same lit() the segment
  // writer and the cutover use.
  const scope = only ? sql` AND w.sandbox_id IN (${sql.raw(only.map(lit).join(','))})` : sql``;
  try {
    // ONE snapshot for the whole sweep, like the stale close above: the UPDATE
    // and the segment close it drives must agree on whether segments exist.
    const accWrite = billingSinks().accumulators;
    return await db.transaction(async (tx) => {
      const closed = await tx.execute(sql`
        UPDATE sandbox_billing_watermark
           SET finalized_at = now(), updated_at = now()
         WHERE sandbox_id IN (
                 SELECT w.sandbox_id
                   FROM sandbox_billing_watermark w
                  WHERE w.finalized_at IS NULL
                    -- Genuinely absent, not soft-deleted: a tombstoned sandbox
                    -- still owes its residual and belongs to the billing pass
                    -- above, which would never get to bill it if this closed it
                    -- first.
                    AND NOT EXISTS (SELECT 1 FROM ${sandboxes} s WHERE s.id = w.sandbox_id)${scope}
                  ORDER BY w.updated_at
                  LIMIT ${RESIDUAL_CLOSE_PER_CYCLE})
        RETURNING sandbox_id
      `) as any as any[];
      // Same reason as the stale close: no settlement ever closed these, so an
      // open segment would be read as still accruing right up to whenever a
      // windowed usage query happens to run. No open_ver bump (which the stale
      // close also omits): the fence exists to make an IN-FLIGHT settlement lose
      // its claim, and for a sandbox whose row is gone there can be none — the
      // sampler's candidate query joins `sandboxes`, and the flush now refuses.
      if (accWrite && closed.length > 0) {
        await closeOpenSegments(tx, 'delete', { sandboxIds: closed.map((row: any) => row.sandbox_id) });
      }
      if (closed.length > 0) {
        console.warn(`[reconciler] closed ${closed.length} ORPHAN watermark(s) whose sandbox row is gone — `
          + 'they were still claimable and a flush handed one of these ids would have debited a ghost');
      }
      return closed.length;
    });
  } catch (e: any) {
    console.warn(`[reconciler] orphan watermark close err: ${e.message}`);
    return 0;
  }
}

// Orphan pending-volume sweep — see the call site in cycle() step 3.3. A POST
// /v1/volumes that crashed mid-create (CP killed, network drop) leaves a row
// in state='pending' with no path forward. The HTTP handler's defensive
// HARD-DELETE catches the common cases; this is the safety net for the rest,
// and the 5 min grace gives in-flight creates plenty of room (timeout is 30s).
//
// Scoped to the driver this sweep actually owns. A Local volume is the only
// one whose pending row has no other owner: an object-FUSE create lands
// `available`, and a JuiceFS create writes its pending row together with a
// durable operation row that references it ON DELETE RESTRICT. A JuiceFS
// create whose host is slow therefore made this multi-row statement abort with
// FK 23503 once the row aged past the grace, and because the statement was
// inline and unguarded that abort threw out of cycle() and skipped every
// JuiceFS reconcile, replay and dispatch pass below it — including the ones
// that would have resolved the stuck row. Split out with its own try/catch so
// no future constraint can cost the rest of the cycle for the same reason.
export async function sweepOrphanPendingVolumes(): Promise<number> {
  try {
    const orphanVols = await db.execute(sql`
      DELETE FROM ${volumes}
       WHERE state = 'pending'
         AND driver = 'local'
         AND created_at < NOW() - INTERVAL '5 minutes'
       RETURNING id
    `) as Array<{ id: string }>;
    if (orphanVols.length) {
      console.log(`[reconciler] swept ${orphanVols.length} orphan pending volumes`);
    }
    return orphanVols.length;
  } catch (e: any) {
    console.warn(`[reconciler] orphan pending volume sweep err: ${e.message}`);
    return 0;
  }
}

// Negative-balance reaper — see the call site in cycle() step 3.52. Split out
// so a throw here can't skip the rest of the cycle (callers still get the
// try/catch around cycle(), but this also keeps the SQL testable).
// Flags are DI-able for tests (same seam as billingGate). enfSince anchors the
// grace clock — see below.
export type ReapFlags = { enforced: boolean; allowlist: string[] | null; graceMin: number; enfSince?: Date };
function liveReapFlags(): ReapFlags {
  const allow = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
  return {
    enforced: cfgBool(K.BILLING_ENFORCED),
    allowlist: Array.isArray(allow) ? allow : null,
    graceMin: Math.max(0, cfgNumber(K.NEGATIVE_GRACE_MINUTES)),
  };
}

export async function reapNegativeBalances(flags: ReapFlags = liveReapFlags()): Promise<void> {
  if (!flags.enforced) return;
  const graceMin = flags.graceMin;
  // Allowlist entries are org ids from admin config — sanitize to the id
  // charset before building the array literal (a malformed entry must degrade
  // to "matches nothing", never to SQL the whole reaper chokes on every 10s).
  const allow = (flags.allowlist ?? []).filter((x) => typeof x === 'string' && /^[A-Za-z0-9_-]+$/.test(x));
  const scoped = (flags.allowlist ?? []).length > 0;

  // Grace anchor: negative_since alone is NOT enough. The stamp survives
  // enforcement being off (flag off / org out of scope → no debits, balance
  // frozen negative, clock retained), so on re-entry into scope a weeks-old
  // stamp would collapse the grace to zero and mass-stop within one 10s cycle.
  // Anchor on GREATEST(negative_since, <last scope change>): app_config rows
  // for the flag + allowlist carry updated_at, so any scope transition restarts
  // the grace window for already-negative orgs. Conservative (a scope edit
  // gives every negative org a fresh grace) and cheap (one indexed read).
  let enfSince = flags.enfSince;
  if (!enfSince) {
    const [cfgTs] = await db.execute(sql`
      SELECT COALESCE(MAX(updated_at), 'epoch'::timestamptz) AS ts
        FROM app_config
       WHERE key IN (${K.BILLING_ENFORCED}, ${K.ENFORCE_ORG_ALLOWLIST})
    `) as any[];
    enfSince = cfgTs?.ts ?? new Date(0);
  }
  // Bind as ISO text — a raw Date through db.execute's param path throws
  // ERR_INVALID_ARG_TYPE in the driver's prepared-statement encoder.
  const enfSinceIso = (enfSince instanceof Date ? enfSince : new Date(enfSince as any)).toISOString();

  // One statement: find running boxes of enforced orgs negative past grace,
  // atomically claim them → 'stopping' (same claim the /stop route uses, so a
  // concurrent user /stop or auto-stop loses cleanly), then enqueue the stop.
  // ANY() takes an explicit text[] literal — binding a bare JS array throws
  // with this driver (same idiom as hosts.ts / scheduler.ts).
  const stopEligible = sql`
         state = 'running'
       AND deleted_at IS NULL
       AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
       AND org_id <> ${BUILDER_ORG_ID}
       AND org_id IN (
         SELECT ca.org_id
           FROM credit_accounts ca
           JOIN bauth_organization o ON o.id = ca.org_id
          WHERE ca.balance_micros < 0
            AND ca.negative_since IS NOT NULL
            AND GREATEST(ca.negative_since, ${enfSinceIso}::timestamptz) < NOW() - (${graceMin} || ' minutes')::INTERVAL
            AND COALESCE(o.metadata->>'internal', '') <> 'true'
            ${scoped ? sql`AND ca.org_id = ANY(${'{' + allow.join(',') + '}'}::text[])` : sql``}
       )
  `;
  const rows = await db.execute(sql`
    SELECT id, host_id, org_id FROM ${sandboxes} WHERE ${stopEligible}
  `);
  for (const row of (rows as any[])) {
    try {
      if (row.host_id) {
        const commandId = await claimAndEnqueueSandboxStop(db, {
          sandboxId: row.id, hostId: row.host_id, extraWhere: stopEligible,
        });
        if (!commandId) continue;
      }
    } catch (e: any) {
      console.warn(`[reconciler] credits-exhausted stop enqueue failed for ${row.id}: ${e.message}`);
    }
    console.log(`[reconciler] credits-exhausted stop: ${row.id} org=${row.org_id}`);
    // Fire-and-forget audit — the org's trail should show WHY the box stopped.
    void auditRaw({
      orgId: row.org_id, action: 'billing.credits_exhausted_stop',
      resourceType: 'sandbox', resourceId: row.id,
      actorType: 'system', status: 'ok',
      metadata: { grace_minutes: graceMin },
    });
  }
}

// Suspension cleanup reaper — see the call site in cycle() step 3.52a. Deliberately
// a near-twin of reapNegativeBalances above: same claim-then-enqueue shape, same
// exemptions, same per-row isolation. The differences are the selection predicate
// and, more importantly, what it does NOT do — it never archives and never
// deletes, so lifting the suspension and starting the box gives the tenant back
// exactly what they had.
//
// Only orgs with a non-NULL cleanup_grace_hours are touched. NULL (the default)
// means "freeze new spend but leave what's running alone", which is the right
// default for a reversible action: a suspension applied by mistake should cost
// the tenant nothing but time.
//
// The grace clock runs from suspended_at, which the suspend upsert deliberately
// does NOT bump on conflict — otherwise an operator editing the reason would
// silently hand the org a fresh grace window every time.
export async function reapSuspendedOrgs(): Promise<void> {
  const stopEligible = sql`
         state = 'running'
       AND deleted_at IS NULL
       AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
       AND org_id <> ${BUILDER_ORG_ID}
       AND org_id IN (
         SELECT s.org_id
           FROM org_suspensions s
          WHERE s.cleanup_grace_hours IS NOT NULL
            AND s.expires_at > now()
            AND s.suspended_at < NOW() - (s.cleanup_grace_hours || ' hours')::INTERVAL
       )
  `;
  const rows = await db.execute(sql`
    SELECT id, host_id, org_id FROM ${sandboxes} WHERE ${stopEligible}
  `);
  for (const row of (rows as any[])) {
    try {
      if (row.host_id) {
        const commandId = await claimAndEnqueueSandboxStop(db, {
          sandboxId: row.id, hostId: row.host_id, extraWhere: stopEligible,
        });
        if (!commandId) continue;
      }
    } catch (e: any) {
      console.warn(`[reconciler] suspension-cleanup stop enqueue failed for ${row.id}: ${e.message}`);
    }
    console.log(`[reconciler] suspension-cleanup stop: ${row.id} org=${row.org_id}`);
    void auditRaw({
      orgId: row.org_id, action: 'org.suspension_cleanup_stop',
      resourceType: 'sandbox', resourceId: row.id,
      actorType: 'system', status: 'ok',
    });
  }
}

// Region scope for a sweep that filters on SANDBOXES.region, fail-open on a row
// that has none.
//
// sandboxes.region is denormalized from the chosen host at PLACEMENT time. Two
// production paths never go through placement: POST /:id/clone and POST
// /:id/fork insert their child row directly onto the parent's host, and neither
// writes a region. Those rows carry region NULL for their whole life.
//
// `NULL = ANY(ARRAY['eu-west',...])` is NULL, not false, so a bare
// regionScope() silently drops every cloned/forked sandbox from the auto-stop
// sweep. PT_REGION is set in both prod and dev, so this filter is live, not
// dormant.
//
// Treating an unregioned row as OURS is the same fail-open casGC's
// liveManifestKeys() already applies (it spells out `region IS NULL OR region =
// ''`, and cites a real prod row with region ''). The asymmetry is what decides
// it: over-inclusion means two CPs might both claim one unregioned box, and the
// claim is a single `UPDATE ... WHERE state = 'running'` so the loser gets zero
// rows and the stop is enqueued on the box's own host either way. Under-
// inclusion means the sweep never runs at all.
const sandboxRegionScope = () =>
  sql`(region IS NULL OR region = '' OR ${regionScope(sql`region`)})`;

// Auto-stop. Extracted from cycle() so the exact idle-clock predicates are
// directly fence-testable — this is where a subtle started_at /
// last_activity_at interaction (see below) let idle boxes run for weeks.
export async function enforceIdleStop(): Promise<void> {
  // ── Auto-stop: running, no user activity for auto_stop_minutes → stop. ──
  //
  // Idle clock, TWO independent conditions (BOTH must hold):
  //
  //   1. GENUINELY IDLE: GREATEST(last_activity_at, created_at) is older than
  //      the window. This is *user* idleness only — deliberately NOT started_at.
  //      Putting started_at inside the GREATEST (the old code did) was the
  //      run-forever BUG: started_at is bumped on EVERY transition to 'running',
  //      including a NON-user resume — an auto-resume-on-preview probe, a live-
  //      migration, a CP-restart re-start. A box idle for days that got migrated
  //      or probed had its started_at reset to ~now, GREATEST then picked
  //      started_at, and the box looked "active" → auto-stop never fired even
  //      with auto_stop_minutes set. Prod proof: sbx_01KXH8R0 ran for days at
  //      auto_stop=60 with last_activity_at 93h ago while started_at was 1h ago
  //      (a migration bumped it). So started_at is dropped from the idle measure.
  //
  //   2. PAST THE FRESH-RESUME GRACE: started_at is ALSO older than one window.
  //      This is the death-on-resume protection that condition (1) used to
  //      (wrongly) fold into GREATEST: a box a user just started after it was
  //      stopped for days has a stale last_activity_at, so condition (1) is true
  //      the instant it reaches 'running' — without a grace it would re-stop
  //      immediately (~10s death-on-resume). The grace gives every fresh start a
  //      full auto_stop_minutes window to pick up traffic (which bumps
  //      last_activity_at) first. Crucially it is BOUNDED by started_at, so a
  //      repeatedly-resumed-but-idle box stops one window after its LAST resume
  //      instead of running forever. COALESCE(started_at, created_at) covers
  //      legacy rows that never recorded a started_at.
  const stopEligible = sql`
         state = 'running'
       AND deleted_at IS NULL
       AND auto_stop_minutes > 0
       AND GREATEST(last_activity_at, created_at) < NOW() - (auto_stop_minutes || ' minutes')::INTERVAL
       AND COALESCE(started_at, created_at) < NOW() - (auto_stop_minutes || ' minutes')::INTERVAL
       AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
       AND ${sandboxRegionScope()}
  `;
  const stopRows = await db.execute(sql`
    SELECT id, host_id FROM ${sandboxes} WHERE ${stopEligible}
  `);
  for (const row of (stopRows as any[])) {
    if (!row.host_id) continue;
    const commandId = await claimAndEnqueueSandboxStop(db, {
      sandboxId: row.id, hostId: row.host_id, extraWhere: stopEligible,
    });
    if (!commandId) continue;
    console.log(`[reconciler] auto-stop: ${row.id}`);
  }
}

// Seamless host drain — the whole "update/reboot a host with no user-visible
// downtime" mechanism. A STOPPED sandbox has NO connected user, so cold-
// migrating it off a draining host is invisible: its bytes move via S3 CAS and
// it auto-resumes on the new host the next time it's accessed (the same cold
// start users already experience for an ephemeral sandbox). Sandboxes auto-stop
// on inactivity, so a draining host empties NATURALLY — this pass just shuttles
// each stopped sandbox off as it appears. RUNNING sandboxes are deliberately
// left untouched (live-migrating them WOULD be user-visible); they drain when
// they next idle/auto-stop. Operator flow: flip a host to 'draining' (admin
// panel) → it empties as work cycles → reboot/update when empty. No live
// migration, no shared storage — reuses cold-migrate + auto-stop + auto-resume.
/**
 * Two live sandboxes on ONE host must never hold the same guest IP.
 *
 * WHY THIS CAN HAPPEN AT ALL
 * The host-agent's IP allocator keeps `usedIPs` in memory (network.go). On
 * restart it is rebuilt only from VMs whose entry can be reconstructed from
 * disk + ch-remote (trackVM); anything it cannot rebuild leaves that slot
 * looking free, and the next allocIP() hands the address to a second live VM.
 * Every host-agent restart — a deploy, a roll, a crash — is therefore a chance
 * to mint a duplicate. Observed on prod 2026-08-04 after a host roll: two Kortix
 * sandboxes on node-4 both holding 10.42.1.2, and BOTH had dead web traffic.
 *
 * WHY THE SYMPTOM IS SO MISLEADING
 * DNS still resolves, because that is a short UDP exchange with the gateway.
 * TCP does not survive the ARP fight, so HTTPS hangs and the agent inside looks
 * like it is thinking. Nothing is marked failed, no command errors, the sandbox
 * is 'running', and health is green — it presents as a slow or hung session.
 *
 * WHAT THIS DOES
 * Detects the collision from the database (host_id, internal_ip) and reports it
 * loudly, which is the part that was missing: the condition was invisible.
 * Healing is left to an operator by default because both victims are live
 * customer VMs and picking one to stop is a judgement call — but the event names
 * the exact sandboxes, so the fix is one /stop away.
 */
async function reconcileDuplicateGuestIps(): Promise<void> {
  const dupes = await db.execute(sql`
    SELECT s.host_id, h.public_ip, s.internal_ip,
           count(*)::int AS n,
           array_agg(s.id ORDER BY s.created_at) AS ids
      FROM ${sandboxes} s
      JOIN hosts h ON h.id = s.host_id
     WHERE s.deleted_at IS NULL
       AND s.state IN ('running', 'starting')
       AND s.internal_ip IS NOT NULL
       AND ${regionScope(sql`h.region`)}
     GROUP BY s.host_id, h.public_ip, s.internal_ip
    HAVING count(*) > 1`) as any[];

  if (!dupes.length) return;
  const { recordHostEvent } = await import('./hostEvents');

  for (const d of dupes) {
    const ids: string[] = (d.ids ?? []) as string[];
    // HEAL IT rather than page a human to do it.
    //
    // The first version only reported, reasoning that both victims are live
    // customer VMs so choosing one to stop is a judgement call. That was wrong
    // in practice: BOTH victims already have dead TCP, so leaving it alone
    // preserves nothing — it keeps two sandboxes broken and re-pages every cycle
    // until somebody reads the message and runs the stop by hand. An alert whose
    // only remedy is a manual step the reader must translate is noise, and noise
    // is what makes a real page get ignored.
    //
    // Stop the NEWEST: it is the one that took an address already in use, it has
    // the least state to lose, and stopping it restores the survivor's network
    // immediately (measured on prod: http=000 -> http=200 within seconds). It
    // keeps its disk and gets a fresh IP on next start — the same cold resume
    // users already get from auto-stop.
    const newest = ids[ids.length - 1];
    let healed = false;
    if (newest) {
      try {
        // Claim it the way /stop does, so a racing user action or a second
        // reconcile cycle is a no-op instead of a double stop.
        const commandId = await claimAndEnqueueSandboxStop(db, {
          sandboxId: newest,
          hostId: d.host_id as string,
          fromStates: ['running', 'starting'],
        });
        if (commandId) {
          healed = true;
        }
      } catch (e: any) {
        console.warn(`[reconciler] duplicate-ip heal failed for ${newest}: ${e.message}`);
      }
    }

    const msg = healed
      ? `duplicate guest IP ${d.internal_ip} on ${d.public_ip}: ${d.n} live sandboxes ` +
        `(${ids.join(', ')}) — STOPPED the newest (${newest}) to free the address. The ` +
        `survivor's network recovers immediately; the stopped one keeps its disk and gets ` +
        `a fresh IP on next start.`
      : `duplicate guest IP ${d.internal_ip} on ${d.public_ip}: ${d.n} live sandboxes ` +
        `(${ids.join(', ')}). Could NOT stop ${newest} automatically — stop it by hand to ` +
        `free the address.`;
    console.warn(`[reconciler] ${msg}`);
    recordHostEvent({
      hostId: d.host_id as string,
      kind: 'duplicate_guest_ip',
      // A healed collision is INFO: the system fixed itself and nobody needs to
      // wake up. Only a heal that FAILED is an error, because only then does it
      // need a person.
      severity: healed ? 'info' : 'error',
      message: msg,
      context: { internalIp: d.internal_ip, sandboxIds: ids, count: d.n, healed, stopped: healed ? newest : null },
      dedupeWithinMinutes: 60,
    });
    if (!healed) {
      const { captureException } = await import('./observability');
      captureException(new Error(msg), { hostId: d.host_id, internalIp: d.internal_ip, sandboxIds: ids } as any);
    }
  }
}

// Exported so the target-selection rules (cordon, region, snapshot-compat) can be
// driven against a real fleet fixture rather than reasoned about; cycle() is the
// only production caller.
export async function reconcileDrainingHosts(): Promise<void> {
  const draining = await db.execute(sql`SELECT id FROM hosts WHERE state = 'draining' AND ${regionScope(sql`region`)}`);
  if (!(draining as any[]).length) return;
  const { migrateSandbox, migrationCompatReason } = await import('./migration');
  const { hostsHoldingGuestIp, pickTargetAvoidingGuestIp } = await import('./guestIpPlacement');
  const { archiveSlots, openArchiveCommands, DRAIN_ARCHIVE_INFLIGHT_MAX } = await import('./drainArchiveBackpressure');
  const { rankDrainTargets } = await import('./drainTargets');
  const { recordHostEvent } = await import('./hostEvents');
  const allHosts = await db.select().from(hosts);
  const cpu = (h: any) => Number((h.metadata as any)?.cpu_used_pct ?? 0);
  // Region scope on the target set too: a cold-migrate ships an S3 CAS snapshot
  // that lives in the source region's bucket — a cross-region target could never
  // fetch it. Single-region CP (dcs=null) keeps every ready host as a candidate.
  const dcs = myDatacenters();
  const ready = allHosts
    .filter((h) => h.state === 'ready' && Date.now() - new Date(h.lastHeartbeat as any).getTime() < 30_000)
    .filter((h) => !dcs || (h.region != null && dcs.includes(h.region)))
    // A cordon means "this host must receive no new work", and an evacuation is
    // new work. The reversible metadata.cordoned flag is what the disk-pressure,
    // slow-boot, boot-health, probation and cgroup-isolation steps all raise, and
    // what an operator raises by hand before touching a box — so a cordoned host
    // is precisely the one this pass must not push a sandbox onto. rebalanceFleet
    // and the /cluster fleet view already exclude it at both ends; the drain path
    // did not, and the ORDER below made that maximally wrong: a cordoned host is
    // given no work, so it drains to the LOWEST cpu_used_pct in the fleet and
    // sorts FIRST — the drain would have preferred it over every healthy host.
    .filter((h) => String((h.metadata as any)?.cordoned ?? '') !== 'true')
    ;
  // Disk before CPU: a disk-pressure drain moves stopped sandboxes, and the
  // least-busy host was the one filling fastest (drainTargets.ts).
  const readyRanked = rankDrainTargets(ready);
  const nowSec = Math.floor(Date.now() / 1000);
  for (const dh of (draining as any[])) {
    const src = allHosts.find((h) => h.id === dh.id);
    if (!src) continue;
    // Gate the WHOLE host on having a compatible target FIRST (FMEA G7b): with
    // no place to evacuate to, we must NOT force-stop anything — that would
    // disrupt without evacuating. A drain with no target just waits.
    const targets = readyRanked.filter((h) => migrationCompatReason(src, h) === null);
    if (!targets.length) continue;

    // Deadline enforcement: a scheduled (postpone-with-notice) drain stamped
    // running sandboxes with metadata.maintenance.restartAfter. Once that's
    // passed, the user was warned — force-stop them so they evacuate (→ stopped
    // → cold-migrated below). Excludes pool/builder VMs. The restartAfter regex
    // guard (FMEA G7a) prevents one malformed maintenance row's ::bigint cast
    // from throwing the WHOLE reconcile cycle.
    const due = await db.execute(sql`
      SELECT id FROM ${sandboxes}
       WHERE host_id = ${dh.id} AND state = 'running' AND deleted_at IS NULL
         AND (metadata->>'pool') IS NULL AND org_id <> ${BUILDER_ORG_ID}
         AND metadata#>>'{maintenance,restartAfter}' ~ '^[0-9]+$'
         AND (metadata#>>'{maintenance,restartAfter}')::bigint <= ${nowSec}
       LIMIT ${DRAIN_MIGRATIONS_PER_CYCLE}
    `);
    for (const s of (due as any[])) {
      try {
        const commandId = await claimAndEnqueueSandboxStop(db, {
          sandboxId: s.id as string,
          hostId: dh.id,
          extraWhere: sql`${sandboxes.hostId} = ${dh.id}
            AND ${sandboxes.metadata}#>>'{maintenance,restartAfter}' ~ '^[0-9]+$'
            AND (${sandboxes.metadata}#>>'{maintenance,restartAfter}')::bigint <= ${nowSec}`,
        });
        if (!commandId) continue;
        console.log(`[reconciler] drain ${dh.id}: maintenance deadline reached for ${s.id} — stopping to evacuate`);
      } catch (e: any) {
        console.warn(`[reconciler] drain ${dh.id}: ${s.id} deadline-stop failed: ${e.message}`);
      }
    }

    // A sandbox that CANNOT migrate must still be able to leave a dying host.
    //
    // Warm-fork / disk-only VMs keep only a rootfs: their stop-snap holds a
    // 181-byte stop-meta.json and nothing else, and snap/ is symlinks into the
    // shared stateful template they were CoW-forked from. With no memory image
    // there is nothing for fetch_snap to restore, and the rsync fallback needs
    // host→host ssh, which this fleet forbids. So they were SKIPPED — left to
    // "ride out a reboot on local disk" (FMEA G7c).
    //
    // That reasoning holds for a reboot and fails for a death. node-2 was
    // condemned on 2026-08-04 after its 5th unplanned reboot since Jul 22, and
    // a skipped sandbox sat on it for 10 days with its ONLY copy on that disk.
    // I archived it by hand; nothing in the system would have.
    //
    // Archive is the evacuation path for this class, and it is the same
    // primitive the auto-archive sweep already runs thousands of times: the
    // rootfs goes to S3 and the sandbox starts on ANY host afterwards. Doing it
    // here just stops the box waiting out its retention window (up to
    // auto_archive_days, default 7) while sitting on hardware we have condemned.
    // Back-pressure (drainArchiveBackpressure.ts): claim only what the host's
    // open archive queue has room for, so a slow archiver does not pile up
    // rows in 'archiving' that answer the tenant's /start with 409.
    const openArchives = await openArchiveCommands(dh.id);
    const archiveClaims = archiveSlots(openArchives, DRAIN_MIGRATIONS_PER_CYCLE);
    if (archiveClaims === 0) {
      console.log(`[reconciler] drain ${dh.id}: ${openArchives} archive(s) still open on the host (max ${DRAIN_ARCHIVE_INFLIGHT_MAX}) — not claiming more this cycle`);
    }
    const unmovable = await db.execute(sql`
      SELECT id FROM ${sandboxes}
       WHERE host_id = ${dh.id} AND state = 'stopped' AND deleted_at IS NULL
         AND (metadata->>'pool') IS NULL AND org_id <> ${BUILDER_ORG_ID}
         AND (snap_refs_rootfs_key IS NULL OR snap_refs_mem_key IS NULL)
         AND archive_s3_key IS NULL
       LIMIT ${archiveClaims}
    `);
    for (const s of (unmovable as any[])) {
      try {
        // Claim it the same way POST /:id/archive does, so the two paths cannot
        // both drive one sandbox, and so the existing archive machinery (the
        // stuck-archive reaper, the source-gone terminalizer) applies unchanged.
        const claimed = await db.execute(sql`
          UPDATE ${sandboxes} SET state = 'archiving'
           WHERE id = ${s.id} AND state = 'stopped' AND deleted_at IS NULL
          RETURNING id`);
        if (!(claimed as any[]).length) continue;   // raced a start/delete — leave it alone
        await enqueueHostCommand({ hostId: dh.id, sandboxId: s.id as string, op: 'sandbox.archive', payload: { sandboxId: s.id } });
        recordHostEvent({
          hostId: dh.id, sandboxId: s.id as string,
          kind: 'drain_archive_unmovable', severity: 'info',
          message: 'drain: sandbox has no cross-host snapshot — archiving to S3 so it can leave this host',
        });
        console.log(`[reconciler] drain ${dh.id}: archiving unmovable ${s.id} (no S3 snapshot → cannot migrate)`);
      } catch (e: any) {
        console.warn(`[reconciler] drain ${dh.id}: ${s.id} archive-to-evacuate failed (will retry): ${e.message}`);
      }
    }

    // Only evacuate stopped sandboxes that ACTUALLY have a cross-host snapshot in
    // S3 (rootfs + mem refs) — the rest were just archived above.
    const stopped = await db.execute(sql`
      SELECT id, internal_ip FROM ${sandboxes}
       WHERE host_id = ${dh.id} AND state = 'stopped' AND deleted_at IS NULL
         AND (metadata->>'pool') IS NULL AND org_id <> ${BUILDER_ORG_ID}
         AND snap_refs_rootfs_key IS NOT NULL AND snap_refs_mem_key IS NOT NULL
       LIMIT ${DRAIN_MIGRATIONS_PER_CYCLE}
    `);
    for (const s of (stopped as any[])) {
      try {
        // The stop-snap carries the guest IP: a target that already claims it
        // refuses the resume and the user's start bounces (guestIpPlacement.ts).
        // Prefer the least-loaded target that does not hold it.
        const holders = await hostsHoldingGuestIp(s.internal_ip as string | null, s.id as string);
        const pick = pickTargetAvoidingGuestIp(targets, holders)!;
        if (pick.avoided) {
          console.log(`[reconciler] drain ${dh.id}: ${s.id} guest IP ${s.internal_ip} is claimed on ${targets[0].id} — target ${pick.target.id} instead`);
        }
        await migrateSandbox(s.id as string, { targetHostId: pick.target.id, keepStopped: true });
        // moved off the draining host → the maintenance notice is fulfilled.
        await db.update(sandboxes).set({ metadata: sql`${sandboxes.metadata} - 'maintenance'` })
          .where(eq(sandboxes.id, s.id as string)).catch(() => {});
        console.log(`[reconciler] drain ${dh.id}: cold-migrated stopped ${s.id} → ${pick.target.id}`);
      } catch (e: any) {
        console.warn(`[reconciler] drain ${dh.id}: ${s.id} cold-migrate failed (will retry): ${e.message}`);
      }
    }
  }
}

// Drive 'provisioning' rows from their driving cmd. If the latest creating
// cmd (sandbox.create / restore_clone / restore_from_backup / fork) reached
// a terminal status but the row never transitioned, the stateUpdate POST
// from the host-agent was lost (or the cmd genuinely failed). Either way
// mark failed-start and release capacity.
//
// IT NO LONGER STAMPS deleted_at. 46 sandboxes died here in one week, and 16 of
// the 16 whose command row survived were force-failed by OUR OWN timer — the
// stuck-in_progress reaper (§3.1) writes status='failed' with the marker
// "[reconcile: in_progress past visibility_timeout, host-agent crash?]", which
// this pass then read through `l.status IN TERMINAL` as if the HOST had reported
// a failure. It had not: the hosts finished those clones at 180-4161 s and posted
// 'running' into a row that was already tombstoned, where the deleted-clobber
// guard (hosts.ts) silently dropped it. Measured 2026-08-13 over 14 days of prod
// host_commands: a SUCCESSFUL sandbox.create has taken up to 1987 s (p99 746 s)
// and a successful restore_clone up to 865 s, so "terminal" here routinely means
// "still working". A timer we set is not evidence about the host.
//
// The tombstone is what made that unrecoverable: deleted_at is what 404s every
// route, what puts the id into reapDisk after 30 min, and what the 30-day purge
// then hard-deletes along with the S3 archive/backup objects. Marking is enough
// to free the capacity, which is all this pass ever needed to do.
async function reconcileProvisioningRows(): Promise<void> {
  const flipped = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, status
        FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL
         AND op IN ${CREATE_OPS_SQL}
       ORDER BY sandbox_id, created_at DESC
    )
    UPDATE ${sandboxes} s
       SET state = 'failed-start',
           error_message = COALESCE(error_message, 'reconcile: creating cmd terminal, state never transitioned'),
           stopped_at = NOW()
      FROM latest l
     WHERE s.id = l.sandbox_id
       AND s.state = 'provisioning'
       AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
    RETURNING s.id, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus,
              s.started_at, s.backup_s3_key, s.archive_s3_key, s.snap_refs_rootfs_key
  `);
  for (const row of (flipped as any[])) {
    if (!row.host_id) continue;
    await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
    // A spawn that never booted holds nothing of the customer's (measured over
    // the same 14 days: every provisioning-path victim had started_at NULL and no
    // backup), so reaping its half-built jaildir is garbage collection, not data
    // loss. A row that DID hold data keeps its artifacts.
    if (!neverHeldData(row)) {
      console.warn(`[reconciler] provisioning ${row.id}: capacity released, host artifacts KEPT (row has data) — no sandbox.delete`);
      continue;
    }
    await enqueueHostCommand({
      destroys: 'reconciler-provisioning-terminal',
      hostId: row.host_id, sandboxId: row.id,
      op: 'sandbox.delete', payload: { sandboxId: row.id },
    }).catch(() => {});
  }
  if ((flipped as any[]).length) {
    console.log(`[reconciler] propagated cmd-terminal → failed-start for ${(flipped as any[]).length} sandbox(es)`);
  }
}

// Self-heal sandboxes stranded in a transitional state. When a sandbox sits in
// stopping/starting/resuming while its latest lifecycle command has already
// reached a terminal status, the command completed/failed but the row never
// followed (lost stateUpdate, host-agent crash mid-command, or a duplicate
// unit grabbing the command then dying). Nothing else repairs these, so they
// strand indefinitely. Truth-source the guest via pingInvm and converge:
//   stopping  + guest alive → re-drive the stop (it never took effect)
//   stopping  + guest dead  → stopped
//   starting/resuming + alive → running
//   starting/resuming + dead  → failed-start (release capacity, reap CH)
// host-unreachable → fail-closed (don't guess) UNLESS the host's heartbeat is
//   fresh: then the host is provably up and only the GUEST is unreachable
//   (wedged/gone), so converge instead of stranding (see the ping handling).
// `host_fresh` (host heartbeat < 90s) + `cmd_settled` (driving cmd terminal
//   for > 3 min) gate that backstop so we never race an in-flight stateUpdate
//   or a transient CP↔host blip.
// Exported for the live restore-reaper repro harness (verify/restore-reaper-repro.ts).
// Host disk fraction at which stopped sandboxes are archived EARLY, ignoring their
// retention window. Sits below the host-side emergency valve (85%, disk_reclaim.go) so
// the gentle, bounded drain starts before the emergency that cannot help.
const DISK_PRESSURE_ARCHIVE_FRAC = 0.80;

// Max sandbox.delete rows the auto_delete_days sweep may have outstanding per
// host. 4x the host's ?max=4 poll batch — see enforceAutoDelete for why an
// unbounded sweep tombstones rows whose deletes then rot in the queue.
const AUTO_DELETE_PER_HOST = 16;

type RecoveryVolumeAttachment = {
  volumeId: string;
  type: 'local' | 'shared';
  driver: 'local' | 'object_fuse' | 'juicefs';
  mountPath: string;
  subpath: string;
  mode: 'rw' | 'ro';
};

// Backup manifests are historical JSON and therefore untrusted input. Automatic
// recovery must never turn a corrupt row into a host command. This deliberately
// accepts only the canonical shape emitted by sandbox backup capture.
function recoveryVolumeManifest(value: unknown): RecoveryVolumeAttachment[] | null {
  if (!Array.isArray(value)) return null;
  const result: RecoveryVolumeAttachment[] = [];
  const mounts = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return null;
    const entry = raw as Record<string, unknown>;
    const driver = entry.driver ?? (entry.type === 'local' ? 'local' : 'object_fuse');
    if (typeof entry.volumeId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(entry.volumeId)
      || (entry.type !== 'local' && entry.type !== 'shared')
      || (driver !== 'local' && driver !== 'object_fuse' && driver !== 'juicefs')
      || (entry.type === 'local' && driver !== 'local')
      || (entry.type === 'shared' && driver === 'local')
      || typeof entry.mountPath !== 'string' || !entry.mountPath.startsWith('/')
      || entry.mountPath.includes('//') || entry.mountPath.includes('\\')
      || entry.mountPath.split('/').some((segment) => segment === '.' || segment === '..')
      || typeof entry.subpath !== 'string' || entry.subpath.startsWith('/')
      || entry.subpath.includes('//') || entry.subpath.includes('\\')
      || entry.subpath.split('/').some((segment) => segment === '.' || segment === '..')
      || (entry.mode !== 'rw' && entry.mode !== 'ro')
      || findVolumeMountPathCollision(mounts, entry.mountPath) !== null) return null;
    mounts.add(entry.mountPath);
    result.push({ ...entry, driver } as RecoveryVolumeAttachment);
  }
  return result.sort((a, b) => a.mountPath.localeCompare(b.mountPath) || a.volumeId.localeCompare(b.volumeId));
}

function recoveryManifestsEqual(a: RecoveryVolumeAttachment[], b: RecoveryVolumeAttachment[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** How long after the reap a phantom stays eligible for automatic restore. */
const PHANTOM_RESTORE_WINDOW_MS = 60 * 60_000;

/**
 * Restore phantom-reaped sandboxes that have a usable backup.
 *
 * THE GAP (node-2, 2026-08-01). §1.5 above already restores a sandbox from S3
 * when its host is lost — but it is gated on `h.state = 'lost'` AND no heartbeat
 * for HOST_LOST_GRACE_MS. A host that HARD-RESETS and comes back healthy never
 * satisfies that: it re-heartbeats within seconds, reports an ownedSandboxes list
 * that no longer contains its VMs, and the phantom reaper (hosts.ts) flips those
 * rows to 'failed-start'. The host is fine, so §1.5 never looks at them.
 *
 * The rows then sit in 'failed-start' indefinitely — with complete, minutes-old
 * backups sitting in S3 — until a human notices. On 2026-08-01 what noticed them
 * first was an admin clicking "Clear failed", which tombstoned 10 sandboxes
 * across 4 orgs; four were restorable and one had been running for a week.
 *
 * So the recovery no longer waits for a human. A reaped sandbox whose backup is
 * fresh enough to restore gets restored, on the same staleness rule §1.5 uses:
 * an old backup is silently-wrong data, and quietly reviving one is worse than
 * leaving the row for an operator (the sweep now keeps it either way).
 *
 * Restore is attempted ONCE per reap — `metadata.autoRestoredAt` fences it — so
 * a sandbox whose restore keeps failing can't spin the fleet. A later reap
 * re-arms it, because the fence is compared against the CURRENT stopped_at.
 */
export async function restorePhantomReaped(): Promise<void> {
  const BACKUP_STALE_MULTIPLIER = parseFloat(process.env.PT_BACKUP_STALE_MULTIPLIER ?? '1.5');
  const rows = await db.execute(sql`
    SELECT s.id, s.org_id, s.host_id, s.template_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus, s.region, s.runtime,
           s.backup_s3_key, s.backup_volume_attachment_manifest,
           s.last_backup_at, s.backup_interval_min, s.stopped_at
      FROM ${sandboxes} s
     WHERE s.state = 'failed-start'
       AND s.deleted_at IS NULL
       AND s.backup_state = 'completed'
       AND s.backup_s3_key IS NOT NULL
       AND s.last_backup_at IS NOT NULL
       -- The marks that mean "we freed the resource on suspicion" — one shared
       -- list (RECOVERABLE_MARKS_SQL) rather than the single reaper string this
       -- was scoped to. Every path that now stops short of destroying has to land
       -- in a walk-back, or "we kept the data" is just a slower deletion: the
       -- 2026-08-13 audit found the host-loss mark #606 introduced matched
       -- NOTHING here, so those rows sat un-restorable until the 24 h TTL ate
       -- them. Still excludes boot failures: a boot that FAILED is not a healthy
       -- box that lost its host, and restoring one would loop. The staleness
       -- re-check below is what keeps 'backup too stale' rows for an operator.
       AND ${RECOVERABLE_MARKS_SQL}
       AND s.stopped_at > NOW() - (${PHANTOM_RESTORE_WINDOW_MS / 1000} || ' seconds')::INTERVAL
       -- One attempt per reap: re-armed when a later reap moves stopped_at.
       AND (s.metadata->>'autoRestoredAt' IS NULL
            OR (s.metadata->>'autoRestoredAt')::timestamptz < s.stopped_at)
       AND EXISTS (SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)})
     LIMIT 20
  `);

  for (const row of (rows as any[])) {
    const sbxId = row.id as string;
    const backupManifest = recoveryVolumeManifest(row.backup_volume_attachment_manifest);
    if (!backupManifest) {
      console.warn(`[reconciler] phantom-restore ${sbxId}: corrupt volume attachment manifest — refusing automatic restore`);
      continue;
    }
    if (backupManifest.some((entry) => entry.type === 'local')) {
      console.warn(`[reconciler] phantom-restore ${sbxId}: Local Volume requires its original host — refusing automatic re-placement`);
      continue;
    }
    // Same staleness rule as §1.5. interval = 0 (one-shot backup) has no
    // staleness concept — that backup was taken deliberately, so honour it.
    if (row.backup_interval_min > 0) {
      const ageMs = Date.now() - new Date(row.last_backup_at).getTime();
      if (ageMs > row.backup_interval_min * 60_000 * BACKUP_STALE_MULTIPLIER) {
        console.log(`[reconciler] phantom-restore ${sbxId}: backup ${Math.floor(ageMs / 60_000)} min stale — leaving for an operator`);
        continue;
      }
    }
    const { schedule } = await import('./scheduler');
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(sbxId, db);
    const sched = await schedule({
      cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
      // Re-place onto a host that can RUN this backend, not merely fit it.
      runtime: row.runtime,
      region: normalizeToPublicRegion(row.region) ?? undefined,
      minSecretPolicyV,
    });
    if (!sched) {
      console.warn(`[reconciler] phantom-restore ${sbxId}: no capacity — will retry`);
      continue;
    }
    const { templates: tpl } = await import('./db/schema');
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) {
      console.warn(`[reconciler] phantom-restore ${sbxId}: template ${row.template_id} missing — skipping`);
      continue;
    }
    let claimed = false;
    try {
      await db.transaction(async (tx) => {
        await lockJuicefsAttachmentOrgsForSandbox(tx, sbxId);
        const locked = await tx.execute(sql`
          SELECT state, host_id, stopped_at, backup_volume_attachment_manifest
            FROM ${sandboxes}
           WHERE id = ${sbxId} AND deleted_at IS NULL
           FOR UPDATE
        `) as any[];
        const current = locked[0];
        const lockedManifest = recoveryVolumeManifest(current?.backup_volume_attachment_manifest);
        if (!current || current.state !== 'failed-start'
          || new Date(current.stopped_at).getTime() !== new Date(row.stopped_at).getTime()
          || !lockedManifest || !recoveryManifestsEqual(lockedManifest, backupManifest)) return;
        const supersededAttachmentIds = await moveSharedVolumeAttachmentsToHost(tx, sbxId, sched.hostId);
        await moveJuicefsVolumeAttachmentsToHost(tx, sbxId, sched.hostId);
        const liveManifest = recoveryVolumeManifest(await sharedVolumeAttachmentManifest(tx, sbxId));
        if (!liveManifest || !recoveryManifestsEqual(liveManifest, backupManifest)) {
          throw new Error('current Shared Volume attachment set differs from the backup manifest');
        }
        if (current.host_id) {
          await releaseCapacity(current.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
        }
        await tx.update(sandboxes).set({
          state: 'restoring', prevHostId: current.host_id, hostId: sched.hostId,
          vsockCid: sched.vsockCid, internalIp: null, errorMessage: null,
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('autoRestoredAt', NOW())`,
        }).where(eq(sandboxes.id, sbxId));
        await enqueueHostCommand({
          hostId: sched.hostId, sandboxId: sbxId, op: 'sandbox.restore_from_backup',
          payload: {
            sandboxId: sbxId, s3Key: row.backup_s3_key, vsockCid: sched.vsockCid,
            cpu: row.cpu, ramMb: row.ram_mb, gpus: row.gpus ?? 0,
            kernelPath: (tplRow as any).kernelPath,
            volumeAttachmentManifest: backupManifest,
            volumeAttachmentsPreAdmitted: true,
            supersededAttachmentIds,
          },
        }, tx);
        claimed = true;
      });
    } catch (error: any) {
      await releaseCapacity(sched.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      console.warn(`[reconciler] phantom-restore ${sbxId}: attachment admission failed — ${error?.message ?? error}`);
      continue;
    }
    if (!claimed) {
      await releaseCapacity(sched.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      continue;
    }
    wakeHost(sched.hostId);
    const { recordHostEvent } = await import('./hostEvents');
    recordHostEvent({
      hostId: sched.hostId,
      sandboxId: sbxId,
      kind: 'restore_retry',
      severity: 'warn',
      message: `phantom-reaped sandbox auto-restored from backup (${row.host_id} → ${sched.hostId})`,
      context: { prevHostId: row.host_id, lastBackupAt: row.last_backup_at },
    });
    console.log(`[reconciler] phantom-restore ${sbxId}: ${row.host_id} → ${sched.hostId} via S3 backup`);
  }
}

/**
 * Host-loss recovery for runtimes whose storage the HOST manages.
 *
 * restorePhantomReaped above walks a reaped sandbox back by restoring its
 * backup image, and requires `backup_s3_key IS NOT NULL`. A cell never has one:
 * the automatic backup sweep is restricted to runtimes that declare `snapshot`,
 * because a cell's rootfs is a cache and everything that matters is already
 * replicated to orgs/<org>/. So a cell whose host died was never a candidate
 * and stayed down until a human recreated it.
 *
 * Restoring an image would have been the wrong repair anyway. The right one is
 * to boot the template again on another host and let the runtime read its own
 * state back out of the bucket — which is what this does.
 *
 * SEPARATE from restorePhantomReaped ON PURPOSE, rather than a branch inside
 * it. That function carries the Shared Volume manifest machinery (admission,
 * supersession, manifest equality) which exists to keep a restored IMAGE
 * consistent with the volumes it was captured against. None of it applies to a
 * runtime that declares `volumes: false` and restores no image, and threading a
 * second mode through it is how the microVM path acquires a bug it never asked
 * for. Additive is a property worth having here.
 *
 * Every fence restorePhantomReaped uses is kept: the same recoverable marks,
 * the same reap window, the same once-per-reap `autoRestoredAt` fence (a later
 * reap re-arms it, because the fence is compared against the CURRENT
 * stopped_at), and the same region scope.
 */
export async function recreateHostManagedReaped(): Promise<void> {
  if (TEMPLATE_RECOVERABLE_RUNTIMES.length === 0) return;
  const rows = await db.execute(sql`
    SELECT s.id, s.org_id, s.host_id, s.template_id, s.cpu, s.ram_mb, s.disk_gb,
           s.gpus, s.region, s.runtime, s.stopped_at
      FROM ${sandboxes} s
     WHERE s.state = 'failed-start'
       AND s.deleted_at IS NULL
       -- NO backup requirement: that is the whole point. These runtimes never
       -- have one, and do not need one.
       AND s.runtime IN (${sql.join(TEMPLATE_RECOVERABLE_RUNTIMES.map(r => sql`${r}`), sql`, `)})
       AND s.template_id IS NOT NULL
       AND ${RECOVERABLE_MARKS_SQL}
       AND s.stopped_at > NOW() - (${PHANTOM_RESTORE_WINDOW_MS / 1000} || ' seconds')::INTERVAL
       AND (s.metadata->>'autoRestoredAt' IS NULL
            OR (s.metadata->>'autoRestoredAt')::timestamptz < s.stopped_at)
       AND EXISTS (SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)})
     LIMIT 20
  `) as any[];
  if (!rows.length) return;

  const { schedule } = await import('./scheduler');
  const { templates: tpl } = await import('./db/schema');

  for (const row of rows) {
    const sbxId = row.id as string;
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(sbxId, db);
    // Re-place onto a host that can RUN this runtime, not merely fit it — the
    // runner-kind gate is what keeps a cell off a host with no isolate runner.
    const sched = await schedule({
      cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
      runtime: row.runtime,
      region: normalizeToPublicRegion(row.region) ?? undefined,
      minSecretPolicyV,
    });
    if (!sched) {
      console.warn(`[reconciler] recreate ${sbxId}: no capacity for runtime ${row.runtime} — will retry`);
      continue;
    }
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) {
      await releaseCapacity(sched.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      console.warn(`[reconciler] recreate ${sbxId}: template ${row.template_id} missing — skipping`);
      continue;
    }
    try {
      await db.transaction(async (tx) => {
        const cur = await tx.execute(sql`
          SELECT state, host_id, org_id FROM ${sandboxes}
           WHERE id = ${sbxId} AND deleted_at IS NULL FOR UPDATE
        `) as Array<{ state: string; host_id: string | null; org_id: string | null }>;
        const current = cur[0];
        // Re-check under the lock: the row may have been restored, deleted or
        // re-reaped between the SELECT above and here.
        if (!current || current.state !== 'failed-start') return;
        if (current.host_id) {
          await releaseCapacity(current.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
        }
        await tx.update(sandboxes).set({
          state: 'provisioning', prevHostId: current.host_id, hostId: sched.hostId,
          vsockCid: sched.vsockCid, internalIp: null, errorMessage: null,
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('autoRestoredAt', NOW())`,
        }).where(eq(sandboxes.id, sbxId));
        await enqueueHostCommand({
          hostId: sched.hostId, sandboxId: sbxId, op: 'sandbox.create',
          payload: {
            sandboxId: sbxId,
            cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
            vsockCid: sched.vsockCid,
            kernelPath: (tplRow as any).kernelPath ?? undefined,
            rootfsPath: (tplRow as any).rootfsPath ?? undefined,
            templateId: row.template_id,
            envVars: {},
            volumes: [],
            // The two fields the host needs to mint this sandbox's storage
            // identity. orgId comes from the ROW, never from anything a caller
            // supplied, so nothing can move the prefix.
            runtime: row.runtime,
            orgId: current.org_id ?? row.org_id,
          },
        }, tx);
      });
      wakeHost(sched.hostId);
      console.log(`[reconciler] recreate ${sbxId}: ${row.runtime} re-provisioned on ${sched.hostId} from template ${row.template_id}`);
    } catch (error: any) {
      await releaseCapacity(sched.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      console.warn(`[reconciler] recreate ${sbxId}: ${error?.message ?? error}`);
    }
  }
}


// Auto-archive sweep: stopped for auto_archive_days → queue sandbox.archive.
// Extracted from cycle() for the same reason enforceIdleStop() was — the fence
// that matters here is a SQL predicate (the per-host cap), and a source-only
// check can't verify it. See reconciler.archivebackpressure.int.test.ts.
export async function enforceAutoArchive(): Promise<void> {
  // Bounded per host. The host executes at most archiveGate's width of archives
  // concurrently (the 2026-07-21 archive-storm fix), so an unbounded sweep just
  // builds a queue the host can't drain: enqueue 250 and the tail waits ~2.5 h,
  // blows sandbox.archive's 1800 s visibility timeout, gets re-enqueued by the
  // stuck-command reaper, and burns max_attempts until it's marked failed. Every
  // one of those is a healthy box that lands back in 'stopped' having done
  // nothing — and the whole fleet's archive throughput goes to retry churn.
  // Nothing capped this: the sweep flipped EVERY eligible row in one tick.
  // Reproduced 2026-07-27 (254 enqueued at once) and throttled by hand.
  //
  // 4 = twice the gate, so a host always has the next archive ready the instant
  // one finishes, and never a backlog deeper than a few minutes. Oldest-idle
  // first, so a box can't starve behind newer ones; the rest are simply picked up
  // on a later tick. Idle boxes are not urgent — steady drain beats a thundering
  // herd. Hardcoded on purpose (no env knob for something with one right answer).
  const archRows = await db.execute(sql`
    WITH inflight AS (
      SELECT host_id, COUNT(*) AS n
        FROM ${hostCommands}
       WHERE op = 'sandbox.archive'
         AND status IN ('pending', 'in_progress')
       GROUP BY host_id
    ), pressure AS (
      -- Host disk usage, straight from the heartbeat the agent already sends
      -- (hosts.metadata.diskUsage). NULL-safe: a host that has not reported yet
      -- simply is not under pressure.
      SELECT id AS host_id,
             1 - (metadata->'diskUsage'->>'fsAvailBytes')::float8
               / NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float8, 0) AS used_frac
        FROM ${hosts}
       WHERE metadata->'diskUsage'->>'fsTotalBytes' IS NOT NULL
    ), eligible AS (
      SELECT s.id, s.host_id,
             ROW_NUMBER() OVER (
               PARTITION BY s.host_id
               ORDER BY COALESCE(s.stopped_at, s.created_at) ASC
             ) AS rn
        FROM ${sandboxes} s
        LEFT JOIN pressure p ON p.host_id = s.host_id
       WHERE s.state = 'stopped'
         AND s.deleted_at IS NULL
         AND s.host_id IS NOT NULL
         -- auto_archive_days = 0 is an explicit "never auto-archive" opt-out and is
         -- honoured even under pressure. Archiving a box someone deliberately pinned
         -- would be a worse surprise than a full disk.
         AND s.auto_archive_days > 0
         AND (
           -- Normal: the box has been idle past its retention window.
           COALESCE(s.stopped_at, s.created_at) < NOW() - (s.auto_archive_days || ' days')::INTERVAL
           -- DISK-PRESSURE ESCALATION. Archive the oldest stopped boxes early when the
           -- host is filling, instead of waiting out their window.
           --
           -- Why this exists: the host-side safety valve (diskPressureHighWaterPct = 85
           -- in disk_reclaim.go) reclaims deleted-sandbox dirs, orphan template rootfs,
           -- then cas-gc. Reconciled against prod 2026-08-03 with the disk at 82%: the
           -- first two sets were EMPTY, and cas-gc could only find 15 GiB of a 3.6 TiB
           -- store. So the valve would have fired at 85% and freed almost nothing while
           -- the disk kept climbing to ENOSPC — the 2026-07-21 incident shape.
           --
           -- cas-gc was starved because archived sandboxes still pinned their chunks
           -- locally (fixed in casGC.ts/gc.go: pinLocal). That fix and this one are
           -- halves of the same path — archiving offloads a stopped box to S3, and the
           -- now-unpinned chunks become reclaimable on the next sweep. Before it,
           -- archiving under pressure freed a VM dir and left the same bytes behind in
           -- cas-chunks, which is why the disk climbed with auto-archive working.
           --
           -- Archiving IS the reclaim path for that data: it offloads to S3 and frees
           -- the rootfs, and the box stays restorable. 80% starts the drain with
           -- headroom below the host valve rather than racing it.
           OR COALESCE(p.used_frac, 0) >= ${DISK_PRESSURE_ARCHIVE_FRAC}
         )
    )
    UPDATE ${sandboxes} s
       SET state = 'archiving'
      FROM eligible e
      LEFT JOIN inflight i ON i.host_id = e.host_id
     WHERE s.id = e.id
       AND e.rn <= GREATEST(0, 4 - COALESCE(i.n, 0))
     RETURNING s.id, s.host_id
  `);
  for (const row of (archRows as any[])) {
    if (!row.host_id) continue;
    await enqueueHostCommand({
      hostId: row.host_id, sandboxId: row.id, op: 'sandbox.archive',
      payload: { sandboxId: row.id },
    });
    console.log(`[reconciler] auto-archive: ${row.id}`);
  }
}

// Enforce auto_delete_days: an archived box past its retention window is
// tombstoned and its on-disk homes purged.
//
// BOUNDED PER HOST, for the same reason enforceAutoArchive above is, and it is
// worth spelling out because the failure mode is quieter here.
//
// The sweep used to be a single unbounded UPDATE — the only lifecycle sweep in
// this cycle without a cap (auto-archive takes 4/host, reapNeverUsedTemplates 20,
// the stuck-row scans 50 and 400). One org switching auto_delete_days off 0 makes
// every archived row it has ever accumulated eligible in the SAME tick: measured
// 2026-08-25 on kortix-dev, flipping that knob to 2 would have tombstoned 1,171
// rows at once and queued 524/329/318 sandbox.delete commands against three hosts
// holding one in-flight command each.
//
// That queue does not merely drain slowly, it rots. The host claims 4 per poll
// (?max=4, hosts.ts), while the stuck-command reaper measures the visibility
// window from COALESCE(picked_at, created_at) — created_at for a row still
// pending. So a sandbox.delete that waits longer than its 120 s visibility is
// reaped BEFORE the host ever sees it, and with maxAttempts 2 the tail of a
// 500-deep queue burns both attempts and lands 'failed'. The rows are tombstoned
// either way, so the disk those deletes were sent to reclaim is never reclaimed
// and no longer has a live row pointing at it — the orphan-jaildir shape, arrived
// at by a sweep that looked like it succeeded.
//
// 16/host = 4x the host's poll batch, so the host always has the next few polls
// queued and the backlog is never deeper than four polls (~seconds) against a
// 120 s window. A delete is a RemoveAll, not an S3 upload, so it can run wider
// than the archive cap. Hardcoded (project rule: no slop env knobs); at the 10 s
// cycle this drains ~96/host/min, so even a five-figure backlog is minutes, not a
// storm. Oldest-archived first, so nothing starves behind newer rows.
//
// Host-less rows (host_id IS NULL) skip the cap: they enqueue no command, so
// there is no queue to protect and no reason to slow-walk a pure DB tombstone.
export async function enforceAutoDelete(): Promise<void> {
  // DESTROY(reconciler-auto-delete-days): UNSAFE, tracked. The org configured a
  // retention policy about the ARCHIVE; this purges a live S3 backup with it.
  const delRows = await db.execute(sql`
    WITH inflight AS (
      SELECT host_id, COUNT(*) AS n
        FROM ${hostCommands}
       WHERE op = 'sandbox.delete'
         AND status IN ('pending', 'in_progress')
       GROUP BY host_id
    ), eligible AS (
      SELECT s.id, s.host_id,
             ROW_NUMBER() OVER (
               PARTITION BY s.host_id
               ORDER BY COALESCE(s.stopped_at, s.created_at) ASC
             ) AS rn
        FROM ${sandboxes} s
       WHERE s.state = 'archived'
         AND s.deleted_at IS NULL
         AND s.auto_delete_days > 0
         AND COALESCE(s.stopped_at, s.created_at) < NOW() - (s.auto_delete_days || ' days')::INTERVAL
    )
    UPDATE ${sandboxes} s
       SET deleted_at = NOW(), state = 'deleted'
      FROM eligible e
      LEFT JOIN inflight i ON i.host_id = e.host_id
     WHERE s.id = e.id
       AND (e.host_id IS NULL
            OR e.rn <= GREATEST(0, ${AUTO_DELETE_PER_HOST} - COALESCE(i.n, 0)))
     RETURNING s.id, s.host_id
  `);
  for (const row of (delRows as any[])) {
    // Always tell the host to purge this sandbox's on-disk homes (vms/<id> +
    // snapshots/<id>). Before this, auto-delete only stamped the DB row — the
    // host never got a sandbox.delete, so a large stateful stop-snap or any
    // explicit snapshot blob leaked on host disk forever (root cause of the
    // ~226 GB orphan-snapshot pileup on prod .121). Idempotent + host-side
    // RemoveAll is ID-scoped, so re-enqueue on a redelivered cycle is safe.
    if (row.host_id) {
      await enqueueHostCommand({
        destroys: 'reconciler-auto-delete-days',
        hostId: row.host_id, sandboxId: row.id, op: 'sandbox.delete',
        payload: { sandboxId: row.id },
      }).catch(() => {});
    }
    console.log(`[reconciler] auto-delete: ${row.id}`);
  }
}

// Reap templates that were built and then never once used.
//
// Nothing did this. sweepUnusedSnapshotTemplates evicts SNAPSHOT templates from
// host disk; the template rows themselves accumulated forever. On 2026-07-27 prod
// held 253 ready templates of which 162 had NEVER booted a sandbox — 142 of them
// `kortix-ppwarm-*`, from a prebake that bakes per project whether or not the
// project ever runs here. Deleting 137 by hand reclaimed 1.1 TB, and three more
// were queued within minutes of the cleanup. A manual sweep is not a fix when the
// source keeps producing; without this the disk simply refills and we walk back
// into the ENOSPC that started all of it.
//
// SAFETY — "never used" is deliberately strict, and this only ever deprecates:
//   - last_used_at IS NULL: not "idle", NEVER used, not once.
//   - AND no sandbox row has ever referenced it — belt and braces, since a very
//     old row could predate last_used_at being written.
//   - AND ready for > 7 days. Someone who builds a template and boots it a week
//     later is untouched; someone who never boots it at all is not.
//   - state='ready' only: never touch building (a live build) or failed.
// It sets state='deprecated' and frees the name — the SAME transition
// DELETE /v1/templates/:id performs, so disk reclaim runs through the proven
// host-eviction + cas-gc path rather than anything new. The row survives for
// billing/audit, and the template can simply be rebuilt under its old name.
//
// BOUNDED per tick, for the reason today taught us the hard way: an unbounded
// sweep enqueued 254 archives against a gate of 2 and turned healthy work into
// retry churn. 20 per tick drains a large backlog within minutes at a 10 s cycle
// while never handing the hosts more eviction than they can absorb.
export async function reapNeverUsedTemplates(): Promise<void> {
  const rows = await dbGlobal.execute(sql`
    UPDATE templates t
       SET state = 'deprecated',
           name  = t.name || '__unused_' || substr(t.id, 5, 8)
     WHERE t.id IN (
       SELECT id FROM templates
        WHERE state = 'ready'
          AND last_used_at IS NULL
          AND created_at < NOW() - INTERVAL '7 days'
          AND NOT EXISTS (SELECT 1 FROM ${sandboxes} s WHERE s.template_id = templates.id)
        ORDER BY created_at ASC
        LIMIT 20)
    RETURNING t.id, t.name, t.org_id`) as any[];
  if (rows.length) {
    console.log(`[reconciler] reaped ${rows.length} never-used template(s) (ready >7d, never booted): ` +
      rows.map(r => r.name).join(', '));
  }
}

// Reap templates that are SUPERSEDED: built, used, and then left behind.
//
// reapNeverUsedTemplates above is deliberately strict — last_used_at IS NULL AND
// no sandbox row ever referenced it. That predicate can NEVER reach a
// per-deployment template, because deploying boots it exactly once. So an
// app-style workflow (build a template per deploy, boot it, move on) accumulated
// templates with no reaper of any kind able to see them. Measured on prod
// 2026-09-21: one organization sat at 50/50 base templates with 41 per-deploy
// images, 36 of them untouched for over a week, every new deploy refused 429.
// This is the missing half: not "never used", but "used, and not since".
//
// OFF BY DEFAULT (limits.template_retention_days = 0). This deprecates images a
// customer paid to build, so enabling it fleet-wide is an operator decision taken
// after a dry run, not something a deploy turns on underneath them. Recoverable
// either way — like DELETE /v1/templates/:id it only sets state='deprecated' and
// frees the NAME, so the exact template can be rebuilt under the same name.
//
// The predicate is the conservative intersection of five conditions:
//   - state='ready'                 — never touch a live build or a failed row.
//   - org_id IS NOT NULL            — admin/global images (pt-base, the shared
//                                     kortix-* bases) are platform infrastructure
//                                     and are never age-reaped.
//   - derived_from IS NULL          — derived warm seeds share their parent's
//                                     rootfs and have their own cap + evictor.
//   - capture <> 'stateful'         — warm-pool snapshot machinery, swept by
//                                     sweepUnusedSnapshotTemplates; its snapshot
//                                     dirs need the explicit drop the DELETE path
//                                     does, which this sweep does not perform.
//   - nothing PINS it               — SANDBOX_PINS_TEMPLATE, the same predicate
//                                     DELETE /v1/templates/:id refuses on, so the
//                                     sweep can never deprecate a template a user
//                                     would be told is still in use.
//
// Age is measured from COALESCE(last_used_at, created_at): "not used since", with
// a never-booted template falling back to its build date rather than to NULL.
//
// BOUNDED at 20 per tick for the reason the sibling sweeps are (an unbounded
// sweep once enqueued 254 archives against a gate of 2); oldest first, so a large
// backlog drains steadily and nothing starves behind newer rows.
export async function reapSupersededTemplates(
  opts: { dryRun?: boolean } = {},
): Promise<{ reaped: number; rows: Array<{ id: string; name: string; org_id: string | null }> }> {
  const days = cfgNumber(K.TEMPLATE_RETENTION_DAYS);
  if (!Number.isFinite(days) || days <= 0) return { reaped: 0, rows: [] };   // 0 = OFF

  const eligible = sql`
    SELECT id, name, org_id FROM templates
     WHERE state = 'ready'
       AND org_id IS NOT NULL
       AND build_spec->>'derived_from' IS NULL
       AND COALESCE(capture, '') <> 'stateful'
       AND COALESCE(last_used_at, created_at) < NOW() - (${String(days)} || ' days')::INTERVAL
       AND NOT EXISTS (
         SELECT 1 FROM ${sandboxes}
          WHERE template_id = templates.id AND ${SANDBOX_PINS_TEMPLATE})
     ORDER BY COALESCE(last_used_at, created_at) ASC
     LIMIT 20`;

  if (opts.dryRun) {
    const rows = await dbGlobal.execute(eligible) as any[];
    console.log(`[reconciler] template-retention DRY RUN (>${days}d): ${rows.length} would be deprecated` +
      (rows.length ? ': ' + rows.map(r => r.name).join(', ') : ''));
    return { reaped: 0, rows };
  }

  const rows = await dbGlobal.execute(sql`
    UPDATE templates t
       SET state = 'deprecated',
           name  = t.name || '__superseded_' || substr(t.id, 5, 8)
     WHERE t.id IN (SELECT id FROM (${eligible}) e)
    RETURNING t.id, t.name, t.org_id`) as any[];
  if (rows.length) {
    console.log(`[reconciler] reaped ${rows.length} superseded template(s) (ready, unused >${days}d, unpinned): ` +
      rows.map(r => r.name).join(', '));
  }
  return { reaped: rows.length, rows };
}

// Exported for the integration replay of the pre-command hand-off. Production
// calls this unscoped; the optional id only bounds the fixture's read.
export async function selectStuckTransitionRows(sandboxId?: string): Promise<any[]> {
  const onlySandbox = sandboxId ? sql`AND s.id = ${sandboxId}` : sql``;
  const rows = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, op, status, finished_at
        FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL AND op IN ${LIFECYCLE_OPS_SQL}
       ORDER BY sandbox_id, created_at DESC
    )
    SELECT s.id, s.host_id, s.state, s.cpu, s.ram_mb, s.disk_gb, s.gpus, l.status AS cmd_status, l.op AS cmd_op,
           -- Billing attribution for the residual flush on the 'stopping' converge.
           s.org_id, s.created_by, (s.metadata->>'pool') AS pool,
           s.started_at, s.backup_s3_key, s.archive_s3_key, s.snap_refs_rootfs_key,
           (s.lifecycle_claimed_at IS NOT NULL
             AND s.lifecycle_claimed_at BETWEEN NOW() - (${START_CLAIM_GRACE_MS} || ' milliseconds')::INTERVAL AND NOW()) AS claim_fresh,
           (h.last_heartbeat IS NOT NULL AND h.last_heartbeat > NOW() - INTERVAL '90 seconds') AS host_fresh,
           (l.finished_at IS NOT NULL AND l.finished_at < NOW() - INTERVAL '3 minutes')        AS cmd_settled
      FROM ${sandboxes} s
      JOIN latest l ON l.sandbox_id = s.id
      LEFT JOIN ${hosts} h ON h.id = s.host_id
     WHERE s.state IN ('stopping','starting','resuming')
       AND s.deleted_at IS NULL
       AND s.org_id <> ${BUILDER_ORG_ID}
       -- Region scope: this pass pingInvm-dials the guest to truth-source it; a
       -- foreign-region CP can't reach it and would false-converge. Single-region
       -- → regionScope=true (no-op). rh: h is the LEFT JOIN used for host_fresh.
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
       ${onlySandbox}
  `) as any[];
  return rows;
}

// Exported with the selection helper so the integration replay exercises the
// exact production write, without running the reconciler over unrelated test
// fixtures. true means the stale claim was reverted to stopped.
export async function revertStaleStartWithoutCommand(row: any): Promise<boolean> {
  if (!shouldRevertStartWithoutCommand(row)) return false;
  const id: string = row.id;
  const msg = `reconcile: ${row.state} with no start command in existence (latest lifecycle cmd is a ${row.cmd_status} ${row.cmd_op}) — reverted, data intact`;
  await db.execute(sql`UPDATE ${sandboxes} SET state='stopped', error_message=COALESCE(error_message, ${msg}), stopped_at=NOW() WHERE id=${id} AND state IN ('starting','resuming')`);
  console.log(`[reconciler] ${row.state} w/ no start cmd (last was ${row.cmd_status} ${row.cmd_op}) → stopped (data intact, no delete): ${id}`);
  return true;
}

export async function reconcileStuckTransitions(sandboxId?: string): Promise<void> {
  // Production calls this with no argument, over the whole fleet — that is the
  // default and it is unchanged. `sandboxId` exists for the integration replay,
  // because this pass does not merely observe: it converges rows to 'stopped'
  // and BILLS the residual through settleTransition. A test that drives it
  // unscoped therefore settles, and charges, every wedged row that happens to
  // share the database — including sandboxes belonging to orgs the test never
  // created. Scoping the read is the only thing that bounds the write.
  // (The `selectStuckTransitionRows()` spelling of the fleet-wide call is also
  // what destructivePaths.guard.test.ts follows to reach this pass's query and
  // check the neverHeldData columns it selects; comments are stripped there, so
  // the call itself has to carry it.)
  const rows = await (sandboxId ? selectStuckTransitionRows(sandboxId) : selectStuckTransitionRows());
  for (const row of rows) {
    const id: string = row.id;
    // Freeing the resource and destroying the artifacts are two different acts,
    // and this pass used to do both on the same evidence. Capacity always comes
    // back (that is the mark's whole job); the sandbox.delete only goes out when
    // the row PROVABLY never held data. Otherwise the jaildir stays — reapDisk
    // keeps any row whose deleted_at is NULL — and the walk-back below can use it.
    const releaseAndMaybeReap = async (why: string) => {
      if (!row.host_id) return;
      await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      if (neverHeldData(row)) {
        await enqueueHostCommand({ destroys: 'reconciler-stuck-start-reap', hostId: row.host_id, sandboxId: id, op: 'sandbox.delete', payload: { sandboxId: id } }).catch(() => {});
        return;
      }
      console.warn(`[reconciler] ${why} ${id}: capacity released, host artifacts KEPT (row has data) — no sandbox.delete`);
    };
    // THE 2026-08-12 DELETION. `latest` is the most recent lifecycle command by
    // created_at — which is NOT the command driving this row's state, and the
    // whole pass then reasons as if it were.
    //
    //   08-12 08:03:42  sandbox.stop  done      (Kortix parked it cleanly)
    //   08-12 09:31:25  POST /start → row flips to 'starting', then the enqueue
    //                   hits a read-only backend and 503s. NO start command exists.
    //   08-12 09:31:33  this pass: latest lifecycle cmd = that 88-minute-old DONE
    //                   stop → cmd_settled true (it measured the age of the STOP),
    //                   pingInvm → guest-dead (correct: the box IS stopped) →
    //                   failed-start + sandbox.delete. 8 seconds of "stuck".
    //
    // Both guards were adjacent to their names: "stuck" measured the stop's age,
    // "guest dead" measured a correctly-stopped box. And the longer a sandbox sat
    // safely parked, the MORE eligible for deletion it became.
    //
    // Fixed at the predicate: a driving command must be able to explain the state
    // it is being read against. A completed stop is proof of the opposite of what
    // this branch concludes — the rootfs is on disk, intact. So converge to what
    // the last real command actually produced ('stopped'), never failed-start and
    // never sandbox.delete. No releaseCapacity: a stopped row is dropped from host
    // allocation by reconcileHostCapacity within 10 s (same as the restore branch).
    //
    // A FAILED stop lands here too, and 'stopped' may then understate a guest that
    // is still alive. That drift is self-correcting (the row stays live to the
    // host, so nothing reaps it, and the next /stop or /start re-drives it) and it
    // is the cheap side of the trade this whole change is about.
    // A start claim is intentionally made before capacity reservation and enqueue,
    // so concurrent callers cannot both enter that expensive path.  The latest
    // terminal command can still be an old stop during that short hand-off. Do
    // not reopen a fresh claim: doing so admitted a second /start in production,
    // and its CH then died on the first VM's rootfs lock. Enqueue failures roll
    // the claim back themselves; this is only a bounded backstop for a genuinely
    // abandoned claim.
    if (await revertStaleStartWithoutCommand(row)) {
      continue;
    }
    // A FAILED start/resume command is AUTHORITATIVE: the boot didn't succeed, so
    // there's no guest to ping. The ping-truth-source path below would get
    // 'host-unreachable' (no VM exists) and `continue` — stranding the row in
    // 'starting' forever (observed in prod: a 7-day, 1c/768m capacity leak from a
    // start that failed on day 0). So when the driving cmd is terminal-but-not-
    // 'done', reap straight to failed-start. Restricted to starting/resuming — a
    // failed STOP can leave the guest alive, so stopping still truth-sources via
    // ping. (Same authoritative model as reconcileProvisioningRows.)
    if ((row.state === 'starting' || row.state === 'resuming') && row.cmd_status !== 'done') {
      const msg = `reconcile: ${row.state} but driving cmd ${row.cmd_status}`;
      // In-place restore is non-destructive on failure: the rootfs + snapshot are
      // intact, so revert to 'stopped' (user can retry /start or /restore) — NEVER
      // failed-start+delete, which would enqueue sandbox.delete and destroy data.
      // No releaseCapacity: /restore never incrementally reserved, and stopped
      // rows are dropped from host allocation by reconcileHostCapacity within 10s.
      if (row.cmd_op === 'sandbox.restore') {
        await db.execute(sql`UPDATE ${sandboxes} SET state='stopped', error_message=COALESCE(error_message, ${msg}), stopped_at=NOW() WHERE id=${id} AND state='resuming'`);
        console.log(`[reconciler] resuming w/ failed restore cmd (${row.cmd_status}) → stopped (data intact, no delete): ${id}`);
        continue;
      }
      await db.execute(sql`UPDATE ${sandboxes} SET state='failed-start', error_message=COALESCE(error_message, ${msg}), stopped_at=COALESCE(stopped_at, NOW()) WHERE id=${id} AND state IN ('starting','resuming')`);
      await releaseAndMaybeReap('failed start cmd');
      console.log(`[reconciler] ${row.state} w/ failed cmd (${row.cmd_status}) → failed-start (release capacity): ${id}`);
      continue;
    }
    let ping: PingResult = await pingInvm(id, 5000).catch(() => 'host-unreachable' as PingResult);
    if (ping === 'host-unreachable') {
      // Fail-closed when the HOST itself is unreachable (stale heartbeat): no
      // truth-source, don't guess. But when the host's heartbeat is FRESH the
      // host is provably up — we just can't reach the GUEST (wedged or gone,
      // e.g. the resume-freeze: CH alive but vsock dead, where pingInvm's 5s
      // timeout is shorter than the wedged-vsock dial → 'host-unreachable').
      // Stranding it leaks capacity forever (observed: rows stuck 'stopping'
      // ~11h). Once the driving cmd has been terminal a while (cmd_settled — so
      // we aren't racing an in-flight stateUpdate or a transient CP↔host blip),
      // converge: re-drive a 'stopping' (the host-agent force-kills a wedged
      // guest now — see pauseAndSave's bounded ch-remote), and fail a
      // start/resume that never produced a reachable guest.
      if (row.host_fresh !== true || row.cmd_settled !== true) continue;
      if (row.state === 'stopping') {
        if (row.host_id) await enqueueHostCommand({
          hostId: row.host_id, sandboxId: id, op: 'sandbox.stop', payload: { sandboxId: id },
        }).catch(() => {});
        console.log(`[reconciler] stuck stopping (host fresh, guest unreachable) → re-enqueued stop: ${id}`);
        continue;
      }
      ping = 'guest-dead'; // starting/resuming: boot never reached the guest → fail it below
    }
    if (row.state === 'stopping') {
      if (ping === 'alive') {
        // The stop never took effect; re-drive it. The fresh (pending) cmd
        // means we won't re-match next cycle until it too goes terminal.
        if (row.host_id) await enqueueHostCommand({
          hostId: row.host_id, sandboxId: id, op: 'sandbox.stop', payload: { sandboxId: id },
        }).catch(() => {});
        console.log(`[reconciler] stuck stopping (guest alive) → re-enqueued stop: ${id}`);
      } else {
        const conv = (await db.execute(sql`
          UPDATE ${sandboxes} SET state='stopped', stopped_at=NOW()
           WHERE id=${id} AND state='stopping'
          RETURNING id, stopped_at`) as any[])[0];
        // 'stopping' IS a compute state (billingFinalize's COMPUTE_STATES), and
        // this is the running -> stopped transition for a box whose host never
        // reported one — so it is the stop flush, and nothing else will run it.
        // Prod has wedged rows here for ~11 h; converging them without a flush
        // discarded every second since the last sample.
        if (conv) {
          await settleTransition({
            id, orgId: row.org_id, userId: row.created_by ?? null,
            cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb,
            endAt: new Date(conv.stopped_at), computeUntil: true,
            pool: String(row.pool ?? '') === 'true', label: 'stuck-stopping converge',
          });
        }
        if (row.host_id) await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        console.log(`[reconciler] stuck stopping (guest dead) → stopped: ${id}`);
      }
    } else { // starting | resuming
      if (ping === 'alive') {
        // started_at MUST be stamped here. This is the lost-stateUpdate recovery
        // path, and the compute clamp floors the billable base at started_at: a
        // box that was stopped for hours and is adopted back to 'running' without
        // it bills the whole stopped gap (bounded by MAX_SAMPLE_SECS, so ~15min
        // per occurrence), and a clone/fork whose stateUpdate was lost keeps a
        // NULL started_at and repeats that over-bill on every later cycle.
        // The guest ran: the stop epoch the snap refs were bound to is consumed
        // (same 'ran:' marker as the host-reported running transition, hosts.ts).
        await db.execute(sql`UPDATE ${sandboxes} SET state='running', started_at=NOW(), snap_refs_capture_token='ran:' || snap_capture_token WHERE id=${id} AND state IN ('starting','resuming')`);
        console.log(`[reconciler] stuck ${row.state} (guest alive) → running: ${id}`);
      } else if (row.cmd_op === 'sandbox.restore') {
        // A stuck in-place restore whose guest never came up reverts to 'stopped'
        // (rootfs + snapshot intact), NOT failed-start+delete — same non-destructive
        // rule as the failed-cmd branch above. Capacity self-heals via row state.
        const msg = `reconcile: stuck restore, guest dead`;
        await db.execute(sql`UPDATE ${sandboxes} SET state='stopped', error_message=COALESCE(error_message, ${msg}), stopped_at=NOW() WHERE id=${id} AND state='resuming'`);
        console.log(`[reconciler] stuck restore (guest dead) → stopped (data intact, no delete): ${id}`);
      } else {
        // Reached only with a DONE start-class cmd (the START_OPS gate above) —
        // a genuinely mid-start box whose guest never answered. "Guest dead" is
        // still not "data worthless": the rootfs and the stop-snap it booted from
        // are on that host. So the mark frees the capacity and the delete is
        // proof-gated (releaseAndMaybeReap).
        const msg = `reconcile: stuck ${row.state}, guest dead`;
        await db.execute(sql`UPDATE ${sandboxes} SET state='failed-start', error_message=COALESCE(error_message, ${msg}), stopped_at=COALESCE(stopped_at, NOW()) WHERE id=${id} AND state IN ('starting','resuming')`);
        await releaseAndMaybeReap('stuck start, guest dead');
        console.log(`[reconciler] stuck ${row.state} (guest dead) → failed-start: ${id}`);
      }
    }
  }
}

// Converge sandboxes stranded in 'unarchiving'/'archiving' whose driving cmd is
// already terminal. Matching on cmd-terminal is itself the guard — during a
// healthy /start the unarchive cmd is still pending/in_progress until the same
// request flips the row to 'starting', so this only catches the stranded case.
//   unarchiving + done   → stopped  (files unpacked; a /start will boot it)
//   unarchiving + failed → archived (still in S3; retryable)
//   archiving   + done   → archived (only once archive_s3_key landed, else the
//                          row would be an unusable archive; leave for ops)
//   archiving   + failed → stopped  (revert; data intact under host_id)
export async function reconcileStuckArchive(): Promise<void> {
  const un = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, status FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL AND op = 'sandbox.unarchive'
       ORDER BY sandbox_id, created_at DESC
    )
    UPDATE ${sandboxes} s
       SET state = CASE WHEN l.status = 'done' THEN 'stopped' ELSE 'archived' END
      FROM latest l
     WHERE s.id = l.sandbox_id AND s.state = 'unarchiving' AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
    RETURNING s.id, s.state
  `) as any[];
  const ar = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, status, error_message FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL AND op = 'sandbox.archive'
       ORDER BY sandbox_id, created_at DESC
    )
    UPDATE ${sandboxes} s
       SET state = CASE
             WHEN l.status = 'done' THEN 'archived'
             -- SOURCE GONE: the on-disk sandbox files no longer exist (host rolled/
             -- rebooted or the jaildir was GC'd), so tar exits "Cannot stat: No
             -- such file" on EVERY attempt. Returning it to 'stopped' is the trap:
             -- auto-archive / disk-pressure immediately re-archive the same idle box
             -- → the archive fails again → an infinite loop (a kortix box looped for
             -- 10 days, 2026-07-24). The data is unrecoverable, so terminalize it
             -- (deleted_at below → reconcileDriftedTombstones finalizes to 'deleted'
             -- + purges) to break the loop. ONLY on a genuine failure (status<>done);
             -- a benign "cannot stat" on a sub-file of a SUCCESSFUL archive stays
             -- 'archived' via the first branch.
             WHEN l.error_message ILIKE '%cannot stat%' THEN 'failed-start'
             ELSE 'stopped'
           END,
           -- DESTROY(reconciler-archive-source-gone): UNSAFE, tracked. "Unrecoverable"
           -- is a claim about the LOCAL files; an S3 backup is a different key.
           deleted_at = CASE
             WHEN l.status <> 'done' AND l.error_message ILIKE '%cannot stat%' THEN NOW()
             ELSE s.deleted_at END,
           stopped_at = COALESCE(s.stopped_at, NOW()),
           error_message = CASE
             WHEN l.status <> 'done' AND l.error_message ILIKE '%cannot stat%'
               THEN 'archive failed: sandbox files no longer exist on host (data lost) — terminalized to stop the retry loop'
             ELSE s.error_message END
      FROM latest l
     WHERE s.id = l.sandbox_id AND s.state = 'archiving' AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
       -- don't mint an unusable archived row: only converge to 'archived' when
       -- the S3 key actually landed (lost stateUpdate may have dropped it).
       AND (l.status <> 'done' OR s.archive_s3_key IS NOT NULL)
    RETURNING s.id, s.state
  `) as any[];
  if (un.length || ar.length) {
    console.log(`[reconciler] reconciled stuck transitions: ${un.length} unarchiving, ${ar.length} archiving`);
  }
}

// Converge drifted rows whose DB state contradicts a terminal marker. These are
// minted by a lost or out-of-order host completion (a stop that raced a delete;
// an unarchive→start that failed leaving the S3 key set). Without this, such a
// row can be re-picked by auto-stop (a deleted box gets a spurious sandbox.stop →
// 'no api.sock'/'not running' cmd_failed) or booted with the wrong local bytes
// (an archived-only box does a plain start → 'read stop-meta: no such file').
// Idempotent, cheap, and narrowly scoped to the two proven drift signatures.
// A warm replica outlives the thing it is a replica OF, and it is most of the disk.
//
// sandbox.warm_chunks materialises a sandbox's rootfs + guest RAM image into
// vms/<id>/ on a host that does NOT own it, so a cross-host resume is a local
// reflink instead of a ~190 s S3 fetch. The row it writes into sandbox_replicas
// is what tells the heartbeat reaper "this jaildir is in use".
//
// Nothing ever deleted that row. Not archive, not delete, not the tombstone
// sweep — the only DELETE against this table in the whole repo was in a test.
// So the row, and the multi-GB directory it protects, survived forever.
//
// MEASURED on prod 2026-08-17:
//
//   .124: 1016 stop-snap memory images = 3236 GiB allocated, of which 857
//         (3.0 TiB) belong to sandboxes the host does not own
//   fleet: 1137 replica rows for ARCHIVED sandboxes, 68 for DELETED ones,
//          pinning ~3.9 TiB — against 5.4 TiB of headroom to the 85% valve,
//          i.e. 74% of everything we had left
//
// The reap query in hosts.ts now refuses to protect these, which stops the
// bleeding and lets the host reclaim the directories. This sweep removes the
// rows themselves, for two reasons that the reap fix alone does not cover:
// the table would otherwise grow without bound, and a row claiming a warm copy
// that has just been reaped is a LIE the cross-host resume picker would read —
// it would route a resume to a host with no local copy and silently fall back
// to the cold path it exists to avoid.
//
// Safe by the same argument the reaper uses: an archived sandbox's master copy
// is in S3 and /start re-fetches it; a deleted one never resumes. Gated on
// archive_s3_key actually existing, so a local-only archive keeps its replicas.
export async function reconcileOrphanedReplicas(): Promise<void> {
  const gone = await db.execute(sql`
    DELETE FROM ${sandboxReplicas} r
     USING ${sandboxes} s
     WHERE s.id = r.sandbox_id
       AND (s.deleted_at IS NOT NULL
            OR (s.state = 'archived' AND s.archive_s3_key IS NOT NULL)
            -- SUPERSEDED GENERATION. This is the reclamation hosts.ts's
            -- snap-refs publish defers to us: "prior sandbox_replicas rows for
            -- THIS sandbox at the prior snap_version remain but are filtered out
            -- by the /resume scheduler's current-version join... safe reclamation
            -- needs its own fenced lifecycle PR. This is why replica creation
            -- defaults to disabled below."
            --
            -- The fence is that staleness is MONOTONIC and irreversible.
            -- snap_version only ever moves forward (both the publish and the
            -- "cleared" pointer-invalidation do snap_version + 1), and the sole
            -- consumer — the cross-host resume scheduler in sandboxes.ts —
            -- selects on "r.snap_version = (SELECT snap_version FROM sandboxes)".
            -- So a row at a STRICTLY lower version can never be selected again,
            -- which is exactly the selection-vs-reaping race that made deleting
            -- these unsafe at publish time. Here there is nothing left to race.
            --
            -- Strictly "<", never "<>": a row somehow AHEAD of its sandbox means
            -- a version went backwards, which is a bug to investigate, not disk
            -- to reclaim. Leave it and let it show up.
            --
            -- Measured on prod 2026-08-26: all 21 surviving replica rows were
            -- stale, holding 318 GB of peer-cached jaildirs (145G ams-1 /
            -- 162G ams-2 / 11G ams-3) for boxes owned elsewhere. Six of them sat
            -- on the box's OWN current host — the rebalancer migrates a stopped
            -- box onto a host that already warm-cached it, and the now-redundant
            -- replica row was never cleaned up. Those are safe too: the host
            -- reaps a jaildir only when it is in neither the owned nor the
            -- replica set, so ownership keeps the directory.
            OR r.snap_version < s.snap_version)
    RETURNING r.sandbox_id, r.host_id, r.snap_version, s.snap_version AS current_version,
              (s.deleted_at IS NOT NULL OR s.state = 'archived') AS gone_row
  `) as any[];
  if (gone.length) {
    const stale = gone.filter((g: any) => !g.gone_row).length;
    console.log(`[reconciler] released ${gone.length} warm-replica claim(s) ` +
      `(${gone.length - stale} archived/deleted, ${stale} superseded generation) — ` +
      `their jaildirs are now reapable`);
  }
}

export async function reconcileDriftedTombstones(): Promise<void> {
  // deleted_at set but state is still a live/transitional one → finalize to
  // 'deleted' and re-enqueue the host delete so on-disk homes are purged. A
  // deleted tombstone should NEVER sit in any non-'deleted' state, so we sweep
  // EVERY such state (live 'running'/'stopped'/'archived' AND stranded
  // transitional 'stopping'/'starting'/'archiving'/'unarchiving' — the last is
  // the class reconcileStuckArchive can't fix because it guards deleted_at IS
  // NULL, e.g. a deleted box whose disk-pressure archive failed 'Cannot stat: no
  // such file' and stuck it in 'archiving' forever). The only guard we need is to
  // not race a legitimate in-flight DELETE (which stamps deleted_at + 'stopping'
  // and enqueues sandbox.delete): skip rows that still have a PENDING/IN_PROGRESS
  // host command, so the host's own completion gets first crack; we only converge
  // once all in-flight work on that sandbox has gone terminal. A live backup,
  // create, or restore still owns its on-disk state; publishing a second delete
  // while it runs only creates the same delete-vs-work race this pass is meant
  // to converge. The command visibility reaper bounds a genuinely stuck row,
  // so waiting is the safe direction.
  // DESTROY(reconciler-drifted-tombstone): UNSAFE, tracked. It authors no
  // tombstone, but it is the step that turns ANY tombstone — however wrongly
  // minted upstream — into an irreversible on-disk purge.
  const del = await db.execute(sql`
    UPDATE ${sandboxes} s
       SET state = 'deleted', stopped_at = COALESCE(s.stopped_at, NOW())
     WHERE s.deleted_at IS NOT NULL
       AND s.state <> 'deleted'
       AND NOT EXISTS (
             SELECT 1 FROM ${hostCommands} hc
              WHERE hc.sandbox_id = s.id
                AND hc.finished_at IS NULL)
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
    RETURNING s.id, s.host_id
  `) as any[];
  for (const row of del) {
    if (row.host_id) {
      await enqueueHostCommand({
        destroys: 'reconciler-drifted-tombstone',
        hostId: row.host_id, sandboxId: row.id, op: 'sandbox.delete',
        payload: { sandboxId: row.id },
      }).catch(() => {});
    }
    console.log(`[reconciler] drift: deleted_at set + live state → deleted (purge enqueued): ${row.id}`);
  }
  // A failed resume may have run and written its disk before readiness failed.
  // An old archive key does not make that local disk disposable. Keep failed-start
  // so the heartbeat retains the jaildir and /start can cold-boot its kept disk.
}

// Retry-or-terminate handler for sandboxes stuck in state='restoring' after
// the host-side sandbox.restore_from_backup failed. Each failed host is
// appended to metadata.restoreFailedHosts; while that list is shorter than
// PT_RESTORE_MAX_ATTEMPTS (default 3), pick a different host and re-enqueue;
// once exhausted, flip to terminal failed-start so the row stops occupying
// scheduler capacity and surfaces clearly to the user.
export async function reconcileRestoringFailures(): Promise<void> {
  const maxAttempts = parseInt(process.env.PT_RESTORE_MAX_ATTEMPTS ?? '3');
  const rows = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, status, error_message
        FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL
         AND op = 'sandbox.restore_from_backup'
       ORDER BY sandbox_id, created_at DESC
    )
    SELECT s.id, s.org_id, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus, s.region, s.runtime,
           s.template_id, s.backup_s3_key, s.backup_volume_attachment_manifest,
           s.metadata, l.error_message
      FROM ${sandboxes} s
      JOIN latest l ON l.sandbox_id = s.id
     WHERE s.state = 'restoring'
       AND s.deleted_at IS NULL
       -- Region scope: the retarget UPDATE below is NOT state-guarded, so two
       -- regional reconcilers would both reschedule the same row onto two hosts
       -- (double restore). Scoping to the target host's region partitions it —
       -- the failover placed it in-region. Single-region → regionScope=true.
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
     LIMIT 50
  `);
  if (!(rows as any[]).length) return;

  const { recordHostEvent } = await import('./hostEvents');
  const { schedule } = await import('./scheduler');
  const { templates: tpl } = await import('./db/schema');

  for (const row of (rows as any[])) {
    const backupManifest = recoveryVolumeManifest(row.backup_volume_attachment_manifest);
    if (!backupManifest || backupManifest.some((entry) => entry.type === 'local')) {
      const reason = !backupManifest
        ? 'backup volume attachment manifest is corrupt'
        : 'Local Volume cannot be moved away from its original host during automatic restore retry';
      await db.transaction(async (tx) => {
        const ended = await tx.update(sandboxes).set({
          state: 'failed-start', stoppedAt: new Date(),
          errorMessage: `restore_from_backup stopped: ${reason}; backup kept for an explicit same-host recovery`,
        }).where(and(eq(sandboxes.id, row.id), eq(sandboxes.state, 'restoring'), eq(sandboxes.hostId, row.host_id)))
          .returning({ id: sandboxes.id });
        if (ended.length && row.host_id) {
          await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
        }
      });
      continue;
    }
    const md = (row.metadata ?? {}) as any;
    const failedHosts: string[] = Array.isArray(md.restoreFailedHosts) ? md.restoreFailedHosts : [];
    if (row.host_id && !failedHosts.includes(row.host_id)) failedHosts.push(row.host_id);
    const lastError = row.error_message ?? '(no error_message)';
    // `metadata || $jsonb` merges atomically in Postgres — preserves any
    // other fields a concurrent writer set on this row (tags, last_activity,
    // pool flags, etc.) while we overwrite only restoreFailedHosts. Read-
    // mutate-write would clobber those concurrent writes silently.
    const mdPatch = JSON.stringify({ restoreFailedHosts: failedHosts });

    if (failedHosts.length >= maxAttempts) {
      try {
        await db.transaction(async (tx) => {
          // NO deletedAt. Three hosts failing one restore is far more often one
          // bad S3 object / kernel / CAS condition than three independent
          // verdicts on the data — and the backup this failed to restore is
          // still sitting in S3, un-purged, which is the definition of "not
          // worthless". Marking releases the capacity; the tombstone was what
          // then 404'd /restore-from-backup and fed the 30-day S3 reaper, so the
          // operator's one remaining lever was removed by the failure itself.
          await tx.update(sandboxes).set({
            state: 'failed-start',
            errorMessage: `restore_from_backup exhausted ${failedHosts.length} hosts; last error: ${lastError}`
              + ' (backup KEPT in S3 — retry with POST /v1/sandboxes/:id/restore-from-backup)',
            stoppedAt: new Date(),
            metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
          }).where(eq(sandboxes.id, row.id));
          if (row.host_id) {
            await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
          }
        });
      } catch (e: any) {
        console.warn(`[reconciler] restore-terminal for ${row.id} failed: ${e?.message ?? e}`);
        continue;
      }
      recordHostEvent({
        hostId: row.host_id ?? 'unknown',
        sandboxId: row.id,
        kind: 'restore_failed_terminal',
        severity: 'error',
        message: `restore exhausted ${failedHosts.length} hosts`,
        context: { failedHosts, lastError },
      });
      continue;
    }

    // Pick a fresh host. Skip if none available; we'll try next cycle.
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(row.id, db);
    const sched = await schedule({
      cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
      // Re-place onto a host that can RUN this backend, not merely fit it.
      runtime: row.runtime,
      excludeHostIds: failedHosts,
      region: normalizeToPublicRegion(row.region) ?? undefined,   // stay in-region (region-local S3/volumes)
      minSecretPolicyV,
    });
    if (!sched) continue;
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) continue;
    const prevHostId = row.host_id;
    // Atomic: release old capacity, retarget the row, enqueue the new cmd.
    // If anything throws, the tx rolls back so we don't end up with split
    // bookkeeping (old host's capacity released but row still pointing at
    // it; or a pending cmd on a host the row no longer references).
    try {
      await db.transaction(async (tx) => {
        await lockJuicefsAttachmentOrgsForSandbox(tx, row.id);
        const [locked] = await tx.select({ state: sandboxes.state, hostId: sandboxes.hostId })
          .from(sandboxes).where(eq(sandboxes.id, row.id)).for('update');
        if (!locked || locked.state !== 'restoring' || locked.hostId !== prevHostId) {
          throw new Error('sandbox restore generation changed before retry admission');
        }
        const supersededAttachmentIds = await moveSharedVolumeAttachmentsToHost(tx, row.id, sched.hostId);
        await moveJuicefsVolumeAttachmentsToHost(tx, row.id, sched.hostId);
        const liveManifest = recoveryVolumeManifest(await sharedVolumeAttachmentManifest(tx, row.id));
        if (!liveManifest || !recoveryManifestsEqual(liveManifest, backupManifest)) {
          throw new Error('current Shared Volume attachment set differs from the backup manifest');
        }
        if (prevHostId) {
          await releaseCapacity(prevHostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
        }
        await tx.update(sandboxes).set({
          hostId: sched.hostId,
          vsockCid: sched.vsockCid,
          internalIp: null,
          errorMessage: null,
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
        }).where(eq(sandboxes.id, row.id));
        await enqueueHostCommand({
          hostId: sched.hostId,
          sandboxId: row.id,
          op: 'sandbox.restore_from_backup',
          payload: {
            sandboxId: row.id, s3Key: row.backup_s3_key, vsockCid: sched.vsockCid,
            cpu: row.cpu, ramMb: row.ram_mb, gpus: row.gpus ?? 0,
            kernelPath: (tplRow as any).kernelPath,
            volumeAttachmentManifest: backupManifest,
            volumeAttachmentsPreAdmitted: true,
            supersededAttachmentIds,
          },
        }, tx);
      });
      // POST-COMMIT WAKE: the enqueue above is inside the transaction, so
      // enqueueHostCommand stays silent (the row is invisible until COMMIT). Signal here.
      wakeHost(sched.hostId);
    } catch (e: any) {
      await releaseCapacity(sched.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      console.warn(`[reconciler] restore-retry for ${row.id} failed: ${e?.message ?? e}`);
      continue;
    }
    recordHostEvent({
      hostId: sched.hostId,
      sandboxId: row.id,
      kind: 'restore_retry',
      severity: 'warn',
      message: `restore failed on ${prevHostId} (attempt ${failedHosts.length}/${maxAttempts}); retrying on ${sched.hostId}`,
      context: { prevHostId, failedHosts, attempt: failedHosts.length, maxAttempts, lastError },
    });
  }
}

// NEVER-502 GUARD — auto-retry cold-boot create failures on a DIFFERENT host.
//
// A sandbox goes failed-start when the in-VM agent never answers over vsock
// within the boot timeout ("in-VM agent didn't respond within 30s"). That
// failure is almost always the HOST (a bad kernel, a vsock/KVM regression, a
// transient boot race) — NOT the sandbox: the identical template cold-boots
// fine on a healthy host. Left alone the row sits terminal-failed and comp
// polls it forever / the proxy 502s. This pass re-drives such a row onto a
// host that hasn't already failed it, up to PT_BOOT_MAX_ATTEMPTS (default 3).
// Each failed host is recorded in metadata.bootFailedHosts and excluded from
// the reschedule. After the budget is spent the row is left terminal (deleted_at
// set) with a clear error — fail-FAST, never an infinite provisioning.
//
// SAFETY — only retries genuine boot-liveness failures, never workload/data
// failures:
//   • ONLY cold-boot (op = sandbox.create). Restore/clone/fork have their own
//     failover; resize/start revert to 'stopped' with intact disk.
//   • ONLY when the error is the in-VM-agent boot timeout — a "template
//     materialize failed" / "rootfs missing" / "vsock CID in use" error is not
//     host-transient and retrying elsewhere just wastes a boot, so it stays
//     terminal.
//   • Never touches user-initiated deletes (deleted_at already set → excluded).
// Idempotent: re-drives to 'provisioning' + enqueues one fresh create per cycle;
// the per-sandbox latest-cmd JOIN means an in-flight retry is not re-picked.
// 'reflink capacity exhausted' joined this list on 2026-08-14 and it is the
// clearest member of it. The host-agent now REFUSES a spawn clone that cannot
// start within 60 s rather than queueing it for up to 21 minutes
// (reflinkMaxWait, hosts/host-agent/cmd/host-agent/buildio.go), and that refusal
// is a statement about the HOST's disk, not about this sandbox: the identical
// template clones in ~2 s on a host that is not saturated. Retrying is the whole
// point of failing fast, and the pass below excludes the host that refused, so
// the retry cannot land back on the saturated one.
const BOOT_RETRYABLE_RE = /in-VM agent didn'?t respond|vsock.*(unreachable|no such file)|ch api\.sock never|reflink capacity exhausted/i;
export async function reconcileFailedColdBoots(): Promise<void> {
  const maxAttempts = parseInt(process.env.PT_BOOT_MAX_ATTEMPTS ?? '3');
  if (maxAttempts <= 0) return;
  // Only rows whose LATEST creating cmd was a plain cold-boot create (not
  // restore/clone/fork) and is terminal, that are still failed-start and NOT
  // yet user-deleted-for-good (we set deleted_at ourselves only on exhaustion,
  // and we scan a bounded recent window so we never resurrect an old row).
  const rows = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, op, status, error_message
        FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL
         AND op IN ('sandbox.create','sandbox.restore_clone')
       ORDER BY sandbox_id, created_at DESC
    )
    SELECT s.id, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus, s.region, s.vsock_cid, s.runtime,
           s.template_id, s.env_vars, s.metadata, s.error_message,
           s.started_at, s.backup_s3_key, s.archive_s3_key, s.snap_refs_rootfs_key,
           l.op AS cmd_op, l.error_message AS cmd_error
      FROM ${sandboxes} s
      JOIN latest l ON l.sandbox_id = s.id
     WHERE s.state = 'failed-start'
       AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.op = 'sandbox.create'
       AND l.status IN ${TERMINAL_STATUS_SQL}
       AND s.stopped_at > NOW() - INTERVAL '10 minutes'
     LIMIT 50
  `);
  if (!(rows as any[]).length) return;

  const { recordHostEvent } = await import('./hostEvents');
  const { schedule } = await import('./scheduler');
  const { templates: tpl } = await import('./db/schema');

  for (const row of (rows as any[])) {
    const lastError = row.error_message ?? row.cmd_error ?? '';
    // Gate: only host-transient boot-liveness failures are retried elsewhere.
    if (!BOOT_RETRYABLE_RE.test(String(lastError))) continue;

    const md = (row.metadata ?? {}) as any;
    const failedHosts: string[] = Array.isArray(md.bootFailedHosts) ? md.bootFailedHosts : [];
    if (row.host_id && !failedHosts.includes(row.host_id)) failedHosts.push(row.host_id);
    const mdPatch = JSON.stringify({ bootFailedHosts: failedHosts });

    if (failedHosts.length >= maxAttempts) {
      // Budget spent — leave terminal. The tombstone here is what stops the
      // rescan, and it is only sound because this path is create-only: the row
      // never booted. Kept proof-gated anyway (bootFailedHosts is stamped either
      // way, so the row still stops being rescanned via the >= maxAttempts test)
      // — a box that HAS an artifact is a box whose cold boot is not the whole
      // story, and this is the one destructive verdict cheap enough to just not
      // make.
      // DESTROY(reconciler-coldboot-exhausted): gated on neverHeldData — the
      // tombstone is only stamped on a row with no backup, no archive, no snap
      // ref and no started_at.
      await db.update(sandboxes).set({
        errorMessage: `cold-boot exhausted ${failedHosts.length} host(s); last error: ${String(lastError).slice(0, 300)}`,
        ...(neverHeldData(row) ? { deletedAt: new Date() } : {}),
        metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
      }).where(and(eq(sandboxes.id, row.id), eq(sandboxes.state, 'failed-start'))).catch(() => {});
      recordHostEvent({
        hostId: row.host_id ?? 'unknown', sandboxId: row.id,
        kind: 'boot_failed_terminal', severity: 'error',
        message: `cold-boot exhausted ${failedHosts.length} host(s)`,
        context: { failedHosts, lastError: String(lastError).slice(0, 300) },
      });
      continue;
    }

    // Pick a host that hasn't already failed this boot.
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(row.id, db);
    const sched = await schedule({
      cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
      // Re-place onto a host that can RUN this backend, not merely fit it.
      runtime: row.runtime,
      excludeHostIds: failedHosts,
      region: normalizeToPublicRegion(row.region) ?? undefined,   // stay in-region (region-local S3/volumes)
      minSecretPolicyV,
    });
    if (!sched) continue; // no other host free this cycle — try again next cycle
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) continue;
    const prevHostId = row.host_id;
    try {
      await db.transaction(async (tx) => {
        // Flip state so a stale duplicate completion from the OLD host can't
        // win against the retry (the state WHERE guards the update).
        const moved = await tx.update(sandboxes).set({
          state: 'provisioning',
          hostId: sched.hostId,
          vsockCid: sched.vsockCid,
          internalIp: null,
          errorMessage: null,
          stoppedAt: null,
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
        }).where(and(eq(sandboxes.id, row.id), eq(sandboxes.state, 'failed-start'))).returning({ id: sandboxes.id });
        if (!moved.length) return; // someone else moved it — skip enqueue
        await enqueueHostCommand({
          hostId: sched.hostId,
          sandboxId: row.id,
          op: 'sandbox.create',
          payload: {
            sandboxId: row.id, cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
            vsockCid: sched.vsockCid,
            kernelPath: (tplRow as any).kernelPath, rootfsPath: (tplRow as any).rootfsPath,
            envVars: row.env_vars ?? {},
            templateId: (tplRow as any).id,
            manifestS3Key: (tplRow as any).manifestS3Key ?? undefined,
            totalSizeBytes: (tplRow as any).totalSizeBytes ?? undefined,
          },
        }, tx);
      });
      // POST-COMMIT WAKE: the enqueue above runs inside the transaction, so
      // enqueueHostCommand stays silent (row invisible until COMMIT). Signal here.
      wakeHost(sched.hostId);
    } catch (e: any) {
      console.warn(`[reconciler] boot-retry for ${row.id} failed: ${e?.message ?? e}`);
      continue;
    }
    recordHostEvent({
      hostId: sched.hostId, sandboxId: row.id,
      kind: 'boot_retry', severity: 'warn',
      message: `cold-boot failed on ${prevHostId} (attempt ${failedHosts.length}/${maxAttempts}); retrying on ${sched.hostId}`,
      context: { prevHostId, failedHosts, attempt: failedHosts.length, maxAttempts, lastError: String(lastError).slice(0, 200) },
    });
  }
}

// TEMPLATE-BUILD host-loss reaper (§1.55 in cycle()).
//
// THE BUG: a template.build_* host_command is enqueued to ONE specific host
// chosen by pickBuildHost/pickHealthyBuildHost (api/templates.ts) at request
// time. If that host crashes / goes state='lost' / is network-partitioned
// BEFORE it ever claims the command (picks it up via /commands/poll), the
// command sits status='pending' forever with sandbox_id NULL — and NOTHING
// else in this file reaps it:
//   - The two pending-command sweeps above (§3 "orphan host_commands" and
//     §3.2 "ghost host_commands") both require sandbox_id IS NOT NULL (they
//     JOIN/exist-check against the sandboxes table) — a build command's
//     sandbox_id is always NULL, so neither sweep's WHERE clause ever matches.
//   - §1.5 above (the sibling this function mirrors) only reschedules rows in
//     the sandboxes table, never host_commands.
//   - The §3.15 wedge-guard can only terminalize a template once its
//     UNDERLYING host_command has ALREADY gone terminal — a command stuck
//     'pending' (never claimed) never does, so the 45-min backstop never
//     fires either. Net effect: templates.state stays 'building' forever and
//     every caller polling GET /v1/templates spins forever waiting for a
//     build that will never start.
//
// THE FIX, mirroring §1.5's sandbox failover exactly:
//   - Gate strictly on hosts.state='lost' for > HOST_LOST_GRACE_MS (the SAME
//     module-level constant §1.5 uses — not a new, shorter timeout). A host
//     that's alive but briefly partitioned from the CP is never 'lost' this
//     early (state='lost' itself already carries its own 5-min no-heartbeat
//     grace, set at the top of cycle()), so a transient blip can never
//     false-kill a build that's legitimately still running. Total tolerance
//     before we act: 5 min (mark lost) + 10 min (this grace) = 15 min.
//   - PREFER RE-ENQUEUE over fail: pick a fresh, healthy host via
//     pickHealthyBuildHost (exported from api/templates.ts — the EXACT
//     selection query the HTTP build endpoints use, so there's no second,
//     driftable copy of that SQL) and re-submit the same op+payload there.
//     Because pickHealthyBuildHost requires state='ready' AND a heartbeat
//     fresh within 60s, it can never re-select the very host we're failing
//     over from (that host is, by construction, 'lost') — so no explicit
//     "exclude this host" bookkeeping is needed the way reconcileFailedColdBoots
//     needs one (a cold-boot failure doesn't imply the HOST is down, so that
//     retry loop must remember which hosts it already tried; a build-host-loss
//     retry's implicit "must be ready+fresh" filter already guarantees progress).
//   - templates.host_id is updated to the NEW host as part of the same
//     transaction as the re-enqueue. This matters: the rootfs is host-local
//     (v1, no shared storage — see the templates.hostId doc comment in
//     db/schema.ts), so the build literally cannot succeed on any host other
//     than the one that ends up owning the eventual rootfs.ext4, and once
//     ready that pin is what the scheduler uses to place sandboxes from this
//     template. Leaving it pointed at the dead host would let the retry
//     "succeed" on host B while every future spawn still tries to boot off
//     dead host A.
//   - Mark the template 'failed' (mirroring the ratification UPDATE in
//     hosts.ts /commands/complete, ~1362-1457, so it leaves 'building' the
//     same way a real host-reported failure would) whenever no healthy
//     build host is free THIS cycle, OR the retry budget below is exhausted —
//     the SAME outcome either way. This is deliberate, not an oversight: the
//     claim step above already unconditionally terminalizes the stuck
//     host_command (it must, to stay atomic under concurrent reconcilers —
//     see the claim comment), so once we reach here there is no live command
//     left for a LATER cycle's candidate SELECT to ever pick back up. A
//     "leave it pending and hope a host frees up next cycle" alternative
//     would need to skip the claim entirely when host-less, which reopens a
//     template that permanently has zero build capacity in its region to
//     spinning unclaimed forever with no operator-visible signal — worse
//     than failing fast. Net effect: PT_BUILD_HOST_LOSS_MAX_ATTEMPTS only
//     ever protects the "found a replacement host, and THAT host also later
//     goes lost" chain — a plain "no host was free the instant we looked"
//     always fails on the spot, budget or no budget. If that's ever not the
//     desired behavior, the fix is to defer the claim until after a host is
//     confirmed picked (or budget is confirmed exhausted), not to special-
//     case this branch.
//
// MAX_ATTEMPTS: hostCommandPolicy.ts deliberately sets template.build_* ops to
// maxAttempts:1 — "a build failure is reported explicitly; a silent re-enqueue
// would race a same-name rebuild against the still-running one's rootfs
// write" (see the comment there). That contract is about CONTENT failures (the
// build actually ran on its host and failed) and must stay intact — this
// reaper must NOT bump the stuck command's own attempts/max_attempts, because
// that would silently loosen the "content failures are terminal" guarantee for
// every future in_progress-visibility-timeout reap of a build op too (§3.1
// shares that same attempts column). Instead, exactly like
// reconcileFailedColdBoots's cross-host cold-boot retry, we mint a BRAND NEW
// host_command (new id, attempts=0) rather than resurrecting the old one, and
// track OUR OWN separate retry budget — PT_BUILD_HOST_LOSS_MAX_ATTEMPTS
// (default 2 additional tries beyond the original) — by counting how many
// template.build_* commands already exist for this templateId. This is a
// pure infrastructure retry (the host died before the build ever ran; zero
// content signal either way), so it's correct for it to have its own budget
// independent of, and never touching, the content-failure contract above.
// safeIntEnv (not Math.max(0, parseInt(...))): a garbage env value like "abc"
// parses to NaN, and Math.max(0, NaN) === NaN — a NaN retry budget silently
// disables the fence (attemptsSoFar < NaN is always false). Clamp to a sane
// bounded integer instead, defaulting to 2 additional tries.
export const BUILD_HOST_LOSS_EXTRA_ATTEMPTS = safeIntEnv('PT_BUILD_HOST_LOSS_MAX_ATTEMPTS', 2, { min: 0, max: 20 });

// Capacity-wait deadline (Phase-4 recovery state machine, 2026-07-23). When a
// build host is lost but the retry budget still has room AND no healthy
// replacement host is free THIS cycle, we do NOT fail the template on the spot
// and we do NOT consume a retry — we leave the command pending ("waiting for
// replacement") and re-evaluate next cycle, so a transiently-full region can
// recover a build the instant a host frees up. This bounds that wait: once the
// host has been unreachable for HOST_LOST_GRACE_MS + this, we give up and fail
// (so a permanently-capacity-starved region still surfaces the failure instead
// of polling forever). Separate from the retry budget on purpose — one bounds
// "how many host deaths we survive", this bounds "how long we wait for capacity".
export const BUILD_CAPACITY_WAIT_MS = safeIntEnv('PT_BUILD_CAPACITY_WAIT_MS', 20 * 60_000, { min: 60_000, max: 6 * 3600_000 });

// Exported for the integration test harness (reconciler.buildhostloss.int.test.ts),
// same rationale as reconcileStuckTransitions above.
export async function reconcileWedgedTemplateBuilds(): Promise<void> {
  // Candidates: a live (pending/in_progress) build command, targeting a
  // template that's still 'building', whose host has been 'lost' past the
  // shared grace period. sandbox_id IS NULL is characteristic of every
  // template.build_* op (never load-bearing here, but stated explicitly to
  // document why §3/§3.2's sandbox-joined sweeps can never reap these) and
  // guards against ever matching a sandbox-scoped command by accident.
  const rows = await db.execute(sql`
    SELECT hc.id AS cmd_id, hc.op, hc.payload, hc.host_id AS dead_host_id,
           t.id AS template_id, t.org_id, t.name AS template_name, t.region AS template_region,
           h.region AS dead_host_region,
           EXTRACT(EPOCH FROM (NOW() - h.last_heartbeat))::int AS host_dead_secs
      FROM ${hostCommands} hc
      JOIN ${hosts} h ON h.id = hc.host_id
      JOIN templates t ON t.id = hc.payload->>'templateId'
     WHERE hc.op IN ${BUILD_PRODUCING_OPS_SQL}
       AND hc.sandbox_id IS NULL
       -- STRICTLY PENDING ONLY (build-attempt fencing interim, 2026-07-23).
       -- A 'pending' command means the lost host NEVER claimed the build — there
       -- is provably no in-flight builder on it, so re-enqueueing a replacement
       -- can't create two concurrent builders racing the same mutable manifest
       -- key. An 'in_progress' command MIGHT still be building on a merely-
       -- partitioned (not truly dead) host; replaying it would let that host's
       -- later S3 PUT clobber the replacement's winning artifact. Until full
       -- per-attempt immutable-key fencing exists we do NOT replay in_progress
       -- work here — the §3.1 visibility-timeout reaper + §3.15 wedge-guard are
       -- the backstops for a genuinely-dead in_progress build.
       AND hc.status = 'pending'
       AND t.state = 'building'
       AND h.state = 'lost'
       AND ${regionScope(sql`h.region`)}
       AND h.last_heartbeat < NOW() - (${HOST_LOST_GRACE_MS / 1000} || ' seconds')::INTERVAL
     LIMIT 50
  `);
  if (!(rows as any[]).length) return;

  const { recordHostEvent } = await import('./hostEvents');
  const { pickHealthyBuildHost } = await import('./api/templates');

  for (const row of (rows as any[])) {
    const templateId = row.template_id as string;
    const deadHostId = row.dead_host_id as string;

    // Count every PRODUCING command ever enqueued for this template — the full
    // attempt history (this still-pending one included), no separate counter
    // column. maxTotal = 1 original + N host-loss retries. Exact op allow-list,
    // NOT `LIKE 'template.build_%'`: a template.build_cancel the user fired must
    // NOT be counted as a build ATTEMPT, or a single cancel would silently eat
    // one of the host-loss retries this budget promises. Counted BEFORE any claim
    // so the count is identical whether or not we terminalize this cycle.
    const maxTotal = 1 + BUILD_HOST_LOSS_EXTRA_ATTEMPTS;
    const attemptsSoFar = ((await db.execute(sql`
      SELECT count(*)::int AS n FROM ${hostCommands}
       WHERE op IN ${BUILD_PRODUCING_OPS_SQL} AND payload->>'templateId' = ${templateId}
    `)) as any[])[0].n as number;

    // A build that carried a private-repo credential (from-git `token`) must NOT
    // be silently auto-recovered by replaying that raw secret to a fresh host:
    // the token may already be rotated/stale, and copying it around multiplies
    // its exposure surface across command rows + hosts. We have no vault / short-
    // lived-token issuer wired here yet, so we fail CLOSED — terminalize with an
    // actionable error and never replay the secret (and scrub it from the
    // terminalized command's payload below). A public build has no secret.
    const carriedSecret = BUILD_SECRET_PAYLOAD_FIELDS.some((f) => {
      const v = (row.payload as Record<string, unknown> | null)?.[f];
      return typeof v === 'string' && v.length > 0;
    });

    // Region scope for the replacement pick (control-plane boundary). NEVER fall
    // back to an unscoped global pick for a null-region (legacy) template:
    // pickHealthyBuildHost(undefined) would select ANY ready host in ANY
    // datacenter, and the rootfs is host/region-local (no cross-region
    // replication — see templates.hostId doc). Pin the replacement to the SAME
    // region the lost build host was in (the candidate SELECT already region-
    // scoped h.region to this CP's datacenters).
    const replacementRegion = row.template_region ?? row.dead_host_region ?? undefined;
    const budgetLeft = attemptsSoFar < maxTotal;
    const host = budgetLeft && !carriedSecret
      ? await pickHealthyBuildHost(replacementRegion, deadHostId)
      : null;

    // The atomic claim: terminalize the stuck command, conditional on it STILL
    // being strictly 'pending' AND the host STILL being 'lost' right now. Two
    // TOCTOU guards close the window the candidate SELECT opened:
    //   (1) status = 'pending' — if the "lost" host actually came back and POLLED
    //       the command (pending → in_progress) since the SELECT, we affect 0 rows
    //       and leave its live build strictly alone. (We only ever recover
    //       strictly-pending commands — an in_progress build might still be
    //       running on a merely-partitioned host, and replaying it would let its
    //       later S3 PUT clobber the replacement's artifact. Full per-attempt
    //       immutable-key fencing is the eventual fix; until then we never race a
    //       possibly-live builder.)
    //   (2) host still 'lost' — if it re-heartbeated to ready/draining, don't
    //       terminalize a build it may be about to run.
    // Also scrubs secret payload fields so a repo token can't linger in durable
    // "terminal command history". Reused verbatim in both terminal paths below.
    const secretScrubSql = BUILD_SECRET_PAYLOAD_FIELDS.map((f) => sql` - ${f}`);
    const claimStuckCmd = (tx: typeof db) => tx.execute(sql`
      UPDATE ${hostCommands} hc
         SET status = 'failed', finished_at = NOW(),
             payload = payload${sql.join(secretScrubSql, sql``)},
             error_message = COALESCE(error_message || ' ', '') || '[reconcile: build host lost — no heartbeat for > ' || ${Math.round(HOST_LOST_GRACE_MS / 60_000)} || ' min before the build was claimed]'
       WHERE hc.id = ${row.cmd_id} AND hc.status = 'pending'
         AND EXISTS (SELECT 1 FROM ${hosts} h WHERE h.id = hc.host_id AND h.state = 'lost')
       RETURNING hc.id
    `);

    if (host) {
      // CRASH-RESUMABLE recovery: claim + host-pin move + replacement enqueue all
      // in ONE transaction. A crash mid-recovery rolls the whole thing back — the
      // old command stays 'pending', so the next cycle simply re-selects and
      // retries (no orphaned "terminalized old command, no replacement" corpse for
      // the §3.15 wedge-guard to fail). The claim is the atomic gate: concurrent
      // reconcilers race it, only one wins the strictly-pending UPDATE.
      let reenqueued = false;
      await db.transaction(async (tx) => {
        const claimed = await claimStuckCmd(tx as any);
        if (!(claimed as any[]).length) return; // lost the claim race / host recovered → no-op commit
        // templates is a GLOBAL table (db/ownership.ts) and cannot join this
        // regional transaction. The host-pin move goes through dbGlobal, gated
        // on state='building' as before. If the regional work after it fails,
        // the move stands and the old command stays pending; the next cycle
        // re-claims it and repeats the (idempotent) move before re-enqueueing.
        const moved = await dbGlobal.execute(sql`
          UPDATE templates SET host_id = ${host.id}
           WHERE id = ${templateId} AND state = 'building'
           RETURNING id
        `);
        if (!(moved as any[]).length) return; // template left 'building' concurrently — command stays claimed, no replacement needed
        // Defense-in-depth: strip any secret field from the copied payload so a
        // raw credential is never replayed to the replacement host (carriedSecret
        // already bars credentialed builds from reaching here — this keeps the
        // "no raw secret crosses to a replacement" invariant true unconditionally).
        const cleanPayload = { ...(row.payload as Record<string, unknown>) };
        for (const f of BUILD_SECRET_PAYLOAD_FIELDS) delete cleanPayload[f];
        await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: row.op as string, payload: cleanPayload }, tx);
        reenqueued = true;
      });
      if (!reenqueued) continue;
      // POST-COMMIT WAKE: the enqueue above runs inside the transaction, so
      // enqueueHostCommand stays silent (row invisible until COMMIT). Signal here.
      wakeHost(host.id);
      const attempt = attemptsSoFar + 1;
      recordHostEvent({
        hostId: host.id,
        kind: 'template_build_host_lost_retry',
        severity: 'warn',
        message: `template ${row.template_name} build host ${deadHostId} lost — re-enqueued on ${host.id} (attempt ${attempt}/${maxTotal})`,
        context: { templateId, orgId: row.org_id, prevHostId: deadHostId, op: row.op, attempt, maxTotal },
      });
      console.warn(`[reconciler] template ${templateId} (${row.template_name}) build host lost (${deadHostId}) → re-enqueued on ${host.id} (attempt ${attempt}/${maxTotal})`);
      continue;
    }

    // No replacement host was picked. Distinguish "wait for capacity" from "fail":
    const deadMs = (row.host_dead_secs as number) * 1000;
    const capacityWaitOver = deadMs > HOST_LOST_GRACE_MS + BUILD_CAPACITY_WAIT_MS;
    if (budgetLeft && !carriedSecret && !capacityWaitOver) {
      // WAITING FOR REPLACEMENT: retry budget remains and we're still inside the
      // capacity-wait deadline, we just had no free host THIS cycle. Do NOT claim
      // (leave the command 'pending' so the next cycle re-selects and retries the
      // instant a host frees up) and do NOT consume a retry (no new command minted;
      // attemptsSoFar is unchanged). A transiently-full region recovers cleanly.
      recordHostEvent({
        hostId: deadHostId,
        kind: 'template_build_waiting_for_replacement',
        severity: 'warn',
        message: `template ${row.template_name} build host ${deadHostId} lost — no healthy replacement free (attempt ${attemptsSoFar}/${maxTotal}); waiting for capacity`,
        context: { templateId, orgId: row.org_id, prevHostId: deadHostId, op: row.op, attemptsSoFar, maxTotal, hostDeadSecs: row.host_dead_secs },
        dedupeWithinMinutes: 10,
      });
      console.warn(`[reconciler] template ${templateId} (${row.template_name}) build host lost (${deadHostId}) — no replacement capacity, waiting (dead ${row.host_dead_secs}s)`);
      continue;
    }

    // TERMINAL: budget exhausted, or a credentialed build that can't be replayed,
    // or the capacity-wait deadline elapsed. Claim + fail the template atomically
    // so a caller polling GET /v1/templates stops spinning. Guarded on state=
    // 'building' (mirrors the /commands/complete ratification's state<>'deprecated').
    const reason = carriedSecret
      ? `build host ${deadHostId} lost and this build used a private-repo credential that cannot be safely replayed to a replacement host — resubmit the build to retry`
      : !budgetLeft
      ? `build host lost repeatedly (${attemptsSoFar} attempt(s), budget=${maxTotal}) — retry budget exhausted`
      : `build host ${deadHostId} lost and no healthy replacement host became available within the capacity-wait deadline`;
    let failed = false;
    await db.transaction(async (tx) => {
      const claimed = await claimStuckCmd(tx as any);
      if (!(claimed as any[]).length) return; // lost the claim race / host recovered → no-op commit
      // Global table, written through dbGlobal outside this regional
      // transaction: if the claim fails to commit afterwards, the template is
      // already failed and the next cycle's claim finds nothing left to fail.
      const failedTpl = await dbGlobal.execute(sql`
        UPDATE templates
           SET state = 'failed',
               build_logs = COALESCE(NULLIF(build_logs, ''), '')
                 || E'\n[reconcile] ' || ${reason} || E' — terminalized to failed so callers stop polling forever (see host_commands for the underlying command).'
         WHERE id = ${templateId} AND state = 'building'
        RETURNING id
      `);
      failed = (failedTpl as any[]).length > 0;
    });
    if (failed) {
      recordHostEvent({
        hostId: deadHostId,
        kind: 'template_build_host_lost',
        severity: 'error',
        message: `template ${row.template_name} build host lost — ${reason}`,
        context: { templateId, orgId: row.org_id, prevHostId: deadHostId, op: row.op, attemptsSoFar, maxTotal },
      });
      console.warn(`[reconciler] template ${templateId} (${row.template_name}) — ${reason} → failed`);
      try {
        const { fireWebhook } = await import('./webhookEmitter');
        if (row.org_id) fireWebhook(row.org_id, 'template.state_updated', {
          template_id: templateId, state: 'failed', reason: 'build_host_lost',
        });
      } catch {}
    }
  }
}

// Pool snapshot-builder rows where no host_command is still in flight AND
// this CP isn't actively building them. Two failure modes are caught:
//   (a) template.snapshot completed but the deleted-state stateUpdate was
//       lost — row sits at 'running' forever.
//   (b) Previous CP died mid-build (between sandbox.create completion and
//       template.snapshot enqueue) — no snapshot cmd ever exists; the
//       inflightBuilders set from the dead process is gone too, so the
//       new CP's reconciler safely sweeps.
// Active builds in *this* process are excluded via inflightBuilders so we
// don't race a healthy build during the microsecond gap between its two
// cmd enqueues.
async function reconcileSnapshotBuilderRows(): Promise<void> {
  const active = [...inflightBuilders];
  const activeArr = active.length ? `{${active.join(',')}}` : '{}';
  // DESTROY(reconciler-snapshot-builder): scoped to snapshotBuilder='true' — a
  // CP-owned scratch VM in the builder org, never a customer row.
  const flipped = await db.execute(sql`
    UPDATE ${sandboxes} s
       SET state = 'deleted', deleted_at = NOW(), stopped_at = NOW()
     WHERE s.metadata->>'snapshotBuilder' = 'true'
       AND s.state IN ('running', 'provisioning')
       AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND s.id <> ALL(${activeArr}::text[])
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} hc
          WHERE hc.sandbox_id = s.id
            AND hc.status IN ('pending', 'in_progress')
       )
    RETURNING s.id, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus
  `);
  for (const row of (flipped as any[])) {
    if (row.host_id) {
      await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      await enqueueHostCommand({
        destroys: 'reconciler-snapshot-builder',
        hostId: row.host_id, sandboxId: row.id,
        op: 'sandbox.delete', payload: { sandboxId: row.id },
      }).catch(() => {});
    }
  }
  if ((flipped as any[]).length) {
    console.log(`[reconciler] reaped ${(flipped as any[]).length} orphan snapshot-builder row(s)`);
  }
}

// STALL-DETECTION reaper (§3.16 in cycle()) — the "I2" fix (2026-07-23).
//
// THE GAP: build_last_output_at (schema.ts) is stamped on every POST to
// /internal/hosts/:id/build-logs (hosts.ts), which the host-agent's log
// streamer fires roughly every 1.5s WHILE it has new output to ship. Nothing
// in this file previously READ that column: a template stuck state='building'
// on a host that is itself perfectly alive (heartbeating fine) — but whose
// BUILD has gone silent (a host-agent goroutine wedged, or a child stuck in
// an uninterruptible syscall that not even the host's own 45-min active-
// ceiling SIGKILL can reap) — had no backstop short of:
//   - the §3.15 wedge-guard above, which only fires once the host_command has
//     ALREADY gone terminal — a command stuck 'in_progress' never does; or
//   - the build op's own 6000s (100 min) visibility_timeout (§3.1,
//     hostCommandPolicy.ts), deliberately set far above the host's own 90-min
//     wall ceiling so it never races a legitimately slow/paused build.
// Net effect: templates sat 'building' 10-40+ min with a fully-alive host and
// no operator signal short of that 100-min floor.
//
// THE FIX: read build_last_output_at. A live (pending/in_progress) build
// command, on a host that is NOT 'lost' (h.state <> 'lost' — the exact
// complement of a host-loss reaper gated on h.state='lost', e.g. the
// templates.build_* host-loss fix under review as PR #190; the two therefore
// partition on host state and can never both claim the same row), whose
// build_last_output_at has gone stale past PT_BUILD_STALL_TIMEOUT_MS (default
// 10 min) is failed — mirroring the real ratification shape (state='failed' +
// build_logs note, see hosts.ts /commands/complete and the /:id/cancel route)
// and, like /:id/cancel, best-effort-enqueuing template.build_cancel to the
// (still reachable) host so it actually SIGKILLs whatever's left of the
// wedged build instead of leaking a buildGate concurrency slot forever.
//
// FALSE-POSITIVE SAFETY (the entire point of this reaper existing — see
// buildHeartbeatInterval in hosts/host-agent/cmd/host-agent/buildio.go): a
// build that's legitimately SIGSTOP-paused for a co-resident guest boot
// (runBuildPauseWatcher) can sit with zero real output for minutes BY DESIGN.
// The host-agent's log streamer now heartbeats /build-logs (empty chunk) at
// least every ~30s REGARDLESS of pause state — that goroutine lives in the
// host-agent's OWN process, never the frozen build's process group, so it can
// never itself be SIGSTOPped. 30s heartbeats against a 10-min default
// threshold is a >>20x margin, so this reaper only ever fires on a build that
// has ACTUALLY stopped heartbeating; a paused-for-boot build is never
// touched. This is why the host-side heartbeat MUST ship together with (or
// before) this reaper — without it, every paused-for-boot build would
// eventually look stale here too and get killed mid-freeze.
//
// build_last_output_at IS NULL is deliberately EXCLUDED, never treated as
// stale: a template built by a host-agent binary that predates the heartbeat
// fix never gets the column populated at all (its build only ever POSTs when
// it has real output). Treating "no data yet" as "stalled" would false-kill
// every in-flight build on a not-yet-upgraded host during a rollout — this
// reaper is simply inert for those until the host-agent fleet catches up
// (the other backstops — §3.15, §3.1's 100-min visibility_timeout — still
// apply unchanged).
//
// Exported for the integration test harness (reconciler.buildstall.int.test.ts),
// same rationale as reconcileStuckTransitions above. safeIntEnv: a NaN threshold
// (garbage env) would make the `NOW() - (NaN || ' seconds')::INTERVAL` compare
// undefined — clamp to a sane bounded ms value.
export const PT_BUILD_STALL_TIMEOUT_MS = safeIntEnv('PT_BUILD_STALL_TIMEOUT_MS', 600_000, { min: 60_000, max: 6 * 3600_000 });

// Case (B) above: how long a build may go with NO heartbeat at all on a live
// host before it is considered abandoned. Deliberately 2x the wedged-child
// grace — losing the heartbeat is a stronger signal than losing output (the
// supervisor is gone, not just quiet), but a host-agent restart is a normal,
// frequent event (32 in 8 days on prod), so give a restart room to resume
// before declaring the build dead.
export const PT_BUILD_ABANDON_TIMEOUT_MS = safeIntEnv('PT_BUILD_ABANDON_TIMEOUT_MS', 1_200_000, { min: 120_000, max: 12 * 3600_000 });

// ENFORCEMENT GATE for the stall-detector (Phase-5 rollout control, 2026-07-23).
// The redesigned detector distinguishes PROGRESS (build_last_output_at — stamped
// only on defensible work: real output, cpu/io movement, or a legitimate paused-
// for-boot freeze) from LIVENESS (build_last_heartbeat_at — the supervisor is
// alive, stamped every heartbeat regardless). A build whose PROGRESS is stale
// while its supervisor is still LIVE (heartbeating) and the host is not 'lost' is
// a genuinely wedged child — NOT a healthy-but-quiet build masked by a chatty log
// goroutine (that goroutine now only advances LIVENESS, never PROGRESS).
//
// Rollout is old-agent-safe + kill-switched, per the spec's "deploy capable
// agents → observe-only → enable enforcement gradually":
//   (1) OLD-AGENT SAFETY (automatic, per-build) — via TIMESTAMP COUPLING, NOT a
//       capability signal. Enforcement fires only on (heartbeat FRESH + output
//       STALE). That combination is UNREACHABLE for an old agent, but NOT because
//       `build_last_heartbeat_at IS NOT NULL` gates it out: /build-logs (hosts.ts)
//       stamps build_last_heartbeat_at = NOW() on EVERY accepted POST, including
//       from an old agent shipping a real output chunk — so an old streaming agent
//       DOES populate that column, and `IS NOT NULL` is NOT an agent-capability
//       signal. What actually protects old agents is the coupling: build_last_
//       output_at is only ever stamped on a POST that ALSO stamps build_last_
//       heartbeat_at (hosts.ts sets output_at ⇐ NOW() only when heartbeat_at does
//       too), and an old agent NEVER posts progress=false (it only ships real
//       chunks, which always count as progress) — so for an old agent output_at
//       tracks heartbeat_at in lockstep and can never be the STALER of the two.
//       Only a NEW agent's bare heartbeat (empty chunk, progress=false) advances
//       heartbeat_at WITHOUT output_at, which is the sole way (fresh-heartbeat +
//       stale-output) becomes reachable. ⚠️ Do NOT "simplify" the freshness
//       conjunct away thinking IS-NOT-NULL is the real gate: it isn't, and dropping
//       the output_at≤heartbeat_at coupling reasoning would start false-killing
//       old-agent builds.
//   (2) KILL-SWITCH (global): PT_BUILD_STALL_ENFORCE forces OBSERVE-ONLY for the
//       whole fleet — the detector still fires + emits template_build_stall
//       _detected events so ops can validate the false-positive rate, but never
//       terminalizes. The observe-only rollout ships with PT_BUILD_STALL_ENFORCE=0
//       set explicitly; flip to 1 to enforce once observation looks clean.
//
// Read PER-CALL (not a load-time const) so ops can flip the kill-switch without a
// CP restart mid-rollout, and so tests can exercise observe-only vs enforce.
//
// FAIL-SAFE PARSE (safeBoolEnv, buildOps.ts): this is a KILL-SWITCH, so it must
// never fail toward the dangerous direction (enforcing = killing builds). The old
// `safeIntEnv(...,1,{min:0,max:1}) === 1` parsed any non-numeric value (`off`,
// `false`, `no`) to NaN → fell back to the default 1 → KEPT enforcing, so an
// operator typing `PT_BUILD_STALL_ENFORCE=off` to DISABLE enforcement silently
// kept killing builds. safeBoolEnv instead: unset → the historical default
// (enforce; the rollout sets =0 explicitly); any explicit-disable spelling
// (0/off/false/no/disabled) DISABLES; and — the safety property — a TYPO'd/
// unrecognized value fails toward OBSERVE-ONLY (false), never silently enforces.
export function stallEnforcementEnabled(): boolean {
  return safeBoolEnv('PT_BUILD_STALL_ENFORCE', true, false);
}

export async function reconcileStalledTemplateBuilds(): Promise<void> {
  // Candidates: template still 'building', a live PRODUCING host_command whose
  // host is provably alive (not 'lost'), whose PROGRESS (build_last_output_at)
  // is stale past the threshold WHILE its supervisor is still LIVE
  // (build_last_heartbeat_at fresh) — i.e. a wedged child, not a dead host.
  // hc.host_id (not t.host_id, which is NULL for build_from_image until
  // ratification) is the authoritative "who's running this build".
  //
  // Op allow-list (buildOps.ts), NOT `LIKE 'template.build_%'`: a
  // template.build_cancel must never be treated as a stalled build to kill.
  //
  // The heartbeat conjuncts are LIVENESS + the old-agent safety property — NOT a
  // capability gate. build_last_heartbeat_at IS NOT NULL only excludes a build
  // that never streamed at all (no /build-logs POST ever); a streaming old agent
  // DOES populate it (hosts.ts stamps it on every accepted POST). What keeps this
  // from false-killing an old agent is the TIMESTAMP COUPLING invariant: output_at
  // is only ever stamped alongside heartbeat_at, and an old agent never posts
  // progress=false, so its output_at can never be staler than its heartbeat_at —
  // making the (heartbeat FRESH + output STALE) firing condition below structurally
  // unreachable for it. The heartbeat FRESHNESS conjunct (within the stall window)
  // proves the supervisor is alive right now, so a stale PROGRESS timestamp means
  // the CHILD wedged (the whole point), not that the host died (§1.55 host-loss
  // path). Both timestamps stale ⇒ the whole agent went quiet ⇒ leave it to
  // host-loss / §3.1. Do NOT drop either heartbeat conjunct without preserving the
  // output_at≤heartbeat_at coupling reasoning — see the ENFORCEMENT GATE note above.
  const rows = await db.execute(sql`
    SELECT t.id AS template_id, t.org_id, t.name AS template_name,
           hc.id AS cmd_id, hc.host_id AS host_id,
           EXTRACT(EPOCH FROM (NOW() - t.build_last_output_at))::int    AS progress_age_s,
           EXTRACT(EPOCH FROM (NOW() - t.build_last_heartbeat_at))::int AS heartbeat_age_s
      FROM templates t
      JOIN ${hostCommands} hc
        ON hc.payload->>'templateId' = t.id
       AND hc.op IN ${BUILD_PRODUCING_OPS_SQL}
       AND hc.status IN ('pending', 'in_progress')
      JOIN ${hosts} h ON h.id = hc.host_id
     WHERE t.state = 'building'
       AND h.state <> 'lost'
       AND t.build_last_output_at IS NOT NULL
       AND t.build_last_heartbeat_at IS NOT NULL
       AND (
         -- (A) WEDGED CHILD, LIVE SUPERVISOR. The agent is still heartbeating
         -- for this build but the build itself has produced nothing: a hung
         -- fetch, a runaway RUN. The original case.
         (    t.build_last_heartbeat_at > NOW() - (${PT_BUILD_STALL_TIMEOUT_MS / 1000} || ' seconds')::INTERVAL
          AND t.build_last_output_at    < NOW() - (${PT_BUILD_STALL_TIMEOUT_MS / 1000} || ' seconds')::INTERVAL)
         -- (B) SUPERVISOR GONE, HOST ALIVE. The heartbeat itself stopped while
         -- the host kept running — a host-agent restart (deploy, roll, crash)
         -- killed the goroutine supervising this build. Case (A) skips it
         -- because the heartbeat is not fresh; the host-loss reaper skips it
         -- because the host is not lost. Nothing owned it, so a template sat in
         -- 'building' indefinitely (measured 2026-07-29: 84 min and climbing,
         -- and the matching host-side podman orphans were 4.0-6.3 DAYS old).
         -- A longer grace than (A) so a brief restart blip cannot terminalize a
         -- build that was about to resume reporting.
         OR   t.build_last_heartbeat_at < NOW() - (${PT_BUILD_ABANDON_TIMEOUT_MS / 1000} || ' seconds')::INTERVAL
       )
       AND ${regionScope(sql`h.region`)}
     LIMIT 50
  `);
  if (!(rows as any[]).length) return;

  const { recordHostEvent } = await import('./hostEvents');
  const graceMin = Math.round(PT_BUILD_STALL_TIMEOUT_MS / 60_000);

  for (const row of (rows as any[])) {
    // OBSERVE-ONLY (rollout gate): enforcement globally disabled → detect + emit
    // a distinct event so ops can validate the false-positive rate, but NEVER
    // terminalize. build registered/heartbeat/progress ages are all in-context.
    if (!stallEnforcementEnabled()) {
      recordHostEvent({
        hostId: row.host_id,
        kind: 'template_build_stall_detected',
        severity: 'warn',
        message: `template ${row.template_name} PROGRESS stale ${row.progress_age_s}s (supervisor alive, heartbeat ${row.heartbeat_age_s}s) — would stall-fail, but enforcement is OFF (observe-only)`,
        context: { templateId: row.template_id, orgId: row.org_id, name: row.template_name, progressAgeS: row.progress_age_s, heartbeatAgeS: row.heartbeat_age_s, enforced: false },
        dedupeWithinMinutes: 60,
      });
      console.warn(`[reconciler] template ${row.template_id} (${row.template_name}) stall DETECTED (observe-only, enforcement off): progress ${row.progress_age_s}s stale, heartbeat ${row.heartbeat_age_s}s`);
      continue;
    }

    // Atomically CLAIM the stuck command — same idiom as every other reaper
    // in this file (§3, §3.1, §3.15): a concurrent reconciler tick, or a
    // genuine last-second completion racing in from the host, only one of us
    // can win this UPDATE. A lost race just `continue`s (idempotent).
    const claimed = await db.execute(sql`
      UPDATE ${hostCommands}
         SET status = 'failed', finished_at = NOW(),
             error_message = COALESCE(error_message || ' ', '') || '[reconcile: build produced no output for > ' || ${graceMin} || ' min on a live host — stalled/wedged build]'
       WHERE id = ${row.cmd_id} AND status IN ('pending', 'in_progress')
       RETURNING id
    `);
    if (!(claimed as any[]).length) continue;

    // Terminalize the template — mirrors the real /commands/complete
    // ratification (state='failed' + build_logs) and the /:id/cancel route's
    // own flip, so a caller polling GET /v1/templates sees the exact same
    // shape of failure it would from a host-reported build error. Guard on
    // state='building' so a template that raced to ready/failed/deprecated
    // via some other path in the meantime is never clobbered.
    const failedTpl = await dbGlobal.execute(sql`
      UPDATE templates
         SET state = 'failed',
             build_logs = COALESCE(NULLIF(build_logs, ''), '')
               || E'\n[reconcile] build produced no output for > ' || ${graceMin} || E' min while the host stayed live — terminalized as a stalled/wedged build (see host_commands for the underlying command).'
       WHERE id = ${row.template_id} AND state = 'building'
      RETURNING id
    `);
    // Already left 'building' concurrently (e.g. a genuine late completion won
    // the claim race a beat before us — impossible per the guard above — or a
    // mid-build delete/cancel) — the command is still correctly terminalized
    // either way; nothing further to do for this row.
    if (!(failedTpl as any[]).length) continue;

    // Best-effort: tell the (still-alive, still-reachable) host to SIGKILL
    // whatever's left of the wedged build process group — same as a
    // user-initiated /:id/cancel — so the host's buildGate concurrency slot
    // isn't leaked forever. A dead-letter cancel (the build actually finished,
    // or the host went away in the meantime) is a harmless no-op host-side.
    try {
      await enqueueHostCommand({
        hostId: row.host_id, sandboxId: null,
        op: 'template.build_cancel',
        payload: { templateId: row.template_id },
      });
    } catch (e: any) {
      console.warn(`[reconciler] template ${row.template_id} stall-cancel enqueue failed: ${e?.message ?? e}`);
    }
    recordHostEvent({
      hostId: row.host_id,
      kind: 'template_build_stalled',
      severity: 'error',
      message: `template ${row.template_name} build produced no output for > ${graceMin} min on a live host — terminalized to failed`,
      context: { templateId: row.template_id, orgId: row.org_id, name: row.template_name },
      dedupeWithinMinutes: 60,
    });
    console.warn(`[reconciler] template ${row.template_id} (${row.template_name}) build stalled (no output > ${graceMin} min, host ${row.host_id} live) → failed`);
    try {
      const { fireWebhook } = await import('./webhookEmitter');
      if (row.org_id) fireWebhook(row.org_id, 'template.state_updated', {
        template_id: row.template_id, state: 'failed', reason: 'build_stalled',
      });
    } catch {}
  }
}

/**
 * A sandbox whose stop-snapshot is gone, but whose S3 backup is intact.
 *
 * THE FAILURE (prod 2026-08-09, two customer sandboxes bricked):
 *
 *   [failed_start] read stop-meta: open …/stop-snap/stop-meta.json:
 *   no such file or directory
 *
 * pauseAndSave has two paths that tear the VM down and report the stop as
 * SUCCESSFUL while knowingly leaving no snapshot — `pause` failing on a wedged
 * VMM (pause.go:427) and snapshot-then-resume both failing (pause.go:443). Both
 * `return nil`, so the CP records 'stopped', and every /start from then on
 * hard-fails. The comment there calls it failing "cleanly"; for the customer it
 * is a sandbox that can never start again.
 *
 * The stop-snap CANNOT simply be preserved across a failed stop. It holds the
 * guest's RAM, and the disk keeps advancing after it — resuming an old snapshot
 * against a newer rootfs restores pre-stop memory over post-stop disk, the same
 * corruption class postSnapRefsCleared() exists to prevent. Deleting it up front
 * is deliberate and correct. So recovery has to come from the BACKUP, which is
 * disk-consistent by construction.
 *
 * THE GATE IS THE WHOLE POINT. A backup is a point in time; restoring one
 * silently discards everything the user did since. Measured on the two real
 * sandboxes this was written for:
 *
 *   sbx_01KZKG767…  interval 60m, last backup 4h16m before the failure
 *   sbx_01KZKTH94…  interval 60m, last backup 1h22m before the failure
 *
 * Restoring the first unprompted would have destroyed four hours of work. So we
 * restore only inside the same freshness window §1.5 uses, and otherwise leave
 * the sandbox failed with an error that states the trade-off in plain terms and
 * lets a human decide. Doing nothing is recoverable; a silent rollback is not.
 */
export async function restoreLostStopSnap(): Promise<void> {
  const STALE_MULTIPLIER = parseFloat(process.env.PT_BACKUP_STALE_MULTIPLIER ?? '1.5');
  const rows = await db.execute(sql`
    SELECT s.id, s.org_id, s.host_id, s.template_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus, s.runtime,
           s.region, s.backup_s3_key, s.backup_volume_attachment_manifest,
           s.last_backup_at, s.backup_interval_min, s.snap_refs_generation
      FROM ${sandboxes} s
     WHERE s.state = 'failed-start'
       AND s.deleted_at IS NULL
       AND s.backup_s3_key IS NOT NULL
       -- Anchored on the host-agent's own wording. Narrow on purpose: this
       -- restores from a backup, so it must never fire on a failure it does not
       -- specifically understand.
       -- SECOND ANCHOR, AND THE REASON IT EXISTS. The freshness gate below
       -- REWRITES error_message when it declines a sandbox as too stale, and the
       -- replacement does not contain 'stop-meta'. So a row this sweep refused
       -- once fell out of its own SELECT permanently: a fresher backup landing a
       -- minute later changed nothing, because the candidate could never be seen
       -- again. One-way, silent, and it hid the population from anyone counting
       -- on the 'stop-meta' substring — prod 2026-09-23 read 3 stranded by that
       -- count and 9 in reality, the other 6 each holding a usable backup.
       --
       -- 'A backup exists but is' is the stale-refusal's own phrase and matches
       -- only it. The Local-Volume refusal is deliberately NOT matched: it says
       -- "use explicit same-host recovery" because a host-pinned volume cannot
       -- follow the sandbox to a fresh host, so re-sweeping it would retry
       -- something that can never work.
       AND (s.error_message LIKE '%stop-meta%'
            OR s.error_message LIKE '%A backup exists but is%')
       AND ${regionScope(sql`s.region`)}
     LIMIT 20
  `);
  if (!(rows as any[]).length) return;

  const { schedule } = await import('./scheduler');
  const { templates: tpl } = await import('./db/schema');
  const { recordHostEvent } = await import('./hostEvents');

  for (const row of (rows as any[])) {
    const sbxId = row.id as string;
    const backupManifest = recoveryVolumeManifest(row.backup_volume_attachment_manifest);
    if (!backupManifest) {
      console.warn(`[reconciler] lost stop-snap ${sbxId}: corrupt volume attachment manifest — refusing automatic restore`);
      continue;
    }
    if (backupManifest.some((entry) => entry.type === 'local')) {
      await db.update(sandboxes).set({
        errorMessage: 'stop snapshot was lost; automatic backup restore was not attempted because a Local Volume is host-pinned. Use explicit same-host recovery.',
      }).where(and(eq(sandboxes.id, sbxId), eq(sandboxes.state, 'failed-start')));
      continue;
    }
    const intervalMin = Number(row.backup_interval_min ?? 0);
    const lastBackup = row.last_backup_at ? new Date(row.last_backup_at).getTime() : 0;
    const ageMs = Date.now() - lastBackup;

    // Freshness gate. A one-shot backup (interval 0) has no staleness concept —
    // it was taken once, deliberately — so it is never auto-restored either: the
    // user chose when that point in time was, and only they know if it is still
    // the right one.
    const restorable = intervalMin > 0 && lastBackup > 0 &&
      ageMs <= intervalMin * 60_000 * STALE_MULTIPLIER;
    if (!restorable) {
      const age = lastBackup ? `${Math.floor(ageMs / 60_000)} min old` : 'never taken';
      await db.update(sandboxes).set({
        errorMessage:
          `stop snapshot was lost (the stop could not snapshot this VM), so this sandbox cannot resume ` +
          `where it left off. A backup exists but is ${age} — restoring it would discard everything since. ` +
          `Not done automatically: restore explicitly if that trade-off is acceptable.`,
      }).where(and(eq(sandboxes.id, sbxId), eq(sandboxes.state, 'failed-start')));
      console.warn(`[reconciler] lost stop-snap ${sbxId}: backup ${age} — refusing to auto-restore`);
      continue;
    }

    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(sbxId, db);
    const sched = await schedule({
      cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
      // Re-place onto a host that can RUN this backend, not merely fit it.
      runtime: row.runtime,
      region: normalizeToPublicRegion(row.region) ?? undefined,
      minSecretPolicyV,
    });
    if (!sched) {
      console.warn(`[reconciler] lost stop-snap ${sbxId}: no capacity — will retry`);
      continue;
    }
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) {
      console.warn(`[reconciler] lost stop-snap ${sbxId}: template ${row.template_id} missing — skipping`);
      continue;
    }
    let claimed = false;
    try {
      await db.transaction(async (tx) => {
        await lockJuicefsAttachmentOrgsForSandbox(tx, sbxId);
        const [locked] = await tx.select({ state: sandboxes.state, hostId: sandboxes.hostId })
          .from(sandboxes).where(and(eq(sandboxes.id, sbxId), sql`${sandboxes.deletedAt} IS NULL`)).for('update');
        if (!locked || locked.state !== 'failed-start') return;
        const supersededAttachmentIds = await moveSharedVolumeAttachmentsToHost(tx, sbxId, sched.hostId);
        await moveJuicefsVolumeAttachmentsToHost(tx, sbxId, sched.hostId);
        const liveManifest = recoveryVolumeManifest(await sharedVolumeAttachmentManifest(tx, sbxId));
        if (!liveManifest || !recoveryManifestsEqual(liveManifest, backupManifest)) {
          throw new Error('current Shared Volume attachment set differs from the backup manifest');
        }
        if (locked.hostId) {
          await releaseCapacity(locked.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
        }
        await tx.update(sandboxes).set({
          state: 'restoring', errorMessage: null, prevHostId: locked.hostId,
          hostId: sched.hostId, vsockCid: sched.vsockCid, internalIp: null,
        }).where(eq(sandboxes.id, sbxId));
        await enqueueHostCommand({
          hostId: sched.hostId, sandboxId: sbxId, op: 'sandbox.restore_from_backup',
          payload: {
            sandboxId: sbxId, s3Key: row.backup_s3_key, vsockCid: sched.vsockCid,
            cpu: row.cpu, ramMb: row.ram_mb, gpus: row.gpus ?? 0,
            kernelPath: (tplRow as any).kernelPath,
            volumeAttachmentManifest: backupManifest,
            volumeAttachmentsPreAdmitted: true,
            supersededAttachmentIds,
          },
        }, tx);
        claimed = true;
      });
    } catch (error: any) {
      await releaseCapacity(sched.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      console.warn(`[reconciler] lost stop-snap ${sbxId}: attachment admission failed — ${error?.message ?? error}`);
      continue;
    }
    if (!claimed) {
      await releaseCapacity(sched.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      continue;
    }
    wakeHost(sched.hostId);
    recordHostEvent({
      hostId: sched.hostId, sandboxId: sbxId, kind: 'restore_retry', severity: 'warn',
      message: `stop snapshot was lost; restored from a ${Math.floor(ageMs / 60_000)}-min-old backup`,
      context: {
        previousHost: row.host_id,
        backupAgeMin: Math.floor(ageMs / 60_000),
        failedSnapshotGeneration: row.snap_refs_generation ?? null,
      },
    });
    console.log(`[reconciler] lost stop-snap ${sbxId}: restoring from backup (${Math.floor(ageMs / 60_000)} min old, failed snapshot generation=${row.snap_refs_generation ?? 'unknown'})`);
  }
}


// §1.5 Host-loss auto-failover, extracted from cycle() so the settlement it
// now performs can be driven directly by a test. Behaviour is unchanged: the
// cycle calls it in the same place, and everything it touches was already
// module scope.
export async function reconcileLostHostSandboxes(sandboxId?: string): Promise<void> {
  // `sandboxId` is optional and defaults to fleet-wide: production (cycle(), §1.5)
  // calls it with no argument and behaves exactly as before. It exists for the
  // same reason selectStuckTransitionRows() takes one — every branch below
  // settles an interval, i.e. WRITES BILLING ROWS, so an integration test that
  // drives this pass unscoped bills every lost-host sandbox in the database,
  // including other tenants'. The region predicate is not a scope: it is
  // satisfied by any row in the CP's own region, which is where a shared dev
  // database's foreign fixtures live too.
  const onlySandbox = sandboxId ? sql`AND s.id = ${sandboxId}` : sql``;
  // 1.5) Host-loss auto-failover. When a host has been state='lost' (i.e.
  // 5 min no heartbeat) for > HOST_LOST_GRACE_MS, the sandboxes on it can't
  // be recovered locally. Two paths:
  //   (a) backup_s3_key NOT NULL → schedule onto a fresh host, queue
  //       sandbox.restore_from_backup, flip state='restoring'. The user
  //       sees a brief blip but their data survives (up to the last
  //       sandbox.backup which is up to backup_interval_min stale).
  //   (b) no backup → flip to failed-start with a clear error message so
  //       the user/SDK can react. Release capacity. Detach volumes (the
  //       volume-stranded sweep further down handles the volume side).
  // Pool VMs are skipped — losing a warm-pool VM is fine, the pool refills.
  // HOST_LOST_GRACE_MS (10 min, module-level const above) is intentionally
  // longer than the 5 min "mark host lost" threshold so a brief network blip
  // doesn't trigger a destructive failover.
  // Refuse to restore from a backup older than this multiplier × the
  // sandbox's configured backup_interval_min. A stale backup means the
  // user's last N minutes of state are lost, AND the restore quietly
  // succeeds — that's silent data corruption. Default 1.5 = restore is
  // OK up to half-an-interval past schedule (covers normal queue latency
  // and one missed cycle); past that we flip to failed-start with a clear
  // message so the user/SDK can react.
  const BACKUP_STALE_MULTIPLIER = parseFloat(process.env.PT_BACKUP_STALE_MULTIPLIER ?? '1.5');
  const lostSbx = await db.execute(sql`
    SELECT s.id, s.host_id, s.template_id, s.cpu, s.ram_mb, s.disk_gb,
           -- created_by: billing attribution for the residual flush each branch
           -- below now performs. Without it the per-user accumulators would be
           -- blank for every host-loss settlement.
           s.gpus, s.region, s.org_id, s.created_by, s.backup_s3_key, s.vsock_cid,
           s.last_backup_at, s.backup_interval_min, s.backup_volume_attachment_manifest,
           -- Which backend to re-place onto. schedule() gates the host on it.
           s.runtime
      FROM ${sandboxes} s
      JOIN hosts h ON h.id = s.host_id
     WHERE s.state IN ('running', 'starting', 'resuming')
       AND s.deleted_at IS NULL
       AND s.org_id <> ${BUILDER_ORG_ID}
       AND h.state = 'lost'
       AND ${regionScope(sql`h.region`)}
       AND h.last_heartbeat < NOW() - (${HOST_LOST_GRACE_MS / 1000} || ' seconds')::INTERVAL
       ${onlySandbox}
     LIMIT 50
  `);
  for (const row of (lostSbx as any[])) {
    const sbxId = row.id as string;
    const hasBackup = !!row.backup_s3_key;
    // THE METER STOPS HERE, ON EVERY BRANCH BELOW.
    //
    // A lost host's sandboxes were still in a compute state when this pass found
    // them, and no branch settled anything. With a backup the row went to
    // 'restoring' and the residual — the whole silent window plus the 10 min
    // grace, at RUNNING rates — was then dropped when the restore re-anchored
    // it. Without one the row went to 'failed-start' with no stopped_at stamped
    // at all, so a later DELETE computed endAt = new Date(0) and billed nothing
    // whatsoever, not even the storage that rootfs is still occupying.
    //
    // OPEN PRODUCT QUESTION, deliberately not answered here: whether the silent
    // window (last heartbeat -> detection) is billable at all. This settles at
    // the DETECTION instant, which is the conservative plumbing choice — it
    // stops the bleeding and stops a dead box billing indefinitely — but it does
    // charge for minutes in which the guest may already have been gone. The
    // alternative anchor is h.last_heartbeat. Changing endAt to the heartbeat
    // would REDUCE what customers pay; nothing here should ever raise it. Pick
    // one when product decides, and change only this instant.
    const lostAt = new Date();
    const backupManifest = hasBackup
      ? recoveryVolumeManifest(row.backup_volume_attachment_manifest)
      : [];
    // A host heartbeat going silent is not a source power or storage fence. A
    // partitioned source VM can continue writing a JuiceFS RW export while a
    // replacement guest starts elsewhere.  Until a provider/power fence is
    // persisted, automatic host-loss recovery deliberately leaves such
    // sandboxes stopped and operator-visible rather than risking split-brain.
    const heartbeatOnlyJuicefsRw = !!backupManifest
      && backupManifest.some((entry) => entry.driver === 'juicefs' && entry.mode === 'rw');
    if (hasBackup && (!backupManifest || backupManifest.some((entry) => entry.type === 'local') || heartbeatOnlyJuicefsRw)) {
      const reason = !backupManifest
        ? 'backup volume attachment manifest is missing or corrupt'
        : heartbeatOnlyJuicefsRw
          ? 'a live JuiceFS RW attachment has no source power/storage fence; automatic host-loss recovery is unsafe'
          : 'a Local Volume is host-pinned and cannot be moved to a replacement host';
      const upd = await db.execute(sql`
        WITH prev AS (SELECT state FROM ${sandboxes} WHERE id = ${sbxId})
        UPDATE ${sandboxes}
           SET state = 'failed-start', stopped_at = NOW(),
               error_message = ${`automatic host-loss restore refused: ${reason}; original host disk and backup kept for explicit recovery`}
         WHERE id = ${sbxId}
           AND host_id = ${row.host_id}
           AND state IN ('running', 'starting', 'resuming')
           AND deleted_at IS NULL
         RETURNING id, stopped_at, (SELECT state FROM prev) AS prev_state
      `);
      const refused = (upd as any[])[0];
      if (refused) {
        await settleTransition({
          id: sbxId, orgId: row.org_id, userId: row.created_by ?? null,
          cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb,
          endAt: new Date(refused.stopped_at),
          computeUntil: isComputeState(refused.prev_state),
          label: 'host-loss (restore refused)',
        });
        await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        console.warn(`[reconciler] auto-failover ${sbxId}: ${reason} — refusing automatic re-placement`);
      }
      continue;
    }
    // Staleness gate: only fires when the sandbox is configured for periodic
    // backups (backup_interval_min > 0). One-shot backups (interval = 0, set
    // explicitly by the user) don't have a "staleness" concept — they were
    // taken once on purpose. last_backup_at is only written when the host-
    // agent reports the backup completed (hosts.ts:767), so it's a true
    // "last-good" timestamp rather than "last attempted".
    if (hasBackup && row.backup_interval_min && row.backup_interval_min > 0) {
      const intervalMs = (row.backup_interval_min as number) * 60_000;
      const lastBackup = row.last_backup_at ? new Date(row.last_backup_at as any).getTime() : 0;
      const ageMs = Date.now() - lastBackup;
      if (lastBackup === 0 || ageMs > intervalMs * BACKUP_STALE_MULTIPLIER) {
        // Re-check last_backup_at INSIDE the UPDATE so a concurrent
        // sandbox.backup completion (which writes last_backup_at = NOW())
        // can't be clobbered by this stale read. If a backup landed between
        // our SELECT and this UPDATE, the AND last_backup_at filter fails
        // and the row is left alone — the next cycle will see fresh data
        // and take the regular failover path.
        //
        // NO deleted_at — the same correction #606 made to the sibling branch
        // below, which this one was missed by. "The backup is stale" is a fact
        // about S3, not about the host: the rootfs is sitting on the unreachable
        // machine, intact, and a stale backup is strictly MORE data than none.
        // Tombstoning it deleted both copies the moment the host came back.
        const upd = await db.execute(sql`
          WITH prev AS (SELECT state FROM ${sandboxes} WHERE id = ${sbxId})
          UPDATE ${sandboxes}
             SET state = 'failed-start',
                 error_message = ${`backup too stale to restore (last completed ${lastBackup ? Math.floor(ageMs / 60_000) + ' min ago' : 'never'}, interval=${row.backup_interval_min} min) — disk left INTACT on that host, backup still in S3`},
                 stopped_at = NOW()
           WHERE id = ${sbxId}
             AND state IN ('running', 'starting', 'resuming')
             AND deleted_at IS NULL
             AND (
               last_backup_at IS NULL
               OR last_backup_at < NOW() - (${(intervalMs * BACKUP_STALE_MULTIPLIER) / 1000} || ' seconds')::INTERVAL
             )
           RETURNING id, stopped_at, (SELECT state FROM prev) AS prev_state
        `);
        const stale = (upd as any[])[0];
        if (!stale) continue; // concurrent backup landed; let next cycle decide
        await settleTransition({
          id: sbxId, orgId: row.org_id, userId: row.created_by ?? null,
          cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb,
          endAt: new Date(stale.stopped_at),
          computeUntil: isComputeState(stale.prev_state),
          label: 'host-loss (stale backup)',
        });
        await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        const { recordHostEvent } = await import('./hostEvents');
        recordHostEvent({
          hostId: row.host_id,
          sandboxId: sbxId,
          kind: 'restore_stale_backup',
          severity: 'error',
          message: `refused failover: backup ${lastBackup ? Math.floor(ageMs / 60_000) + ' min stale' : 'never completed'}`,
          context: { ageMs, intervalMin: row.backup_interval_min, lastBackupAt: row.last_backup_at },
        });
        console.log(`[reconciler] auto-failover ${sbxId}: backup too stale (${Math.floor(ageMs / 60_000)} min, interval ${row.backup_interval_min} min) — flipped to failed-start`);
        continue;
      }
    }
    if (hasBackup) {
      // Try to schedule onto a fresh host (NOT the lost one). Skip if no
      // capacity — we'll try again next cycle.
      const { schedule } = await import('./scheduler');
      const minSecretPolicyV = await requiredSecretPolicyVForSandbox(sbxId, db);
      const sched = await schedule({
        cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
        // Re-place onto a host that can RUN this backend, not merely fit it.
        runtime: row.runtime,
        // Keep the box IN its region — failover never crosses regions (S3 CAS +
        // host-local volumes are region-local, so a cross-region restore 404s).
        region: normalizeToPublicRegion(row.region) ?? undefined,
        minSecretPolicyV,
      });
      if (!sched) {
        console.warn(`[reconciler] auto-failover ${sbxId}: no capacity for restore_from_backup — will retry`);
        continue;
      }
      const { templates: tpl } = await import('./db/schema');
      const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
      if (!tplRow) {
        await releaseCapacity(sched.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        console.warn(`[reconciler] auto-failover ${sbxId}: template ${row.template_id} missing — skipping`);
        continue;
      }
      // Retarget the sandbox, its stable Shared attachment identities, and the
      // restore command as one commit. A host-loss recovery cannot otherwise
      // restore a guest on the target while attachment rows still point at the
      // lost host (or duplicate them after the completion arrives).
      let claimed = false;
      try {
        claimed = await db.transaction(async (tx) => {
          await lockJuicefsAttachmentOrgsForSandbox(tx, sbxId);
          const [locked] = await tx.select({
            hostId: sandboxes.hostId,
            state: sandboxes.state,
            deletedAt: sandboxes.deletedAt,
            backupVolumeAttachmentManifest: sandboxes.backupVolumeAttachmentManifest,
          })
            .from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1).for('update');
          if (!locked || locked.hostId !== row.host_id || locked.deletedAt || !['running', 'starting', 'resuming'].includes(locked.state)) return false;
          const lockedManifest = recoveryVolumeManifest(locked.backupVolumeAttachmentManifest);
          if (!lockedManifest || !backupManifest || !recoveryManifestsEqual(lockedManifest, backupManifest)) {
            throw new Error('backup volume attachment manifest changed before host-loss restore admission');
          }
          const supersededAttachmentIds = await moveSharedVolumeAttachmentsToHost(tx, sbxId, sched.hostId);
          await moveJuicefsVolumeAttachmentsToHost(tx, sbxId, sched.hostId);
          const volumeAttachmentManifest = await sharedVolumeAttachmentManifest(tx, sbxId);
          const liveManifest = recoveryVolumeManifest(volumeAttachmentManifest);
          if (!liveManifest || !recoveryManifestsEqual(liveManifest, backupManifest)) {
            throw new Error('current Shared Volume attachment set differs from the backup manifest');
          }
          await tx.update(sandboxes).set({
            prevHostId: row.host_id,
            hostId: sched.hostId,
            vsockCid: sched.vsockCid,
            internalIp: null,
            state: 'restoring',
            errorMessage: null,
          }).where(eq(sandboxes.id, sbxId));
          // Settle in THIS transaction, so the retarget and the bill for what
          // ran before it commit together. `locked.state` was read FOR UPDATE
          // and verified in running/starting/resuming, so it is the exact
          // pre-transition state — the one fact a later re-read can no longer
          // recover, since 'restoring' is not a compute state and the restore
          // re-anchors started_at when the guest comes up on the new host.
          await settleTransition({
            id: sbxId, orgId: row.org_id, userId: row.created_by ?? null,
            cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb,
            endAt: lostAt, computeUntil: isComputeState(locked.state),
            label: 'host-loss (failover)', tx,
          });
          await enqueueHostCommand({
            hostId: sched.hostId, sandboxId: sbxId, op: 'sandbox.restore_from_backup',
            payload: {
              sandboxId: sbxId, s3Key: row.backup_s3_key, vsockCid: sched.vsockCid,
              cpu: row.cpu, ramMb: row.ram_mb, gpus: row.gpus ?? 0,
              kernelPath: (tplRow as any).kernelPath,
              volumeAttachmentManifest,
              volumeAttachmentsPreAdmitted: true,
              supersededAttachmentIds,
            },
          }, tx);
          return true;
        });
      } catch (error: any) {
        await releaseCapacity(sched.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        console.warn(`[reconciler] auto-failover ${sbxId}: attachment admission failed — ${error?.message ?? error}`);
        continue;
      }
      if (!claimed) {
        await releaseCapacity(sched.hostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        continue;
      }
      // The previous host is past its loss grace, so release only after the
      // target claim committed. The target reservation belongs to the restore.
      await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      wakeHost(sched.hostId);
      console.log(`[reconciler] auto-failover ${sbxId}: ${row.host_id} → ${sched.hostId} via S3 backup`);
    } else {
      // NO deletedAt. Marking it failed-start releases the capacity, which is
      // the point; TOMBSTONING it schedules the destruction of data that is very
      // probably still fine.
      //
      // "Unreachable for 10 minutes" is not "gone". A rack switch, a wedged
      // host-agent (the D-state pileup class), or a partition all produce it
      // while the machine and its Cloud Hypervisor processes keep running the
      // customer's VM with the disk intact. deletedAt is what makes a row
      // eligible for sandbox.delete AND puts it in reapDisk once it is 30 min
      // old — so the moment the host came back, the one surviving copy of that
      // customer's work was removed.
      //
      // And nothing walked it back: restorePhantomReaped() only matches
      // 'reaped: VM not in host ownedSandboxes%', which this path never writes.
      // A tombstone here was terminal.
      //
      // Leaving the row un-tombstoned costs an orphan jaildir IF the host is
      // truly dead — and if it is truly dead, that disk is gone with it anyway.
      // The asymmetry is the whole argument: unnecessary disk on a corpse, or a
      // live customer's only copy.
      // stopped_at IS stamped, unlike before. Both sibling branches above always
      // did; this one did not, and the omission was load-bearing in the wrong
      // direction: DELETE derives its terminal endAt from stopped_at, so a box
      // that came through here and was later deleted settled at new Date(0) and
      // was billed NOTHING — not the compute it had run, not the storage its
      // rootfs still occupied. It only ever moves the retention clock
      // (COALESCE(deleted_at, stopped_at, created_at)) FORWARD, so nothing is
      // aged out sooner by it.
      const lost = (await db.execute(sql`
        WITH prev AS (SELECT state FROM ${sandboxes} WHERE id = ${sbxId})
        UPDATE ${sandboxes}
           SET state = 'failed-start',
               stopped_at = NOW(),
               error_message = ${'host hardware unreachable > 10 min; no backup configured to restore '
                 + '(disk left INTACT on that host — recoverable if it returns)'}
         WHERE id = ${sbxId}
        RETURNING id, stopped_at, (SELECT state FROM prev) AS prev_state
      `) as any[])[0];
      if (lost) {
        await settleTransition({
          id: sbxId, orgId: row.org_id, userId: row.created_by ?? null,
          cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb,
          endAt: new Date(lost.stopped_at),
          computeUntil: isComputeState(lost.prev_state),
          label: 'host-loss (no backup)',
        });
      }
      await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      console.log(`[reconciler] auto-failover ${sbxId}: NO BACKUP — flipped to failed-start`);
    }
  }
}
