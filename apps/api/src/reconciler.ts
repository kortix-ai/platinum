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
import { currentBrowserTemplates } from "./browsers/currentTemplates";
import { runSandboxSchedules } from './sandboxScheduleRunner';
import { billingReadDb } from './billingReadDb';
import { dbControl as db } from './db/client';
import { dbGlobal } from './db/global';
import { purgeGlobalCreateResponses } from './globalCreateReceipt';
import { isHomeRegion } from './cpRegion';
import { s3Cfg, peerS3Cfg, makeClient } from './s3';
import { endBootsOnLostHost, reapBootsOnLostHosts, reapExpiredHostCommands } from './hostCommandReaper';
import { sandboxes, hostCapacityGivebacks, hostCommands, hosts, sandboxReplicas } from './db/schema';
import { AUDIT_RETENTION_EVERY_MS, auditRetentionPass } from './auditRetention';
import { retentionDb } from './retentionDb';
import { sql, eq, and, inArray, isNull, type SQL } from 'drizzle-orm';
import { regionScope } from './regionSql';
import { advanceRestarts, healEnabled, healTick, recoverLostHostBoxes } from './boxRestart';
import { myDatacenters, normalizeToPublicRegion } from './regions';
import { pingInvm, hasInFlightExec, type PingResult } from './invmAgent';
import { BACKUP_ELIGIBLE_RUNTIMES } from './runtimes';
import { TEMPLATE_RECOVERABLE_RUNTIMES } from './cellStorage';
import { ENV_BY_REF_KEY } from './hostCommandEnv';
import { BUILDER_ORG_ID, burstColdPayloadFor, inflightBuilders } from './seedBaker';
import { GUEST_RAM_SQL, expiredRecentReservations, givebacksTakenFor, guestRamMb, recomputedAllocation, releaseCapacity, requiredSecretPolicyVForSandbox } from './scheduler';
import { poolPlacementForSandbox, poolTiers } from './hostPools';
import { guestKernelCompatible } from './guestKernel';
import { enqueueHostCommand, LIVE_BACKUP_CMDS } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { reconcileQueuedBuilds, lineageAvoidHosts, hostNeeds } from './buildScheduler';
import { failBuildsWithoutHost, waitsForAHost } from './buildVmHosts';
import { claimAndEnqueueSandboxStop } from './sandboxStopAdmission';
import { gpuAccessRefusal, gpuBootAllowedSql } from './gpu';
import { lockOrgGpus, orgGpuViolation } from './orgPool';
import { persistBrowserSandboxSql } from './browsers/persistSql';
import { reapSandboxBudgets } from './sandboxBudget';
import { metadataEnteringLost } from './hostState';
import { HOST_COMMAND_TERMINAL_SQL } from './hostCommandStatus';
import { claimAndEnqueueSandboxArchive } from './sandboxArchiveAdmission';
import {
  BUILD_PRODUCING_OPS_SQL,
  BUILD_SECRET_PAYLOAD_FIELDS,
  ENDED_PAYLOAD_SQL,
  safeIntEnv,
  safeBoolEnv,
} from './buildOps';
import { cfgBool, cfgNumber, cfgJson, orgLimits, K, billingSinks, cellRuntimeEnabled, cellRuntimeOrgs } from './config';
import { SANDBOX_PINS_TEMPLATE } from './templatePins';
import { sweepRebuiltTemplates } from './contractRebuild';
import { auditRaw } from './audit';
import { finalizeInterval, isComputeState, noteDeferredSettlement, noteFailedSettlement, noteWriteOff, type FinalizeResult } from './billingFinalize';
// Re-exported, not redefined: the counters moved to billingFinalize.ts so every
// call site of the flush can reach them (see the comment there), and server.ts's
// /metrics keeps importing the same name from the same module it always has.
export { transitionSettlementLosses } from './billingFinalize';
import { closeOpenSegments } from './billingSegmentWriter';
import { lit } from './billingAccumulator';
import type { GateFlags } from './billingGate';
import { sweepTierUpgrades } from './tierUpgrade';
import { RESTORABLE, restorable, snapRefsRestorable } from './destruction';
import { purgeCasTierStats } from './hostCasTierStats';
import { purgeExpiredTokens } from './auth/tokenPurge';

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
  /** An open transaction to settle inside, so the claim and its bill are one commit. The result is for noteWriteOff, after it. */
  tx?: any;
}): Promise<FinalizeResult | undefined> {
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
    return res;
  } catch (e: any) {
    noteFailedSettlement();
    // Logged, never rethrown. A convergence that cannot be billed must still
    // converge — a row wedged in a transient state accrues far more than the
    // residual is worth. The savepoint rolled the claim back, so the interval
    // stays claimable, but nothing else will come for it: say so loudly.
    console.error(`[billing] ${args.label} flush FAILED for ${args.id} — residual unbilled: ${e?.message ?? e}`);
  }
}

const SCHEDULES_TICK_MS = 15_000;
const REAP_NEGATIVE_MS = 30_000;
// Per-sandbox spend caps (sandboxBudget.ts): usage lands about once a minute, so twice a minute is enough.
const REAP_BUDGET_MS = 30_000;
const CYCLE_MS = 10_000;   // 10s cycle. Capacity recompute needs to be fast under churn —
                            // 30s left a 503 window between bursts in the burst-e2e test.
// The billing safety nets (3.53 close-outs, 3.54 watermark repair) run on THIS
// cadence, not every cycle. They are nets: the delete handler finalizes its own
// watermark and the create path writes one, and a net's window is 24 h. Each
// reads all ~64k open watermarks or ~97k deleted sandboxes, and on prod's
// database that is IO the cache cannot hold. Prod 2026-10-28: the stale close-out
// alone is 61.5 s (44k blocks from disk) for ZERO matching rows; all four
// statements hit the 30 s statement_timeout on every cycle (~40 an hour), so
// they ran back to back, held a connection each, never completed, and starved
// the queries behind them. Every 5 min keeps the nets with a fraction of the IO.
// The repair adopts at now(), so an orphan's first <=5 min stay unmetered (was
// one cycle, in practice ~2 min while every sweep ran into its timeout).
export const BILLING_NET_EVERY_MS = 5 * 60_000;
let billingNetLastAt = 0;
/** True at most once per BILLING_NET_EVERY_MS; claims the slot when it is. */
export function billingNetDue(now: number = Date.now()): boolean {
  if (now - billingNetLastAt < BILLING_NET_EVERY_MS) return false;
  billingNetLastAt = now;
  return true;
}
export function __resetBillingNetForTest(): void { billingNetLastAt = 0; }
const ORPHAN_CMD_AGE_MS = 10 * 60 * 1000;
// Host-loss grace period: a host must be state='lost' (itself gated on >5 min
// no heartbeat, set at the top of cycle()) for a FURTHER 10 min before we treat
// whatever it was doing as unrecoverable and fail it over. Intentionally longer
// than the 5-min "mark lost" threshold so a brief network blip never trips a
// destructive failover. Module-level (not local to one reaper) because it's the
// SAME threshold both host-loss reapers key off: §1.5 (sandbox failover, below)
// and reconcileWedgedTemplateBuilds (§1.55, the template.build_* analogue) —
// one named constant, one grace period, no drift between the two.
export const HOST_LOST_GRACE_MS = 10 * 60 * 1000;
// How long without a heartbeat before a host is demoted to 'lost'. The SILENT_HOST
// predicate below reads this; it is named so the listening floor can use it too.
const HOST_SILENT_MS = 5 * 60 * 1000;

// THE CONTROL PLANE CANNOT TESTIFY TO SILENCE IT WAS NOT RUNNING TO HEAR.
//
// prod us-east 2026-11-19: the provider's VPS migration powered the region's only
// CP off at 05:25 and back on at 07:00. Its first cycle read the host's last
// heartbeat as 95 min old, demoted it to 'lost' AND failed over every running
// sandbox on it in the same cycle (both gates key on last_heartbeat, and 95 min
// clears 5 and 10 alike). The host had been healthy the whole time, its own
// heartbeats refused only because nothing was listening. Its next beat was told
// those boxes were stale and it killed 12 live VMs, a paying customer's Apps
// among them. The fleet-blackout guard did not apply: it needs two hosts, and
// us-east has one.
//
// Heartbeat age measures "time since a heartbeat landed", which equals "time the
// host was silent" only while some CP was there to receive one. So no verdict on
// silence is reached until THIS process has listened for the whole window: no
// demotion in its first HOST_SILENT_MS, no host-loss failover in its first
// HOST_LOST_GRACE_MS. A host that is really dead loses at most that long once
// per CP restart; a healthy fleet behind a restarted CP loses nothing.
// null until startReconciler() runs, so tests that drive these passes directly
// see the old behaviour.
//
// Only after a real gap. The hold is for a region nobody was watching; a leader
// handover (blue-green swap, restart) where the previous leader was probing hosts
// until moments ago is continuous observation, and holding there would delay a
// real failover by 10 min on every deploy and starve it entirely under a crash
// loop. The evidence is hosts.proxy_checked_at, which the leader's :18048 probe
// stamps on every host every 30 s: if the freshest stamp written BEFORE this
// process took over is within OBSERVER_CONTINUITY_MS, there was no gap
// (initListeningFloor). The incident read 05:25 at 07:01: a 95-min gap, hold.
let listeningSinceMs: number | null = null;
const OBSERVER_CONTINUITY_MS = 2 * 60 * 1000;

/**
 * Decide whether this new leader must hold silence verdicts. Reads the freshest
 * proxy_checked_at written before `startMs` in this region; clears the hold when
 * the previous observer was active within OBSERVER_CONTINUITY_MS. Returns the
 * floor it left in force (null = no hold). Exported for the int test.
 */
export async function initListeningFloor(startMs: number): Promise<number | null> {
  const rows = await db.execute(sql`
    SELECT EXTRACT(EPOCH FROM MAX(h.proxy_checked_at)) * 1000 AS last_ms
      FROM hosts h
     WHERE h.state <> 'gone'
       AND h.proxy_checked_at < ${new Date(startMs).toISOString()}::timestamptz
       AND ${regionScope(sql`h.region`)}
  `) as Array<{ last_ms: number | string | null }>;
  const lastMs = rows[0]?.last_ms == null ? null : Number(rows[0].last_ms);
  const gapMs = lastMs === null ? null : startMs - lastMs;
  if (gapMs !== null && gapMs <= OBSERVER_CONTINUITY_MS) {
    if (listeningSinceMs === startMs) listeningSinceMs = null;
    console.log(`[reconciler] previous leader observed hosts ${Math.round(gapMs / 1000)} s before this one took over — no silence hold`);
    return null;
  }
  console.log(`[reconciler] no CP observed this region's hosts for ${gapMs === null ? 'ever' : Math.round(gapMs / 60_000) + ' min'} before this leader — holding silence verdicts while it listens`);
  return listeningSinceMs;
}
/** Has this CP been running long enough to call `ms` of silence real? */
export function heardSilenceFor(ms: number, nowMs: number = Date.now()): boolean {
  return listeningSinceMs === null || nowMs - listeningSinceMs >= ms;
}
/** Test-only: set when this CP "started listening" (null = never gate). */
export function __setListeningSinceForTest(ms: number | null): void { listeningSinceMs = ms; }

/** Step 1.49, the volumes' half: a lost host gives up the single-writer mounts deleted sandboxes left on it (vol/mounts.ts). */
export async function endMountsLeftOnLostHosts(): Promise<number> {
  if (!heardSilenceFor(HOST_LOST_GRACE_MS)) return 0;
  return (await import('./vol/mounts')).endSoleMountsOnLostHosts(HOST_LOST_GRACE_MS, regionScope(sql`h.region`));
}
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
  // SPREAD KNOB (live via app_config, ~20s refresh, no deploy). Default 0 =
  // disabled = the historical behaviour below (fill a host to archiveGate
  // capacity in one cycle). When > 0 it caps NEW claims per host per cycle so a
  // due cohort drains over several ticks instead of waking the host out of its
  // /commands/poll wait all at once — see backup.max_new_claims_per_host_per_cycle
  // in config.ts for why this never skips a due backup and cannot reduce
  // steady-state throughput (the binding constraint is the host drain rate, not
  // the claim rate). It is a REST, not an exclusion: the uncapped rows are the
  // lowest-priority of this host's queue (the ORDER BY puts critical-first /
  // never-backed-up at rn 1..), so the cap can only defer an already-safe copy
  // by a cycle or two, never a durability-floor one.
  const perCycleCap = Math.max(0, Math.floor(cfgNumber(K.BACKUP_MAX_NEW_CLAIMS_PER_HOST_PER_CYCLE)));
  const perHostBudget = perCycleCap > 0
    ? sql`LEAST(${BACKUP_INFLIGHT_PER_HOST} - busy, ${perCycleCap})`
    : sql`${BACKUP_INFLIGHT_PER_HOST} - busy`;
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
         -- A sandbox whose root disk is a volume has no rootfs to back up: its
         -- volume commits continuously and is the off-host copy.
         AND NOT EXISTS (SELECT 1 FROM volume_mounts rm WHERE rm.sandbox_id = s.id AND rm.mount_path = '/' AND rm.unmounted_at IS NULL)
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
       --
       -- perHostBudget is (BACKUP_INFLIGHT_PER_HOST - busy) unless the spread
       -- knob is on, in which case it is LEAST(that, cap): the free-slot count
       -- is never exceeded (so the in-flight invariant is unchanged) and the cap
       -- only ever LOWERS how many of the free slots are filled THIS cycle.
       WHERE rn <= ${perHostBudget}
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
const TERMINAL_STATUS_SQL = HOST_COMMAND_TERMINAL_SQL;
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

// THE LATEST COMMAND OF EACH SANDBOX THAT COULD MATCH, NOT OF EVERY SANDBOX.
//
// Six passes here join a sandbox to its newest host_command among some ops. They
// used to compute that as DISTINCT ON (sandbox_id) over EVERY matching command in
// the table and then keep the handful of rows whose sandbox was in the pass's
// state. Prod 2026-10-16: selectStuckTransitionRows walked host_commands_sbx_idx
// across ~186k lifecycle rows, a random heap fetch each, to serve 13 transitional
// sandboxes. Median 9.2 s, max 17.6 s, in flight in half of 40 pg_stat_activity
// samples, on a database whose 335 MB of shared_buffers hold a fraction of
// host_commands. That read stood in front of every user's placement query.
//
// This drives the CTE from the sandboxes in the pass's own state(s), which each
// pass's WHERE then requires anyway (state + deleted_at IS NULL), and probes the
// same index once per sandbox: at most 365 commands per sandbox, p99 52. EXPLAIN
// cost 40,984 -> 534. The rows are the same: per sandbox, its newest command
// among `ops`. Two commands with the same created_at, which DISTINCT ON left to
// chance, now resolve to the larger id. Pinned against the old query by
// reconcilerLatestCmd.int.test.ts.
export function latestCmdCte(states: SQL, ops: SQL, cols: readonly string[]): SQL {
  for (const c of cols) if (!/^[a-z_]+$/.test(c)) throw new Error(`latestCmdCte: bad column ${c}`);
  const pick = sql.raw(cols.map(c => `hc.${c}`).join(', '));
  return sql`
      SELECT cs.id AS sandbox_id, lc.*
        FROM ${sandboxes} cs
        CROSS JOIN LATERAL (
          SELECT ${pick} FROM ${hostCommands} hc
           WHERE hc.sandbox_id = cs.id AND hc.op IN ${ops}
           ORDER BY hc.created_at DESC, hc.id DESC
           LIMIT 1) lc
       WHERE cs.state IN ${states} AND cs.deleted_at IS NULL`;
}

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
const START_CLAIM_GRACE_MS = 90_000;

export function shouldRevertStartWithoutCommand(row: {
  state: unknown;
  cmd_op: unknown;
  claim_fresh: unknown;
}): boolean {
  const startLike = row.state === 'starting' || row.state === 'resuming';
  return startLike && !START_OPS.has(String(row.cmd_op))
    && row.claim_fresh !== true;
}

/**
 * true = a fresh start claim whose command has not been issued yet: the latest
 * lifecycle command is a stop, or was created before the claim (a retry out of
 * failed-start carries the previous start as its latest command). The row has
 * nothing to be judged on until that command lands or the claim goes stale.
 */
export function startInHandOff(row: {
  state: unknown;
  cmd_op: unknown;
  cmd_predates_claim: unknown;
  claim_fresh: unknown;
}): boolean {
  const startLike = row.state === 'starting' || row.state === 'resuming';
  return startLike && row.claim_fresh === true
    && (!START_OPS.has(String(row.cmd_op)) || row.cmd_predates_claim === true);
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

// Sandbox `s` mounts a volume exclusively (its one writer). A backup restore
// would pair it with an image of the volume as it was when the backup was
// taken, so the recoveries that restore one leave it alone (the boot refuses
// it too: vol/rootVolume.ts exclusiveBootRefusal). Deleted and created anew,
// the sandbox gets the volume at its last save.
const LIVE_EXCLUSIVE_MOUNT_SQL = sql`EXISTS (SELECT 1 FROM volume_mounts xm WHERE xm.sandbox_id = s.id AND xm.exclusive AND xm.unmounted_at IS NULL)`;

// The marks that mean "we released the resource on suspicion" — every automation
// path that now stops short of destroying. restorePhantomReaped walks these back
// (req. 4: a destructive-turned-retentive path with no walk-back is just a slower
// deletion). Kept as one list so a new mark cannot silently escape the recovery.
// Literal on purpose: reconciler.phantomrestore.int.test.ts inlines this text.
// The host-loss prefixes must match hostLossMarks.ts, which the heartbeat
// walk-back composes from; reconciler.listeningfloor.int.test.ts fails if not.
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

// THE ORG'S GPU LIMIT (orgPool.ts) ON A RECOVERY. A sandbox the org has no GPU left for is not booted again, and is
// not asked about on every pass either: its recovery ends there, with the reason on its row, and whoever frees a GPU
// brings it back. The sandbox's own GPUs are never counted against it: a restoring or lost one still holds them.
type GpuRow = { id: string; org_id: string; host_id: string | null; gpus: number | null };
/** Why the org has no room for this sandbox's GPUs, or null. */
async function gpuLimitReached(row: GpuRow, ex: Parameters<typeof orgGpuViolation>[0] = db): Promise<string | null> {
  const over = await orgGpuViolation(ex, row.org_id, row.gpus ?? 0, row.id);
  return over && `this organization is at its GPU limit (${over.used} of ${over.cap} in use, this sandbox needs ${over.adding})`;
}
/** The same question, final: first in the transaction that boots a sandbox holding no GPU yet (lockOrgGpus). */
async function gpuLimitReachedLocked(tx: any, row: GpuRow): Promise<string | null> {
  if (!((row.gpus ?? 0) > 0)) return null;
  await lockOrgGpus(tx, row.org_id);
  return gpuLimitReached(row, tx);
}
/**
 * Which failure a failed-start sandbox `s` has: the claim that started it (lifecycle_claimed_at, stamped by every start,
 * resize and restore, those of the passes below included) and when it went down. stopped_at alone does not say it: a
 * failed start keeps the time of the last real stop (hosts.ts), so two starts in a row fail with the same one.
 * Text, to keep the microseconds; metadata is compared with it and never cast, whatever is in it.
 */
const FAILURE_SQL = sql`(COALESCE(extract(epoch from s.lifecycle_claimed_at)::text, '') || '/' || COALESCE(extract(epoch from s.stopped_at)::text, ''))`;
/** The same in an UPDATE of sandboxes; `at` when that statement writes stopped_at. */
const failureOf = (at: SQL = sql`${sandboxes.stoppedAt}`) =>
  sql`(COALESCE(extract(epoch from ${sandboxes.lifecycleClaimedAt})::text, '') || '/' || COALESCE(extract(epoch from ${at})::text, ''))`;
/** The mark of a recovery that ended at the limit: the failure it was for. A later one is recovered as usual. */
const gpuLimitEndedMark = (at?: SQL) => sql`jsonb_build_object('gpuLimitEndedFor', ${failureOf(at)}::text)`;
/** The row `s` of a query has that mark. Asked before a pass's LIMIT, so ended rows never fill it. */
const GPU_LIMIT_ENDED_SQL = sql`COALESCE(s.metadata->>'gpuLimitEndedFor' = ${FAILURE_SQL}, false)`;
/** A failed-start sandbox as a recovery pass read it: `failure` is its FAILURE_SQL. */
type FailedRow = GpuRow & { failure: string; error_message: string | null };
/**
 * The sandbox still has the failure the pass read, as it read it: same host and error, not deleted and not ended at
 * the limit. In the WHERE of whatever a pass does to it: passes overlap (another control plane, a slow placement), and
 * one that read the row earlier must not undo another's verdict, or answer a later failure with an old plan.
 */
const sameFailure = (row: FailedRow) => and(
  eq(sandboxes.id, row.id), eq(sandboxes.state, 'failed-start'), isNull(sandboxes.deletedAt),
  sql`${failureOf()} = ${row.failure}`,
  sql`${sandboxes.hostId} IS NOT DISTINCT FROM ${row.host_id}`,
  sql`${sandboxes.errorMessage} IS NOT DISTINCT FROM ${row.error_message}`,
  sql`${sandboxes.metadata}->>'gpuLimitEndedFor' IS DISTINCT FROM ${row.failure}`,
);
/**
 * Its backup is still the one the pass is about to restore, and still fresh enough to. Asked with the row locked, by the
 * clock and not NOW(): the backup can go stale while the pass places the sandbox or waits for a lock, and NOW() is the
 * time the transaction began. `oneShot`: does the pass restore a backup taken once, which has no age limit?
 */
async function backupStillGood(tx: any, row: { id: string; backup_s3_key: string }, staleMultiplier: number, oneShot: boolean): Promise<boolean> {
  await tx.select({ id: sandboxes.id }).from(sandboxes).where(eq(sandboxes.id, row.id)).for('update');
  const good = await tx.select({ id: sandboxes.id }).from(sandboxes).where(and(
    eq(sandboxes.id, row.id), eq(sandboxes.backupS3Key, row.backup_s3_key),
    sql`CASE WHEN COALESCE(${sandboxes.backupIntervalMin}, 0) <= 0 THEN ${oneShot}::boolean
             ELSE ${sandboxes.lastBackupAt} >= clock_timestamp() - ${sandboxes.backupIntervalMin} * ${staleMultiplier}::float8 * INTERVAL '1 minute' END`));
  return good.length > 0;
}
/** End a failed-start sandbox's recovery at the limit. False when that failure is no longer the sandbox's (sameFailure). */
async function endAtGpuLimit(ex: any, row: FailedRow, errorMessage: string | SQL): Promise<boolean> {
  const ended = await ex.update(sandboxes).set({
    errorMessage,
    metadata: sql`COALESCE(${sandboxes.metadata}, '{}'::jsonb) || ${gpuLimitEndedMark()}`,
  }).where(sameFailure(row)).returning({ id: sandboxes.id });
  return ended.length > 0;
}
const FREE_A_GPU = 'Stop a sandbox with GPUs, then restore this one with POST /v1/sandboxes/:id/restore-from-backup';
async function recordGpuLimit(row: GpuRow, message: string): Promise<void> {
  const { recordHostEvent } = await import('./hostEvents');
  recordHostEvent({ hostId: row.host_id ?? 'unknown', sandboxId: row.id, kind: 'gpu_org_limit', severity: 'warn', message });
  console.warn(`[reconciler] ${row.id}: ${message}`);
}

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
type S3Ref = { key: string; bucket: string | null };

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
 *  working correctly.
 *
 *  OFFSET 0 keeps this a per-row probe of sbx_del_sandbox_idx. Without it the
 *  planner may rewrite the EXISTS as a hashed ANY and seq-scan the WHOLE ledger
 *  to answer for a 200-row purge batch. Prod, 2026-10-31, cold: hashed = 135k
 *  ledger rows, 150 MB, 470 ms per batch; probed = 30 index lookups, 81 ms. */
const SYSTEM_DESTROYED = sql`EXISTS (
  SELECT 1 FROM sandbox_deletions d
   WHERE d.sandbox_id = sandboxes.id
     AND COALESCE(d.error_message, '') <> ''
     AND d.prev_state IS DISTINCT FROM 'archived'
  OFFSET 0)`;

/** Rows whose objects the exemption is holding past the ordinary 30 days, so
 *  the retained set is countable in one query from anywhere. */
const HELD_FROM_PURGE = sql`(
  deleted_at IS NOT NULL
  AND deleted_at < NOW() - INTERVAL '30 days'
  AND ${RECOVERABLE} AND ${SYSTEM_DESTROYED})`;

/** The ordinary retention, and the bounded extension. Hardcoded, not knobs: a
 *  tunable here is a tunable that gets set to 0 during an incident. */
const PURGE_DAYS = 30;
const PURGE_DAYS_SYSTEM_DESTROYED = 90;

// ── The purge must also FINISH ───────────────────────────────────────────────
//
// Until 2026-10-31 this was one DELETE whose cutoff was
// `NOW() - CASE WHEN <recoverable> AND <system> THEN 90d ELSE 30d END`. The
// cutoff depended on each row's own columns, so sandboxes_deleted_at_idx could
// not bound it: every pass walked ALL soft-deleted rows, not the expired ones.
// Measured read-only on prod that morning: 124 115 soft-deleted rows in a
// 2.7 GB table, and the SELECT half alone ran past 28 s. The ctl pool's 30 s
// statement_timeout cancelled it on every 5-minute pass, so it purged NOTHING
// from about 10-21 on (12 038 rows overdue). It also cost a 30 s heap read
// every 5 minutes on a small DB instance, and its exception escaped into the
// cycle, which silently skipped every TTL sweep after it.
//
// Now the 30-day cutoff is a constant that the index range-scans. The 90-day
// exemption is applied only inside that range. Rows go oldest first,
// PURGE_BATCH per statement, for as many statements as PURGE_BUDGET_MS allows.
// A backlog drains over a few passes instead of never.

/** Rows per DELETE. Each one also runs the hard-delete ledger trigger and the
 *  FK actions (volumes.attached_to has no index, so SET NULL scans volumes
 *  once per row), so a batch stays small enough to finish in about a second. */
const PURGE_BATCH = 200;
/** Wall-clock one pass may spend deleting. A backlog continues next pass. */
const PURGE_BUDGET_MS = 10_000;

/** Tombstoned more than 30 days ago: a constant cutoff, so the index bounds it. */
const PAST_PURGE_DAYS = sql`(
  deleted_at IS NOT NULL
  AND deleted_at < NOW() - make_interval(days => ${PURGE_DAYS}))`;

/** A deleted sandbox that still anchors a durable snapshot (snapshotsDurable.ts)
 *  is never purged: snapshots.sandbox_id cascades, so the purge would delete the
 *  snapshot's row, and then the orphan sweep (hosts.ts reapSnapshots) its disk.
 *  The row goes once the last durable snapshot is deleted. */
const HOLDS_DURABLE_SNAPSHOT = sql`EXISTS (SELECT 1 FROM snapshots ds WHERE ds.sandbox_id = sandboxes.id AND ds.durable)`;

/** Past retention: past 30 days, and past 90 when the exemption covers the row.
 *  The exemption is tested with IS NOT TRUE, not NOT: RESTORABLE is NULL for a
 *  half-written snap ref, and the old CASE sent a NULL to its ELSE
 *  (30 days). Plain NOT would hold those rows to 90 days. */
const PURGE_ELIGIBLE = sql`(
  ${PAST_PURGE_DAYS}
  AND (deleted_at < NOW() - make_interval(days => ${PURGE_DAYS_SYSTEM_DESTROYED})
       OR (${RECOVERABLE} AND ${SYSTEM_DESTROYED}) IS NOT TRUE)
  AND NOT ${HOLDS_DURABLE_SNAPSHOT})`;

/** The legacy JuiceFS records that hold a sandbox row through ON DELETE
 *  RESTRICT, directly or through the volume_attachments rows its delete
 *  cascades to. They used to be skipped here ("durable on purpose"), but #1268
 *  removed every writer and reader of those tables: no state in them can move
 *  again, and keeping them kept their sandboxes, and those sandboxes' S3
 *  objects, forever (prod 2026-10-31: 27 rows past retention). So the purge
 *  deletes them with the sandbox, in the same transaction, children first.
 *  Migration 0177 dropped the triggers that refused those deletes.
 *
 *  `ids` is a text[] of sandbox ids. Attachments (A), git workspaces (W) and
 *  volume operations (O) are re-derived per statement; none of the three is
 *  deleted until the rows that reference them are. */
const LEGACY_A = (ids: SQL) => sql`(SELECT id FROM volume_attachments WHERE sandbox_id = ANY(${ids}))`;
const LEGACY_W = (ids: SQL) => sql`(SELECT id FROM juicefs_git_workspaces
  WHERE sandbox_id = ANY(${ids}) OR attachment_id IN ${LEGACY_A(ids)})`;
const LEGACY_O = (ids: SQL) => sql`(SELECT id FROM juicefs_volume_operations
  WHERE attachment_id IN ${LEGACY_A(ids)} OR git_workspace_id IN ${LEGACY_W(ids)})`;
const legacyHeld = (ids: SQL) => sql`
  SELECT EXISTS ${LEGACY_W(ids)} OR EXISTS ${LEGACY_O(ids)} AS held`;
const clearLegacyHolders = (ids: SQL): SQL[] => [
  sql`DELETE FROM juicefs_recovery_handoffs
       WHERE previous_operation_id IN ${LEGACY_O(ids)} OR successor_operation_id IN ${LEGACY_O(ids)}`,
  sql`DELETE FROM juicefs_usage_evidence_outbox
       WHERE sample_id IN (SELECT id FROM juicefs_usage_evidence_samples WHERE source_operation_id IN ${LEGACY_O(ids)})`,
  sql`DELETE FROM juicefs_usage_evidence_samples WHERE source_operation_id IN ${LEGACY_O(ids)}`,
  sql`DELETE FROM juicefs_usage_evidence_watermarks WHERE last_source_operation_id IN ${LEGACY_O(ids)}`,
  sql`DELETE FROM juicefs_git_usage_evidence_outbox
       WHERE sample_id IN (SELECT id FROM juicefs_git_usage_evidence_samples WHERE source_operation_id IN ${LEGACY_O(ids)})`,
  sql`DELETE FROM juicefs_git_usage_evidence_samples WHERE source_operation_id IN ${LEGACY_O(ids)}`,
  sql`DELETE FROM juicefs_git_usage_evidence_watermarks WHERE last_source_operation_id IN ${LEGACY_O(ids)}`,
  sql`DELETE FROM juicefs_git_checkpoints WHERE workspace_id IN ${LEGACY_W(ids)}`,
  sql`DELETE FROM juicefs_volume_operations WHERE id IN ${LEGACY_O(ids)}`,
  sql`DELETE FROM juicefs_git_workspaces WHERE id IN ${LEGACY_W(ids)}`,
];

/** The same two statements, for the org erasure's sandbox purge (orgErasure.ts):
 *  one definition of what holds a sandbox row, not a second copy. */
export const legacyHeldSql = legacyHeld;
export const clearLegacyHoldersSql = clearLegacyHolders;

const pgErrorCode = (e: any): string | undefined => e?.code ?? e?.cause?.code;
const pgConstraint = (e: any): string | undefined => e?.constraint_name ?? e?.cause?.constraint_name;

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
 *
 * Bounded: at most `budgetMs` of PURGE_BATCH-row statements per call (see "The
 * purge must also FINISH" above). The knobs are parameters only so a test can
 * prove the loop with a handful of rows.
 */
export async function purgeSoftDeletedSandboxes(
  { batch = PURGE_BATCH, budgetMs = PURGE_BUDGET_MS }: { batch?: number; budgetMs?: number } = {},
): Promise<{ purged: number; held: number; more: boolean; restricted: number }> {
  const reapedSbxs: any[] = [];
  const started = Date.now();
  let more = false;
  // Rows this pass found held by a RESTRICT reference the purge does not
  // know about. They are excluded for the rest of the pass so they cannot fail
  // every batch after them; the next pass tries them once more.
  const skipped: string[] = [];
  const pick = () => sql`
    SELECT id FROM ${sandboxes}
     WHERE ${PURGE_ELIGIBLE}
       AND id <> ALL(${textArray(skipped)}::text[])
     ORDER BY deleted_at
     LIMIT ${batch}`;
  // The outer re-check runs on the row being deleted, so a sandbox restored
  // mid-statement (deleted_at back to NULL) is skipped rather than deleted from
  // a stale subquery result. Only the tombstone can change under us; the
  // exemption's inputs on a 30-day-old tombstone cannot.
  const purge = (ids: SQL) => sql`
    DELETE FROM ${sandboxes}
     WHERE id IN (${ids})
       AND ${PAST_PURGE_DAYS}
       AND NOT ${HOLDS_DURABLE_SNAPSHOT}
     RETURNING id,
               archive_s3_key, archive_s3_bucket,
               backup_s3_key, backup_s3_bucket,
               snap_refs_rootfs_key, snap_refs_mem_key, snap_refs_sidecar_key, snap_refs_descriptor_key, snap_refs_bucket,
               snap_refs_mem_dropped_key`;
  // One batch. Almost always nothing legacy holds it, and it is the one DELETE
  // it always was. Otherwise one transaction deletes the legacy JuiceFS rows
  // holding it, then the sandbox rows, so a failure leaves both as they were;
  // the cleanup runs in a savepoint, and if it fails (a holder or trigger
  // nobody has named yet) the sandbox DELETE meets the RESTRICT reference and
  // the row-by-row fallback below names it, as for any other holder.
  const purgeIds = async (ids: string[]): Promise<any[]> => {
    const arr = sql`${textArray(ids)}::text[]`;
    const [h] = await db.execute(legacyHeld(arr)) as any[];
    if (!h?.held) return await db.execute(purge(sql`SELECT unnest(${arr})`)) as any[];
    return await db.transaction(async (tx) => {
      try {
        await tx.transaction(async (sp) => { for (const stmt of clearLegacyHolders(arr)) await sp.execute(stmt); });
      } catch (e: any) {
        console.warn(`[reconciler] purge: could not clear the legacy JuiceFS rows holding ${ids.join(',')}: ${e?.message ?? e}`);
      }
      return await tx.execute(purge(sql`SELECT unnest(${arr})`)) as any[];
    });
  };
  for (;;) {
    const ids = ((await db.execute(pick())) as any[]).map((r) => r.id as string);
    const picked = ids.length;
    if (!picked) break;
    try {
      reapedSbxs.push(...await purgeIds(ids));
    } catch (e: any) {
      if (pgErrorCode(e) !== '23503') throw e;
      // A row in this batch is held by a RESTRICT reference the purge does not
      // know about. Delete this batch one row at a time, so the rest of it is
      // not lost with that row, and name the holder.
      for (const id of ids) {
        try {
          reapedSbxs.push(...await purgeIds([id]));
        } catch (e1: any) {
          if (pgErrorCode(e1) !== '23503') throw e1;
          skipped.push(id);
          console.warn(`[reconciler] purge: ${id} is held by ${pgConstraint(e1) ?? 'a RESTRICT reference'}, skipped. `
            + `Delete that reference with the sandbox (see clearLegacyHolders), or resolve the record holding it.`);
        }
      }
    }
    if (picked < batch) break;
    if (Date.now() - started >= budgetMs) { more = true; break; }
  }
  if (reapedSbxs.length > 100 || more) {
    console.log(`[reconciler] purged ${reapedSbxs.length} soft-deleted sandboxes (>${PURGE_DAYS}d)`
      + (more ? ` — ${budgetMs} ms budget spent, the backlog continues next pass` : ''));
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
  // The RESTRICT-held set, counted for the same reason: rows that never purge
  // must stay visible, or they become a silent leak.
  const restricted = skipped.length;
  if (restricted > 0) {
    console.log(`[reconciler] purge: ${restricted} sandbox(es) past ${PURGE_DAYS}d are held by an unrecognised `
      + `RESTRICT reference and are not purged`);
  }
  // Each key travels with the bucket its row says it was written to. The
  // columns were write-only until now: with one bucket that was harmless, with
  // a second region it is the difference between reaping a US archive and
  // trying to delete its key out of the EU bucket (a silent 404, and a leak).
  const s3Objects: S3Ref[] = [];
  for (const r of reapedSbxs) {
    if (r.archive_s3_key) s3Objects.push({ key: r.archive_s3_key as string, bucket: (r.archive_s3_bucket as string | null) ?? null });
    if (r.backup_s3_key)  s3Objects.push({ key: r.backup_s3_key  as string, bucket: (r.backup_s3_bucket  as string | null) ?? null });
    // Cross-host fast-resume snap pointers. The MANIFESTS are per-sandbox and
    // orphan immediately when the sandbox row is hard-deleted. The CHUNKS they
    // reference are shared across sandboxes (CAS keyed by content hash), so
    // deleting them here would silently break other sandboxes' snap restores —
    // that's why we only reap the manifests + sidecar + immutable generation
    // descriptor. Chunk-level GC is a separate sweeper (refcount walk).
    const snapBucket = (r.snap_refs_bucket as string | null) ?? null;
    if (r.snap_refs_rootfs_key)  s3Objects.push({ key: r.snap_refs_rootfs_key  as string, bucket: snapBucket });
    if (r.snap_refs_mem_key)     s3Objects.push({ key: r.snap_refs_mem_key     as string, bucket: snapBucket });
    if (r.snap_refs_sidecar_key) s3Objects.push({ key: r.snap_refs_sidecar_key as string, bucket: snapBucket });
    if (r.snap_refs_descriptor_key) s3Objects.push({ key: r.snap_refs_descriptor_key as string, bucket: snapBucket });
    // The memory manifest an archive memory drop moved out of snap_refs_mem_key
    // (archiveMemoryDrop.ts): this sandbox's own object, an orphan once the row
    // is gone, exactly like the manifests above.
    if (r.snap_refs_mem_dropped_key) s3Objects.push({ key: r.snap_refs_mem_dropped_key as string, bucket: snapBucket });
  }
  if (s3Objects.length) void reapS3Objects(s3Objects);
  return { purged: reapedSbxs.length, held: heldN, more, restricted };
}

// audit_events retention — PER-ORG caps, on its own clock (startReconciler),
// every AUDIT_RETENTION_EVERY_MS: as every 30th cycle it drained an org at most
// 20,000 rows a ~5-min tick, slower than one org's S3 writes add them
// (auditRetention.ts). Trim each org to its most-recent auditMaxRows AND drop
// rows older than auditMaxAgeDays, both resolved via orgLimits() (default → tier
// → org override); admin-editable, no deploy. ORG-SCOPED rows only (org_id NOT
// NULL): platform forensics — admin.access.*, config.*, admin.impersonation_*,
// admin.user_*, org-less rows — stay exempt (SECURITY.md leans on them).
// auth.admin_token_used carries the admin org id so exclude it by action too.
// Candidate orgs = those over the SMALLEST cap anywhere (default or any override)
// so a lowered per-org cap is never missed; each is then trimmed to its exact
// resolved limits, in bounded batches. The candidate scan runs hourly, and both
// statements read audit_org_live_time_idx (auditRetention.ts).
// audit_events is a global table (db/ownership.ts): retention runs in the home region only.
async function auditRetentionTick(): Promise<void> {
  if (!isHomeRegion()) return;
  const ov = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) || {};
  const ovNums = (k: string) => Object.values(ov).map((e: any) => Number(e?.[k])).filter((n) => Number.isFinite(n) && n > 0);
  const minRows = Math.max(1, Math.min(cfgNumber(K.AUDIT_MAX_ROWS), ...ovNums('auditMaxRows')));
  const minAge  = Math.max(1, Math.min(cfgNumber(K.AUDIT_MAX_AGE_DAYS), ...ovNums('auditMaxAgeDays')));
  // On its own connection (retentionDb.ts): the hourly scan is 24-29 s and must not
  // hold up request statements or be re-sent by the hedge.
  const audit = await auditRetentionPass(retentionDb(), minRows, minAge, orgLimits);
  if (audit.reaped > 100) {
    console.log(`[reconciler] purged ${audit.reaped} audit_events across ${audit.orgs} org(s) (per-org rows/age caps)`);
  }
}

export function startReconciler(): void {
  if (started) return;
  started = true;
  // Hold first (conservative), then lift it if the previous leader was watching.
  // The first cycle below awaits the decision, so it never judges on the default.
  const startMs = Date.now();
  listeningSinceMs = startMs;
  const floorDecided = initListeningFloor(startMs).catch((e: any) => {
    console.warn(`[reconciler] listening floor: ${e?.message ?? e} — keeping the hold`);
  });
  console.log('[reconciler] starting (cycle=' + CYCLE_MS + 'ms)');
  (async () => {
    await floorDecided;
    while (true) {
      try { await cycle(); } catch (e: any) { console.warn(`[reconciler] cycle err: ${e.message}`); }
      await Bun.sleep(CYCLE_MS);
    }
  })();
  // Negative-balance reaper (billing enforcement), on its own clock: the cycle
  // has some 30 steps before this one that can throw, and one that throws every
  // time would leave unpaid boxes running. Orgs whose prepaid balance has been
  // below zero longer than the grace window get their running sandboxes STOPPED —
  // never deleted: disk is kept, and /start works again the moment the balance
  // recovers (the spend gate 402s until then). Grace exists because debits land
  // on the 60s sampler cadence — a box legitimately runs a little past $0 before
  // its debit posts. Internal orgs, pool VMs, and the builder org are exempt; the
  // allowlist scopes pilot rollouts. Same stop mechanics as auto-stop (UPDATE →
  // 'stopping' + sandbox.stop).
  (async () => {
    while (true) {
      try { await reapNegativeBalances(); }
      catch (e: any) { console.warn(`[reconciler] negative-balance reap err: ${e?.message ?? e}`); }
      await Bun.sleep(REAP_NEGATIVE_MS);
    }
  })();
  // Per-org audit retention, on its own clock (auditRetentionTick).
  (async () => {
    while (true) {
      try { await auditRetentionTick(); }
      catch (e: any) { console.warn(`[reconciler] audit retention err: ${e?.message ?? e}`); }
      await Bun.sleep(AUDIT_RETENTION_EVERY_MS);
    }
  })();
  // Per-sandbox spend caps (max_cost_usd), on their own clock for the same reason: a running
  // sandbox whose usage reached its cap is stopped (memory and disk kept), and /start 402s
  // until the cap is raised or cleared.
  (async () => {
    while (true) {
      try { await reapSandboxBudgets(); }
      catch (e: any) { console.warn(`[reconciler] budget reap err: ${e?.message ?? e}`); }
      await Bun.sleep(REAP_BUDGET_MS);
    }
  })();
  // Sandbox schedules (flags.sandbox_schedules): every 15 s, settle the runs whose
  // process exited and start the due ones. Minute-resolution crons fire within
  // one pass of their minute.
  (async () => {
    while (true) {
      try { await runSandboxSchedules(); }
      catch (e: any) { console.warn(`[reconciler] schedules err: ${e?.message ?? e}`); }
      await Bun.sleep(SCHEDULES_TICK_MS);
    }
  })();
  // The build queue drains on its own clock, not after the whole cycle: in prod
  // one cycle ran ~80 s, so a build queued behind a full host waited that long
  // for the move (2026-10-25). One cheap query over pending builds; every move
  // is a fenced UPDATE, so another CP running the same loop cannot double-move.
  (async () => {
    while (true) {
      try {
        await reconcileQueuedBuilds();
        if (heardSilenceFor(HOST_LOST_GRACE_MS)) await failBuildsWithoutHost();
      }
      catch (e: any) { console.warn(`[reconciler] reconcileQueuedBuilds: ${e?.message ?? e}`); }
      await Bun.sleep(BUILD_QUEUE_LOOP_MS);
    }
  })();
}

const BUILD_QUEUE_LOOP_MS = 5_000;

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
  AND (h.last_heartbeat IS NULL OR h.last_heartbeat < NOW() - (${HOST_SILENT_MS / 1000} || ' seconds')::INTERVAL)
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
  // Silence this CP was not running to hear is not evidence (see listeningSinceMs).
  if (!heardSilenceFor(HOST_SILENT_MS)) return [];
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

  // An operator state survives the spell in 'lost': the state it displaced is
  // recorded here and the heartbeat that ends the silence restores it
  // (hostState.ts). Without it a quarantined or draining host came back as
  // 'ready' on its first beat, with no operator action.
  const justLost = await db.execute(sql`
    UPDATE hosts h SET state = 'lost',
           metadata = ${metadataEnteringLost(sql`h.metadata`, sql`prev.state`)}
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
      // skip it either way); only the severity reflects that we knew. The
      // quarantine itself is kept aside and comes back with the heartbeat.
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
                   s.created_at) < NOW() - INTERVAL '90 seconds'
                     -- Once the host is at a boot with GPUs, it pins all of the RAM first (hostCommandPolicy.ts gpuPinS).
                     - make_interval(secs => CASE WHEN s.gpus > 0 AND EXISTS (SELECT 1 FROM ${hostCommands} p
                         WHERE p.sandbox_id = s.id AND p.status = 'in_progress') THEN s.ram_mb / 1024 ELSE 0 END))::int`;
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
         -- ONLY the cordons this step can judge: the ones the reconciler itself
         -- places on boot and disk health (slow_boot / disk_pressure above,
         -- boot_health in 3.8b), plus a reason-less legacy cordon. An ALLOW-list.
         --
         -- It was a deny-list of reasons NOT to clear, which made every other
         -- cordon clearable by default: an operator's ("maintenance",
         -- "retired", "investigating") and any new subsystem's that forgot to
         -- add itself here. There is no cordon route (only /uncordon), so an
         -- operator cordons by writing these keys, and this step lifted that
         -- within one pass on any host with healthy disk and no failures.
         -- Seen on the bench 2026-10-14: a host cordoned by hand (reason
         -- "retired_for_epyc8") was "recovered → returned to scheduling" on the next pass,
         -- about a minute later, and took half of the next run's sandboxes.
         --
         -- The reasons the deny-list used to name, and why none is ours:
         --   cgroup_isolation  lifted by the host reporting vmSlice=true
         --                     (cgroupIsolationCordon in api/hosts.ts)
         --   host_reset        silicon does not heal; an operator, after an RMA
         --   probation         this step clears on the ABSENCE of failures, but a
         --                     cordoned host gets no work, so absence proves
         --                     nothing (.125, 2026-08-05); verifyProbationHosts()
         --                     boots a real sandbox instead
         --   edge_down         lifted by the edge probe in hostHealth.ts
         AND COALESCE(h.metadata->>'cordonReason', '') IN ('', 'slow_boot', 'disk_pressure', 'boot_health')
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
  //
  // NEW templates first (flags.template_publish_prewarm): a template nobody has
  // spawned yet is not "hot", so the pass below never warms it, and its first
  // wave of creates fetched and assembled it on every host at once (lane
  // 2026-10-17: 10-16 s). Sequential, so the two passes never race for the
  // same host's one materialize slot. Inert, with no query, while the flag and
  // every org override are off.
  const prewarm = await import('./templatePrewarm');
  void prewarm.prewarmFreshTemplates()
    .catch((e: any) => console.warn(`[prewarm] publish pass failed: ${e?.message ?? e}`))
    .then(() => prewarm.prewarmTemplates())
    .catch((e: any) => console.warn(`[prewarm] pass failed: ${e?.message ?? e}`));

  // (h3) FOLLOW THE ORG. Copy a new template into this region as soon as it is
  // ready when its org boots sandboxes here, so the first create in this region
  // does not wait for the copy (templateResidency.ts followOrgsIntoRegion).
  void (await import('./templateResidency')).followOrgsIntoRegion()
    .catch((e: any) => console.warn(`[residency] follow pass failed: ${e?.message ?? e}`));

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

  // 1.49) A PTXP box on a lost host comes back elsewhere with its volumes
  // (boxRestart.ts recoverLostHostBoxes), before the generic pass below would
  // leave it failed-start behind mounts its dead host can never release.
  try { if (heardSilenceFor(HOST_LOST_GRACE_MS)) await recoverLostHostBoxes(HOST_LOST_GRACE_MS, regionScope(sql`s.region`)); }
  catch (e: any) { console.warn(`[reconciler] lost-host boxes: ${e?.message ?? e}`); }
  try { await endMountsLeftOnLostHosts(); }
  catch (e: any) { console.warn(`[reconciler] mounts left on lost hosts: ${e?.message ?? e}`); }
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

  // 1.9) Box restarts and the auto-heal of PTXP boxes whose guest stopped
  // answering (boxRestart.ts), before the invm ping below (which skips them).
  try {
    await advanceRestarts(regionScope(sql`s.region`));
    await healTick(Date.now(), regionScope(sql`s.region`));
  } catch (e: any) {
    console.warn(`[reconciler] restarts/heal: ${e?.message ?? e}`);
  }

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
       -- A PTXP box's silent guest is the auto-heal's (boxRestart.ts): a
       -- restart that saves its disk and starts it again, never a failed-start
       -- tombstone over a VM that is still alive (2026-11-04, main2). A dead CH
       -- still goes through the heartbeat's ownership reaper.
       AND (${!healEnabled()} OR s.metadata->>'pt.experience' IS DISTINCT FROM 'box')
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
    // Bill any terminally-stalled template build among them for the CPU it
    // burned before it was terminalized here — otherwise a hang-until-stall loop
    // is free compute on the shared build fleet (buildMetering.ts). Off the
    // sweep; idempotent on the command id, so it never double-bills a build the
    // cancel path or a racing completion also metered.
    void import('./buildMetering')
      .then(({ meterStalledBuildCommands }) => meterStalledBuildCommands(stuckCmds as any[]))
      .catch((e: any) => console.error(`[build-billing] stalled-build metering failed: ${e?.message ?? e}`));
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

  // 3.2) Reap ghost host_commands: their sandbox row was hard-deleted (the
  // tombstone purge, the failed-start reapers). Every 30th cycle (~5 min).
  // Each pass reads only the deletion ledger since the last one; the full
  // 7-day scan runs on a process's first pass and once a day (ghostCommands.ts).
  if ((phantomTickCounter % 30) === 0) {
    const { reapGhostCommands } = await import('./ghostCommands');
    const ghosts = await reapGhostCommands();
    if (ghosts.deleted) {
      console.log(`[reconciler] deleted ${ghosts.deleted} ghost host_commands (${ghosts.full ? 'full scan' : 'since the last pass'})`);
    }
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

    // Its own try. Until 2026-10-31 a purge
    // timeout escaped into the cycle and skipped every sweep below it, every
    // pass, without a single line saying they had stopped.
    try {
      await purgeSoftDeletedSandboxes();
    } catch (e: any) {
      console.warn(`[reconciler] soft-delete purge err: ${e?.message ?? e}`);
    }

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
         AND NOT ${HOLDS_DURABLE_SNAPSHOT}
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
         AND NOT ${HOLDS_DURABLE_SNAPSHOT}
       RETURNING id, org_id, backup_s3_key, archive_s3_key, snap_refs_rootfs_key
    `) as any[];
    for (const r of reapedWithData) {
      // The row goes; the S3 objects deliberately do NOT get reaped here (unlike
      // the 30-day tombstone sweep above), so these keys stay restorable by hand.
      // Bounded by the same 30 d / 200 rows, which is what makes that affordable.
      // Kept 30 more days, not forever, while storage.org_erasure is on: the
      // deletion ledger drives orgErasure.ts rowlessSandboxSweep and the
      // backup becomes an orphan backup (orphanBackups.ts).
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
        // Webhook receipts are global and contain no second copy of the
        // signing secret. Expiry is enforced by lookup even before this sweep.
        if (isHomeRegion()) await purgeGlobalCreateResponses(dbGlobal);
        // The process start keys (procIdempotency.ts): the same 24 h.
        const reapedProc = await db.execute(sql`
          DELETE FROM sandbox_process_idempotency_keys
           WHERE ctid IN (
             SELECT ctid FROM sandbox_process_idempotency_keys
              WHERE created_at < NOW() - INTERVAL '24 hours'
              LIMIT 5000
           )
           RETURNING key
        `);
        if ((reapedProc as any[]).length > 0) {
          console.log(`[reconciler] purged ${(reapedProc as any[]).length} process idempotency keys (>24h)`);
        }
      } catch (e: any) {
        console.warn(`[reconciler] idempotency-key purge err: ${e?.message ?? e}`);
      }
      // sandbox_spawn_admissions: an expired admission (a create that died
      // between admission and commit) already stopped counting at expires_at,
      // and the org's next create deletes it. This catches the orgs that never
      // create again. SKIP LOCKED: never wait on a row a create is consuming.
      try {
        const reapedAdmissions = await db.execute(sql`
          DELETE FROM sandbox_spawn_admissions
           WHERE id IN (
             SELECT id FROM sandbox_spawn_admissions
              WHERE expires_at < NOW()
              LIMIT 5000
                FOR UPDATE SKIP LOCKED
           )
           RETURNING id
        `);
        if ((reapedAdmissions as any[]).length > 0) {
          console.log(`[reconciler] purged ${(reapedAdmissions as any[]).length} expired in-flight admissions`);
        }
      } catch (e: any) {
        console.warn(`[reconciler] in-flight admission purge err: ${e?.message ?? e}`);
      }
      // Sign-in tokens, 30 days after they expired (auth/tokenPurge.ts).
      try {
        const tokens = await purgeExpiredTokens();
        if (tokens > 0) console.log(`[reconciler] purged ${tokens} sign-in tokens (expired >30d)`);
      } catch (e: any) {
        console.warn(`[reconciler] sign-in token purge err: ${e?.message ?? e}`);
      }
    }

    // templates: hard-delete deprecated rows no sandbox references — hourly,
    // on the control pool (deprecatedTemplatePurge.ts).
    await (await import('./deprecatedTemplatePurge')).purgeDeprecatedTemplates();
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
  await sweepRebuiltTemplates();
  await enforceAutoDelete();

  // 3.52a) Suspension cleanup. A suspended org whose optional cleanup grace has
  // elapsed gets its running sandboxes STOPPED, on exactly the same terms as the
  // negative-balance reaper above: stopped, never archived and never deleted, so
  // unsuspending and starting restores the tenant intact. Orgs suspended without
  // a grace (the default) are untouched — their boxes keep running, they just
  // can't start new ones. Own try/catch for the same starvation reason.
  try { await reapSuspendedOrgs(); }
  catch (e: any) { console.warn(`[reconciler] suspension cleanup reap err: ${e.message}`); }

  // 3.52a') Deleted-org cleanup. A soft-deleted org's running sandboxes are
  // STOPPED, same mechanics as 3.52a, so a deleted tenant stops running and
  // billing instead of waiting for its balance to go negative (and forever for
  // postpaid/internal orgs, which that reaper exempts). Own try/catch.
  try { await reapTombstonedOrgs(); }
  catch (e: any) { console.warn(`[reconciler] deleted-org cleanup reap err: ${e.message}`); }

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
  // On BILLING_NET_EVERY_MS, not every cycle (see there).
  const billingNet = billingNetDue();
  if (billingNet) {
    await closeDeletedWatermarks();
    // And the segments of live sandboxes parked where nothing settles them.
    await closeParkedSegments();
  }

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
  // Same BILLING_NET_EVERY_MS cadence as 3.53.
  if (billingNet) try {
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
  // Grow nearly-full running disks live, and re-send grows that have not
  // landed (diskGrow.ts). The /tmp sweep below cannot free a tenant's own data.
  try { await (await import('./diskGrow')).autoGrowDisks(); }
  catch (e: any) { console.warn(`[reconciler] disk grow err: ${e?.message ?? e}`); }
  const { guestDiskUsedPctSql } = await import('./diskGrow');
  const vmWarnPct = parseInt(process.env.PT_VM_DISK_WARN_PCT ?? '85');
  const vmCritPct = parseInt(process.env.PT_VM_DISK_CRIT_PCT ?? '95');
  const vmPressureRows = await db.execute(sql`
    SELECT id, host_id,
           ${guestDiskUsedPctSql(sql`metadata`)}    AS used_pct,
           (metadata->'vmDisk'->>'availBytes')::bigint AS avail_bytes
      FROM ${sandboxes}
     WHERE state = 'running'
       AND deleted_at IS NULL
       AND ${guestDiskUsedPctSql(sql`metadata`)} >= ${vmWarnPct}
       -- Region scope: the critical-band self-heal dials freeTempSpaceInvm on the
       -- guest (region-local); a foreign CP can't reach it. Single-region → no-op.
       AND (host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = host_id AND ${regionScope(sql`rh.region`)}))
     LIMIT 100
  `);
  if ((vmPressureRows as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    const { freeTempSpaceInvm } = await import('./invmAgent');
    const { vmHealStateFor, VM_HEAL_ERROR_STREAK } = await import('./vmDiskHeal');
    for (const r of (vmPressureRows as any[])) {
      const used = r.used_pct as number;
      const critical = used >= vmCritPct;
      // dedupeWithinMinutes=60: each band only emits once per hour per
      // sandbox so a long-stuck guest doesn't bury the events feed. The row
      // stays hourly; at critical the ERROR stops once the self-heal has
      // freed nothing twice running (the disk is the tenant's own data), and
      // the heal itself backs off (vmDiskHeal.ts).
      const heal = critical ? await vmHealStateFor(r.id) : { streak: 0, waitMin: 60 };
      const exhausted = heal.streak >= VM_HEAL_ERROR_STREAK;
      recordHostEvent({
        hostId: r.host_id,
        sandboxId: r.id,
        kind: 'vm_disk_pressure',
        severity: critical && !exhausted ? 'error' : 'warn',
        message: `in-VM rootfs ${used}% used${critical ? ' (critical)' : ''}${exhausted ? ', self-heal frees nothing' : ''}`,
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
             AND ts > NOW() - make_interval(mins => ${heal.waitMin}) LIMIT 1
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
    // Not a box a /start tried in the last hour: the archive would tear down
    // the jail the start is about to use (startAttemptedWithin).
    const victim = await db.execute(sql`
      SELECT s.id, s.host_id FROM ${sandboxes} s
       WHERE s.host_id = ${h.id}
         AND s.deleted_at IS NULL
         AND s.state = 'stopped'
         AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'
         AND NOT ${startAttemptedWithin(sql`INTERVAL '1 hour'`)}
       ORDER BY s.stopped_at NULLS FIRST, s.created_at
       LIMIT 1
    `);
    const victRow = (victim as any[])[0];
    if (victRow) {
      const commandId = await claimAndEnqueueSandboxArchive(db, {
        hostId: victRow.host_id, sandboxId: victRow.id,
        extraWhere: sql`(${sandboxes.metadata}->>'pool') IS DISTINCT FROM 'true'`,
      });
      if (!commandId) continue;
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
  // warm_pool_fail, restore_*, vm_disk_*, …) never count;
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
        await enqueueHostCommand({
          hostId: locked.host_id, sandboxId: row.id, op: 'sandbox.backup',
          payload: { sandboxId: row.id },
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
  await recomputeRegionHostCapacity();
}

/**
 * The cycle's capacity step (4 above): every host of this region's *_allocated counters from the live sandboxes on it
 * and its recent reservations, taking the room its delete reports gave back and no fold took yet (givebacksTakenFor,
 * hosts.capacity_giveback_setwise) in the same statements. Exported for its tests.
 */
export async function recomputeRegionHostCapacity(): Promise<void> {
  await db.execute(sql`
    WITH live AS (
      SELECT host_id,
             COALESCE(SUM(cpu), 0)::int      AS cpu,
             -- Its guest RAM: a burst RAM sandbox holds more than it asked for (scheduler.ts GUEST_RAM_SQL).
             COALESCE(SUM(${GUEST_RAM_SQL}), 0)::int   AS ram_mb,
             COALESCE(SUM(disk_gb), 0)::int  AS disk_gb,
             COALESCE(SUM(gpus), 0)::int     AS gpus
        FROM ${sandboxes}
       WHERE deleted_at IS NULL
         AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
       GROUP BY host_id
    ), ${givebacksTakenFor(sql`SELECT h1.id FROM hosts h1 JOIN live l1 ON l1.host_id = h1.id WHERE ${regionScope(sql`h1.region`)}`)}
    UPDATE hosts h
       SET cpu_allocated      = ${recomputedAllocation('cpu_allocated', sql`COALESCE(l.cpu, 0)`, sql`COALESCE(gs.cpu, 0)`)},
           ram_allocated_mb   = ${recomputedAllocation('ram_allocated_mb', sql`COALESCE(l.ram_mb, 0)`, sql`COALESCE(gs.ram_mb, 0)`)},
           disk_allocated_gb  = ${recomputedAllocation('disk_allocated_gb', sql`COALESCE(l.disk_gb, 0)`, sql`COALESCE(gs.disk_gb, 0)`)},
           gpu_allocated      = ${recomputedAllocation('gpu_allocated', sql`COALESCE(l.gpus, 0)`, sql`COALESCE(gs.gpus, 0)`)}
      FROM live l LEFT JOIN gs ON gs.host_id = l.host_id
     WHERE h.id = l.host_id
       AND ${regionScope(sql`h.region`)}
  `);
  // Hosts with zero live sandboxes need to be zeroed too.
  await db.execute(sql`
    WITH idle AS (
      SELECT h0.id FROM hosts h0
       WHERE NOT EXISTS (
         SELECT 1 FROM ${sandboxes} s
          WHERE s.host_id = h0.id
            AND s.deleted_at IS NULL
            AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
       )
         -- A host with given-back rows is taken too, whatever its counters: a row left behind would otherwise be
         -- folded later into counters that have taken new reservations since (givebacksTakenFor).
         AND (h0.cpu_allocated > 0 OR h0.ram_allocated_mb > 0 OR h0.disk_allocated_gb > 0 OR h0.gpu_allocated > 0
              OR EXISTS (SELECT 1 FROM ${hostCapacityGivebacks} gb0 WHERE gb0.host_id = h0.id))
         AND ${regionScope(sql`h0.region`)}
    ), ${givebacksTakenFor(sql`SELECT id FROM idle`)}
    UPDATE hosts h
       SET cpu_allocated     = ${recomputedAllocation('cpu_allocated', sql`0`, sql`COALESCE(gs.cpu, 0)`)},
           ram_allocated_mb  = ${recomputedAllocation('ram_allocated_mb', sql`0`, sql`COALESCE(gs.ram_mb, 0)`)},
           disk_allocated_gb = ${recomputedAllocation('disk_allocated_gb', sql`0`, sql`COALESCE(gs.disk_gb, 0)`)},
           gpu_allocated     = ${recomputedAllocation('gpu_allocated', sql`0`, sql`COALESCE(gs.gpus, 0)`)}
      FROM idle i LEFT JOIN gs ON gs.host_id = i.id
     WHERE h.id = i.id
  `);
  // The recent reservations the recomputes no longer read (RESERVATION_GRACE_S).
  await db.execute(expiredRecentReservations());
  // Given-back rows of a host no longer in the fleet: nothing would take them.
  await db.execute(sql`DELETE FROM ${hostCapacityGivebacks} g WHERE NOT EXISTS (SELECT 1 FROM ${hosts} h WHERE h.id = g.host_id)`);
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
// Boxes whose move just failed, keyed to when they may be tried again
// (REBALANCE_FAILED_RETRY_SEC). In-memory for the same reason as above: a swap
// or leader change costs one more attempt per box, then they sit out again.
const rebalanceFailedUntil = new Map<string, number>();

/**
 * The stopped boxes the rebalancer may move off `sourceHostId`, coldest first.
 * See the selection notes in rebalanceFleet; exported so the filter runs
 * against real Postgres in rebalance.int.test.ts.
 */
export async function rebalanceCandidates(sourceHostId: string, limit: number, skipIds: string[] = []): Promise<Array<{ id: string; internal_ip: string | null; guest_kernel: string | null }>> {
  const { REBALANCE_ARCHIVE_HORIZON_HOURS } = await import('./rebalance');
  const skipArr = `{${skipIds.join(',')}}`;
  return await db.execute(sql`
    SELECT id, internal_ip,
           (SELECT t.guest_kernel FROM templates t WHERE t.id = ${sandboxes}.template_id) AS guest_kernel
      FROM ${sandboxes}
     WHERE host_id = ${sourceHostId} AND state = 'stopped' AND deleted_at IS NULL
       AND (metadata->>'pool') IS NULL AND org_id <> ${BUILDER_ORG_ID}
       AND snap_refs_rootfs_key IS NOT NULL AND snap_refs_mem_key IS NOT NULL
       AND snap_refs_descriptor_key IS NOT NULL AND snap_refs_sidecar_key IS NOT NULL
       AND snap_refs_bucket IS NOT NULL AND snap_refs_descriptor_etag IS NOT NULL
       AND COALESCE(snap_refs_generation, '') <> ''
       -- Same deadline enforceAutoArchive uses. auto_archive_days = 0 never archives.
       AND NOT (COALESCE(auto_archive_days, 0) > 0
                AND COALESCE(stopped_at, created_at) + make_interval(days => auto_archive_days)
                    < NOW() + make_interval(hours => ${REBALANCE_ARCHIVE_HORIZON_HOURS}))
       AND id <> ALL(${skipArr}::text[])
     ORDER BY COALESCE(last_activity_at, stopped_at, created_at) ASC
     LIMIT ${limit}`) as any[];
}
export async function rebalanceFleet(opts: { force?: boolean } = {}): Promise<{
  moved: number; reason: string;
  source?: string; target?: string; spreadPct?: number | null;
}> {
  const { migrateSandbox } = await import('./migration');
  const { planRebalance, rebalanceBackoffDecision, REBALANCE_MIGRATIONS_PER_CYCLE, REBALANCE_GUEST_IP_OVERFETCH, REBALANCE_COOLDOWN_SEC, REBALANCE_EPISODE_SEC, REBALANCE_FAILED_RETRY_SEC } = await import('./rebalance');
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
    SELECT h.id, h.public_ip, h.family, h.region, h.guest_kernel,
           COALESCE((1 - (h.metadata->'diskUsage'->>'fsAvailBytes')::float
                        / NULLIF((h.metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) AS disk_pct,
           ((h.metadata->>'cordoned') = 'true' AND (h.metadata->>'cordonReason') = 'disk_pressure') AS disk_cordoned
      FROM hosts h
     WHERE h.state = 'ready'
       AND ((h.metadata->>'cordoned') IS DISTINCT FROM 'true' OR (h.metadata->>'cordonReason') = 'disk_pressure')
       AND h.last_heartbeat > NOW() - INTERVAL '30 seconds'
       AND (h.metadata->'diskUsage'->>'fsTotalBytes') IS NOT NULL
       -- General fleet only (src/hostPools.ts). A dedicated pool is neither a
       -- relief target for general boxes nor a source to level against them,
       -- and planRebalance picks ONE source/target pair fleet-wide: letting an
       -- empty fast host be "the emptiest" would stall every rebalance on the
       -- cross-pool refusal in migrationCompatReason.
       AND h.pool = 'general'
       AND ${regionScope(sql`h.region`)}`) as any[];

  const plan = planRebalance(
    rows.map((h) => ({ id: h.id as string, publicIp: h.public_ip, family: h.family, region: h.region, diskPct: Number(h.disk_pct), sourceOnly: !!h.disk_cordoned })),
    { force: opts.force, inEpisode },
  );
  if (!plan.move) return { moved: 0, reason: plan.reason, spreadPct: plan.spreadPct };
  const hostKernel = new Map<string, string | null>(rows.map((h) => [h.id as string, h.guest_kernel ?? null]));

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
  const now = Date.now();
  for (const [id, until] of rebalanceFailedUntil) if (until <= now) rebalanceFailedUntil.delete(id);
  const movable = await rebalanceCandidates(plan.source.id,
    REBALANCE_MIGRATIONS_PER_CYCLE * REBALANCE_GUEST_IP_OVERFETCH, [...rebalanceFailedUntil.keys()]);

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
      // Only a relief target that boots the template's guest kernel (guestKernel.ts).
      const receivers = plan.receivers.filter((h) => guestKernelCompatible(s.guest_kernel, hostKernel.get(h.id)));
      if (!receivers.length) {
        blocked++;
        console.log(`[reconciler] rebalance: ${s.id} skipped — no relief target has guest kernel ${s.guest_kernel}`);
        continue;
      }
      const holders = await hostsHoldingGuestIp(s.internal_ip as string | null, s.id as string);
      const pick = pickTargetAvoidingGuestIp(receivers, holders);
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
      rebalanceFailedUntil.set(s.id as string, Date.now() + REBALANCE_FAILED_RETRY_SEC * 1000);
      console.warn(`[reconciler] rebalance: ${s.id} failed (skipped for ${REBALANCE_FAILED_RETRY_SEC / 3600}h): ${e.message}`);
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
const RESIDUAL_BILL_MAX_AGE_HOURS = 24;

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
/**
 * Open watermarks whose sandbox was ever deleted: the candidate set for both
 * close-out sweeps below. Read from two indexes alone -- the open-watermark
 * partial index and the deletion ledger's sandbox_id index (the ledger is
 * append-only, so both scans are index-only) -- because every deleted_at edge
 * and every hard delete writes a ledger row (trg_record_sandbox_deletion,
 * trg_record_sandbox_hard_delete). Callers re-check their own predicates
 * against the sandbox row, so this only narrows, never decides.
 *
 * Run ON ITS OWN, and the ids handed to the sweeps as an array. As a
 * MATERIALIZED CTE inside the sweeps, the planner could not see that it returns
 * almost nothing. Prod, 2026-10-31: it estimated 40 176 rows, the real answer
 * was 1. So it planned hash joins over every deleted sandbox: the close-out
 * SELECT read 14k heap rows in 5.4 s, and the stale UPDATE read ~72k and died
 * at the 30 s statement_timeout. Both ran every 5 minutes, against a 2.7 GB
 * table, on a small DB instance. Alone, this query takes 1.5 s cold. An array
 * of known length plans as primary-key lookups.
 *
 * It reads on the billing loops' client, not on the reconciler's. It walks both
 * indexes whole, so it grows with the ledger: prod 2026-11-07, 69,741 open
 * watermarks and 249,652 ledger rows for one answer, 8.8 s, nearly all of it
 * disk reads. That was 10 of the 19 hedges in 3 hours, and reconciler statements
 * queued behind it for 5 s. Same database and same rows, so nothing changes in
 * what it finds.
 */
const DELETED_OPEN_WATERMARKS = sql`
  SELECT ow.sandbox_id FROM sandbox_billing_watermark ow
   WHERE ow.finalized_at IS NULL
     AND EXISTS (SELECT 1 FROM sandbox_deletions sd WHERE sd.sandbox_id = ow.sandbox_id)`;

/** One text[] bind parameter. drizzle expands a JS array into a row of
 *  parameters, which does not cast to text[]. Every element is quoted, and
 *  `"` and `\` are escaped, so any string survives the array literal. */
const textArray = (xs: string[]) => `{${xs.map((x) => `"${x.replace(/["\\]/g, '\\$&')}"`).join(',')}}`;

export async function closeDeletedWatermarks(flags?: GateFlags): Promise<void> {
  let cand: string[] = [];
  try {
    cand = ((await billingReadDb().execute(DELETED_OPEN_WATERMARKS)) as any[]).map((r) => r.sandbox_id as string);
  } catch (e: any) { console.warn(`[reconciler] watermark close candidates err: ${e.message}`); }

  if (cand.length > 0) try {
    // CANDIDATES FIRST, FROM TWO SMALL INDEXES. Nearly every watermark of a
    // deleted sandbox is already finalized by the delete's own flush, so the
    // answer is almost always empty -- and proving that by walking a day of
    // deleted sandboxes (25k on prod, each a cold heap row plus its metadata)
    // took longer than the 30 s statement_timeout on every 10 s cycle. See
    // DELETED_OPEN_WATERMARKS; the sandbox rows are fetched for the survivors
    // only, under the unchanged predicates below.
    const open = await db.execute(sql`
      SELECT s.id, s.org_id, s.created_by, s.cpu, s.ram_mb, s.disk_gb, s.state,
             s.stopped_at, s.deleted_at, s.billable_since, d.prev_state
        FROM sandbox_billing_watermark w
        JOIN ${sandboxes} s ON s.id = w.sandbox_id
        -- The state the tombstone was written FROM. The row's own state is
        -- whatever the delete moved it to ('stopping', 'deleted'), which says
        -- nothing about what was running or where the disk was. The deletion
        -- ledger (0038) records it on the deleted_at edge for every writer,
        -- the operator purge and a hand-run UPDATE included.
        LEFT JOIN LATERAL (
          SELECT sd.prev_state FROM sandbox_deletions sd
           WHERE sd.sandbox_id = s.id AND sd.deleted_at = s.deleted_at
           ORDER BY sd.id DESC LIMIT 1) d ON true
       WHERE w.sandbox_id = ANY(${textArray(cand)}::text[])
         AND s.deleted_at IS NOT NULL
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
      const prev: string = r.prev_state ?? r.state;
      const compute = isComputeState(prev);
      // An archived box's disk is billed at the archived price until the delete,
      // floored at the instant it was archived: a tombstone out of 'archived'
      // keeps billable_since (0131), so the row still carries it.
      const archived = prev === 'archived';
      // The interval ends when the sandbox died, NEVER at now(): the DELETE
      // handler leaves the row in 'stopping' (a compute state) with deleted_at
      // stamped, so billing to now() here would charge running rates for every
      // cycle the row sat around — the exact over-bill the fenced primitive was
      // written to kill. A stopped or archived box still held its disk until the
      // delete; any other non-compute box ends at its stopped_at.
      const endAt = compute || archived || prev === 'stopped'
        ? deletedAt
        : (r.stopped_at ? new Date(r.stopped_at) : deletedAt);
      try {
        const res = await finalizeInterval({
          spec: {
            sandboxId: r.id, orgId: r.org_id, userId: r.created_by ?? null,
            cpu: r.cpu, ramMb: r.ram_mb, diskGb: r.disk_gb,
          },
          endAt,
          computeUntil: compute,
          terminal: true,
          ...(archived ? { fromArchived: { since: r.billable_since ? new Date(r.billable_since) : null } } : {}),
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
  if (cand.length > 0) try {
    // ONE snapshot for this whole stale close-out, not re-read per row: the
    // set-based UPDATE below and the segment close it drives must agree on
    // whether segments exist to close.
    const accWrite = billingSinks().accumulators;
    await db.transaction(async (tx) => {
      // Same candidates as the close-out above, so the join no longer reads
      // every deleted sandbox (97k on prod) to find none. The close-out may
      // have finalized some of them since; finalized_at IS NULL drops those.
      const closed = await tx.execute(sql`
        UPDATE sandbox_billing_watermark w
           SET finalized_at = now(), updated_at = now()
          FROM ${sandboxes} s
         WHERE s.id = w.sandbox_id
           AND w.sandbox_id = ANY(${textArray(cand)}::text[])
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

  // Orphans are rare (a live database had four) and only arise from a hard
  // delete, so the sweep's full pass over the open watermarks runs hourly, not
  // every cycle.
  if (Date.now() - lastOrphanSweepMs >= ORPHAN_SWEEP_EVERY_MS) {
    lastOrphanSweepMs = Date.now();
    await closeOrphanWatermarks();
  }
}

const ORPHAN_SWEEP_EVERY_MS = 3_600_000;
let lastOrphanSweepMs = 0;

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

// How long a sandbox sits in a state the sampler does not bill before its open
// segments are closed. Long enough that a box merely passing through starting,
// archiving or migrating is left to its own next settlement, which would close
// the segment anyway: that settlement's base is floored at billable_since, so it
// reads as a gap.
const PARKED_SEGMENT_CLOSE_SECS = 3600;

/**
 * Close the open segments of every live sandbox PARKED in a state the sampler
 * does not bill — failed-start, a wedged archiving, anything outside
 * running/stopping/stopped/archived — WITHOUT billing anything.
 *
 * Not billing is the existing policy, not a new one: the sampler skips those
 * states, billable_since floors every later settlement past them (0102), and
 * the archive flush settles stopped storage only up to the archive claim. But
 * nothing ever closed the segment that was open when the box parked, so it
 * dangled for as long as the box stayed there: prod had failed-start and
 * archiving segments last settled weeks earlier. Closed at settled_through
 * with reason 'park'; if the box comes back, its next settlement opens a new one.
 *
 * open_ver is bumped in the same transaction, like every out-of-band close, so
 * a settlement that read these segments loses its claim and retries instead of
 * accumulating into a closed row. Nothing else on the watermark moves.
 *
 * `only` scopes it to specific ids, the same test seam closeOrphanWatermarks has.
 *
 * THE PARKED SANDBOXES ARE READ FIRST, ON THEIR OWN, and nothing else is read
 * when there are none. Parked boxes are a handful (prod 2026-11-14: 17 of
 * 73,112 live, 16 failed-start + 1 archiving), but open segments belong to
 * every live box. Asked in one statement, the planner walked every open
 * watermark against every open segment and looked at the sandbox state last:
 * 73,182 open segments fetched from an 8 GB table to find none parked, 3.7 s
 * and ~11.5k cold page reads every BILLING_NET_EVERY_MS, and over 5 s (a
 * [db.silent] line) whenever the disk was busy. Reading the parked ids first
 * took 252 ms with ~1.1k reads, and the segment probe then runs for those ids
 * only. The UPDATE re-checks the state, because a box can leave its parked
 * state between the two statements.
 */
export async function closeParkedSegments(only?: readonly string[]): Promise<number> {
  if (only && only.length === 0) return 0;
  // Segments are written only in the accumulator modes; an events-mode
  // generation that resumes closes whatever is open with 'reanchor'.
  if (!billingSinks().accumulators) return 0;
  const scope = only ? sql` AND s.id IN (${sql.raw(only.map(lit).join(','))})` : sql``;
  try {
    const candidates = (await db.execute(sql`
      SELECT s.id FROM ${sandboxes} s
       WHERE s.deleted_at IS NULL
         AND s.state NOT IN ('running', 'stopping', 'stopped', 'archived')${scope}
    `) as any as any[]).map((row: any) => String(row.id));
    if (candidates.length === 0) return 0;
    // Inlined, VALIDATED ids, as in closeOrphanWatermarks above.
    const ids = sql.raw(candidates.map(lit).join(','));
    return await db.transaction(async (tx) => {
      const parked = await tx.execute(sql`
        UPDATE sandbox_billing_watermark
           SET open_ver = open_ver + 1, updated_at = now()
         WHERE sandbox_id IN (
                 SELECT w.sandbox_id
                   FROM sandbox_billing_watermark w
                   JOIN ${sandboxes} s ON s.id = w.sandbox_id
                  WHERE w.sandbox_id IN (${ids})
                    AND w.finalized_at IS NULL
                    -- Deleted rows belong to the close-out above.
                    AND s.deleted_at IS NULL
                    AND s.state NOT IN ('running', 'stopping', 'stopped', 'archived')
                    AND EXISTS (
                      SELECT 1 FROM billing_usage_segments g
                       WHERE g.sandbox_id = w.sandbox_id
                         AND g.ended_at IS NULL
                         AND g.settled_through < now() - ${sql.raw(`interval '${PARKED_SEGMENT_CLOSE_SECS} seconds'`)})
                  ORDER BY w.sandbox_id
                  LIMIT ${RESIDUAL_CLOSE_PER_CYCLE})
        RETURNING sandbox_id
      `) as any as any[];
      if (parked.length === 0) return 0;
      const n = await closeOpenSegments(tx, 'park', { sandboxIds: parked.map((row: any) => row.sandbox_id) });
      console.log(`[reconciler] closed ${n} segment(s) of ${parked.length} sandbox(es) parked in an unbilled state`);
      return parked.length;
    });
  } catch (e: any) {
    console.warn(`[reconciler] parked segment close err: ${e.message}`);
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
            -- Postpaid (billingGate.ts): negative is money owed, never a stop.
            AND COALESCE(o.metadata->>'postpaid', '') <> 'true'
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
// does NOT bump while the suspension is active — otherwise an operator editing
// the reason would silently hand the org a fresh grace window every time. It
// does restart when a LAPSED suspension is suspended again (api/admin.ts).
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

// Deleted-org cleanup reaper — see the call site in cycle() step 3.52a'. The same
// claim-then-enqueue shape and exemptions as reapSuspendedOrgs above, and the
// same promise: it only STOPS. Archive and delete stay the tenant's (DELETE is
// still open to a deleted org, server.ts), so nothing here can lose data.
//
// No grace and no internal/postpaid exemption, on purpose. A deleted org has
// nobody left to manage it, and those two exemptions are exactly what kept a
// deleted postpaid or internal org's boxes running and accruing forever: the
// negative-balance reaper never reaches them.
export async function reapTombstonedOrgs(): Promise<void> {
  const stopEligible = sql`
         state = 'running'
       AND deleted_at IS NULL
       AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
       AND org_id <> ${BUILDER_ORG_ID}
       AND org_id IN (SELECT t.org_id FROM org_tombstones t)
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
      console.warn(`[reconciler] deleted-org stop enqueue failed for ${row.id}: ${e.message}`);
    }
    console.log(`[reconciler] deleted-org stop: ${row.id} org=${row.org_id}`);
    void auditRaw({
      orgId: row.org_id, action: 'org.tombstone_cleanup_stop',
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

// The auto-stop predicate (see enforceIdleStop's comment for the two conditions), over an
// unqualified sandboxes row. Exported for the persist browsers' idle stop (browsers/persist.ts),
// which applies it to exactly the sandboxes this sweep leaves out, so an idle box is stopped by
// one of the two and never by neither.
export const idleStopEligibleSql = (): SQL => sql`
       state = 'running'
     AND deleted_at IS NULL
     AND auto_stop_minutes > 0
     AND GREATEST(last_activity_at, created_at) < NOW() - (auto_stop_minutes || ' minutes')::INTERVAL
     AND COALESCE(started_at, created_at) < NOW() - (auto_stop_minutes || ' minutes')::INTERVAL
     AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
     AND ${sandboxRegionScope()}
`;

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
  // A live persist browser's sandbox saves into its profile before it stops: browsers/persist.ts
  // stops it, with this predicate, after the save. Everything else stops here.
  const stopEligible = sql`${idleStopEligibleSql()} AND NOT ${persistBrowserSandboxSql(sql`${sandboxes}.id`)}`;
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
 * Detects collisions between confirmed running rows, rechecks them under row
 * locks, and queues a stop of the newest participant. A starting row's retained
 * IP does not prove it has a VM on that network segment yet.
 */
export async function reconcileDuplicateGuestIps(): Promise<void> {
  const dupes = await db.execute(sql`
    SELECT s.host_id, h.public_ip, s.internal_ip,
           count(*)::int AS n,
           array_agg(s.id ORDER BY s.created_at) AS ids
      FROM ${sandboxes} s
      JOIN hosts h ON h.id = s.host_id
     WHERE s.deleted_at IS NULL
       AND s.state = 'running'
       AND s.internal_ip IS NOT NULL
       AND ${regionScope(sql`h.region`)}
     GROUP BY s.host_id, h.public_ip, s.internal_ip
    HAVING count(*) > 1`) as any[];

  if (!dupes.length) return;
  const { recordHostEvent } = await import('./hostEvents');

  for (const d of dupes) {
    let ids: string[] = (d.ids ?? []) as string[];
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
    // keeps its disk and memory snapshot; a subsequent stateful start may need
    // another host because the snapshot retains its guest IP.
    let newest = ids[ids.length - 1];
    let healed = false;
    if (newest) {
      try {
        const commandId = await db.transaction(async (tx) => {
          // A starting row still carries its OLD address and placement while
          // snapshot fetch/re-placement runs. It is not evidence of a second
          // live guest. On 2026-09-27 counting one stopped its healthy neighbour.
          // Lock and re-read every current participant before issuing a stop:
          // the initial candidate may have moved or stopped in the meantime.
          const live = await tx.select({ id: sandboxes.id, createdAt: sandboxes.createdAt })
            .from(sandboxes).where(and(
              eq(sandboxes.hostId, d.host_id as string),
              eq(sandboxes.internalIp, d.internal_ip as string),
              eq(sandboxes.state, 'running'), sql`${sandboxes.deletedAt} IS NULL`,
            )).orderBy(sandboxes.id).for('update');
          if (live.length < 2) return null;
          live.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
          ids = live.map((s) => s.id);
          newest = ids[ids.length - 1]!;
          await tx.update(sandboxes).set({ state: 'stopping' }).where(eq(sandboxes.id, newest));
          return enqueueHostCommand({
            sandboxId: newest, hostId: d.host_id as string, op: 'sandbox.stop',
            payload: { sandboxId: newest },
          }, tx);
        });
        if (!commandId) continue; // the candidate collision no longer exists
        wakeHost(d.host_id as string);
        healed = true;
      } catch (e: any) {
        console.warn(`[reconciler] duplicate-ip heal failed for ${newest}: ${e.message}`);
      }
    }

    const msg = healed
      ? `duplicate guest IP ${d.internal_ip} on ${d.public_ip}: ${ids.length} running sandboxes ` +
        `(${ids.join(', ')}) — queued a stop for the newest (${newest}) to free the address; ` +
        `completion is still pending. Its next start must use non-conflicting placement.`
      : `duplicate guest IP ${d.internal_ip} on ${d.public_ip}: ${ids.length} running sandboxes ` +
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
      context: { internalIp: d.internal_ip, sandboxIds: ids, count: ids.length, healed, stopped: healed ? newest : null },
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
        const commandId = await claimAndEnqueueSandboxArchive(db, { hostId: dh.id, sandboxId: s.id as string });
        if (!commandId) continue;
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
      SELECT id, internal_ip,
             (SELECT t.guest_kernel FROM templates t WHERE t.id = ${sandboxes}.template_id) AS guest_kernel
        FROM ${sandboxes}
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
        // Only a target that boots the template's guest kernel (guestKernel.ts):
        // the stop-snap's rootfs carries that kernel's modules and no other.
        const kernelTargets = targets.filter((h) => guestKernelCompatible(s.guest_kernel, h.guestKernel));
        if (!kernelTargets.length) {
          console.log(`[reconciler] drain ${dh.id}: ${s.id} has no target with guest kernel ${s.guest_kernel} — leaving it`);
          continue;
        }
        const holders = await hostsHoldingGuestIp(s.internal_ip as string | null, s.id as string);
        const pick = pickTargetAvoidingGuestIp(kernelTargets, holders)!;
        if (pick.avoided) {
          console.log(`[reconciler] drain ${dh.id}: ${s.id} guest IP ${s.internal_ip} is claimed on ${kernelTargets[0].id} — target ${pick.target.id} instead`);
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
    WITH latest AS (${latestCmdCte(sql`('provisioning')`, CREATE_OPS_SQL, ['status'])})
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
// host. 4x the host's ?max=4 poll batch (hosts.poll_claim_max, when set, only
// drains it in fewer polls) — see enforceAutoDelete for why an unbounded sweep
// tombstones rows whose deletes then rot in the queue.
const AUTO_DELETE_PER_HOST = 16;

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
    SELECT s.id, s.org_id, s.host_id, s.template_id, s.cpu, s.ram_mb, s.burst_ram_mb, s.disk_gb, s.gpus, s.gpu_type, s.region, s.runtime,
           s.backup_s3_key,
           s.last_backup_at, s.backup_interval_min, s.error_message,
           ${FAILURE_SQL} AS failure
      FROM ${sandboxes} s
     WHERE s.state = 'failed-start'
       AND s.deleted_at IS NULL
       -- The key alone: it is written only by a completed backup, while
       -- backup_state is the latest attempt's (destruction.ts).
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
       AND NOT ${GPU_LIMIT_ENDED_SQL}
       -- One attempt per reap: re-armed when a later reap moves stopped_at.
       AND (s.metadata->>'autoRestoredAt' IS NULL
            OR (s.metadata->>'autoRestoredAt')::timestamptz < s.stopped_at)
       AND EXISTS (SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)})
       AND NOT ${LIVE_EXCLUSIVE_MOUNT_SQL}
       -- An org whose GPU access ended starts nothing: its sandboxes stay as they are, restorable once access is back.
       AND ${gpuBootAllowedSql()}
     LIMIT 20
  `);

  for (const row of (rows as any[])) {
    const sbxId = row.id as string;
    // Same staleness rule as §1.5. interval = 0 (one-shot backup) has no
    // staleness concept — that backup was taken deliberately, so honour it.
    if (row.backup_interval_min > 0) {
      const ageMs = Date.now() - new Date(row.last_backup_at).getTime();
      if (ageMs > row.backup_interval_min * 60_000 * BACKUP_STALE_MULTIPLIER) {
        console.log(`[reconciler] phantom-restore ${sbxId}: backup ${Math.floor(ageMs / 60_000)} min stale — leaving for an operator`);
        continue;
      }
    }
    // The mark stays in front: what reads the marks still knows it.
    const endAtLimit = (ex: any, why: string) => endAtGpuLimit(ex, row,
      sql`${sandboxes.errorMessage} || ${`; its backup was not restored: ${why}. ${FREE_A_GPU}`}`);
    let atLimit = await gpuLimitReached(row);
    if (atLimit) {
      if (await endAtLimit(db, atLimit)) await recordGpuLimit(row, `not restored from its backup: ${atLimit}`);
      continue;
    }
    const { schedule } = await import('./scheduler');
    // The template first: its guest kernel bounds the hosts this can go to.
    const { templates: tpl } = await import('./db/schema');
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) {
      console.warn(`[reconciler] phantom-restore ${sbxId}: template ${row.template_id} missing — skipping`);
      continue;
    }
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(sbxId, db);
    const sched = await schedule({
      // Stay in the sandbox's host pool (src/hostPools.ts): a pooled box moves
      // within its pool (spilling only if its fallback allows), an unpooled one
      // never lands on a dedicated host.
      ...(await poolPlacementForSandbox(sbxId, db)),
      cpu: row.cpu, ramMb: guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), diskGb: row.disk_gb, gpus: row.gpus ?? 0, gpuType: row.gpu_type,
      // Re-place onto a host that can RUN this backend, not merely fit it.
      runtime: row.runtime,
      region: normalizeToPublicRegion(row.region) ?? undefined,
      minSecretPolicyV,
      // The backup's rootfs carries the template's guest-kernel modules.
      guestKernel: tplRow.guestKernel,
    });
    if (!sched) {
      console.warn(`[reconciler] phantom-restore ${sbxId}: no capacity — will retry`);
      continue;
    }
    let claimed = false, ended = false;
    try {
      await db.transaction(async (tx) => {
        atLimit = await gpuLimitReachedLocked(tx, row); // the last GPU can be taken since the check above
        if (atLimit) { ended = await endAtLimit(tx, atLimit); return; }
        if (!await backupStillGood(tx, row, BACKUP_STALE_MULTIPLIER, true)) return;
        // Nothing to release: what made it 'failed-start' gave its room back.
        const moved = await tx.update(sandboxes).set({
          state: 'restoring', prevHostId: row.host_id, hostId: sched.hostId,
          vsockCid: sched.vsockCid, internalIp: null, errorMessage: null,
          lifecycleClaimedAt: sql`NOW()`, metadata: sql`(${freshRestoreMetadata()}) || jsonb_build_object('autoRestoredAt', NOW())`,
        }).where(sameFailure(row)).returning({ id: sandboxes.id });
        if (!moved.length) return;
        await enqueueHostCommand({
          hostId: sched.hostId, sandboxId: sbxId, op: 'sandbox.restore_from_backup',
          payload: {
            sandboxId: sbxId, s3Key: row.backup_s3_key, vsockCid: sched.vsockCid,
            cpu: row.cpu, ramMb: guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), gpus: row.gpus ?? 0,
            kernelPath: (tplRow as any).kernelPath,
          },
        }, tx);
        claimed = true;
      });
    } catch (error: any) {
      await releaseCapacity(sched.hostId, row.cpu, guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), row.disk_gb, row.gpus ?? 0).catch(() => {});
      console.warn(`[reconciler] phantom-restore ${sbxId}: admission failed — ${error?.message ?? error}`);
      continue;
    }
    if (!claimed) {
      await releaseCapacity(sched.hostId, row.cpu, guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), row.disk_gb, row.gpus ?? 0).catch(() => {});
      if (ended) await recordGpuLimit(row, `not restored from its backup: ${atLimit}`);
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
 * replicated to its Worker's folder (orgs/<org>/workers/<worker>/). So a cell whose host died was never a candidate
 * and stayed down until a human recreated it.
 *
 * Restoring an image would have been the wrong repair anyway. The right one is
 * to boot the template again on another host and let the runtime read its own
 * state back out of the bucket — which is what this does.
 *
 * SEPARATE from restorePhantomReaped ON PURPOSE, rather than a branch inside
 * it. That function restores an IMAGE; none of it applies to a runtime that
 * restores no image, and threading a second mode through it is how the microVM
 * path acquires a bug it never asked for. Additive is a property worth having
 * here.
 *
 * Every fence restorePhantomReaped uses is kept: the same recoverable marks,
 * the same reap window, the same once-per-reap `autoRestoredAt` fence (a later
 * reap re-arms it, because the fence is compared against the CURRENT
 * stopped_at), and the same region scope.
 */
export async function recreateHostManagedReaped(): Promise<void> {
  if (TEMPLATE_RECOVERABLE_RUNTIMES.length === 0) return;
  // Only orgs that have the cell runtime. Every other path that boots a cell
  // asks cellRuntimeEnabled (create, /start, /resume, POST /:id/recreate); this
  // one did not, so an org whose Workers an operator turned off got its cells
  // booted again by the next host loss (2026-11-18 review). Its cells stay
  // failed-start; turned back on within the reap window, the next pass recreates
  // them. In the query, not a skip in the loop: 20 rows of an org that is off
  // would fill the LIMIT on every pass and hold back every other org's recovery.
  const orgs = cellRuntimeOrgs();
  if ('only' in orgs && orgs.only.length === 0) return;
  const orgScope = 'only' in orgs
    ? sql`AND s.org_id IN (${sql.join(orgs.only.map(o => sql`${o}`), sql`, `)})`
    : orgs.except.length
      ? sql`AND s.org_id NOT IN (${sql.join(orgs.except.map(o => sql`${o}`), sql`, `)})`
      : sql``;
  const rows = await db.execute(sql`
    SELECT s.id, s.org_id, s.host_id, s.template_id, s.cpu, s.ram_mb, s.disk_gb,
           s.gpus, s.gpu_type, s.region, s.runtime, s.worker, s.stopped_at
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
       ${orgScope}
     LIMIT 20
  `) as any[];
  if (!rows.length) return;

  const { schedule, scheduleOnHost } = await import('./scheduler');
  const { templates: tpl } = await import('./db/schema');
  const { workerFleetHost } = await import('./workerFleetHost');

  for (const row of rows) {
    const sbxId = row.id as string;
    // The same question per row: the config may have changed since the set was read.
    if (!cellRuntimeEnabled(row.org_id)) continue;
    // The template first: its guest kernel bounds the hosts this can go to.
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) {
      console.warn(`[reconciler] recreate ${sbxId}: template ${row.template_id} missing — skipping`);
      continue;
    }
    let boot: {
      id: string; guestKernel: string | null; kernelPath: string | null; rootfsPath: string | null;
      hostId: string | null; manifestS3Key: string | null; manifestS3Bucket: string | null; totalSizeBytes: number | null;
    } = {
      id: tplRow.id, guestKernel: tplRow.guestKernel, kernelPath: (tplRow as any).kernelPath ?? null, rootfsPath: (tplRow as any).rootfsPath ?? null,
      hostId: tplRow.hostId ?? null, manifestS3Key: tplRow.manifestS3Key ?? null, manifestS3Bucket: tplRow.manifestS3Bucket ?? null,
      totalSizeBytes: tplRow.totalSizeBytes ?? null,
    };
    // A retired runner (DELETE ignores cells, templatePins.ts) has had its rootfs
    // evicted from the hosts, and a cell's disk is a cache: boot the runner a new
    // cell of this org would get, as POST /:id/recreate does (cellRecreate.ts).
    if (tplRow.state === 'deprecated') {
      const { currentCellRunnerTemplate } = await import('./cellRecreate');
      const current = await currentCellRunnerTemplate(row.org_id, db);
      if (!current) {
        console.warn(`[reconciler] recreate ${sbxId}: template ${row.template_id} is retired and no runner template replaces it — will retry`);
        continue;
      }
      boot = current;
    }
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(sbxId, db);
    const shape = {
      cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0, gpuType: row.gpu_type,
      runtime: row.runtime,
      minSecretPolicyV,
      guestKernel: boot.guestKernel,
    };
    // A Worker's cells run on ONE host (workerFleetHost.ts): celld calls each
    // object's owner at its guest IP, and guest IPs are unique only per host.
    // Every other start path pins to the host the Worker's live cells are on;
    // this one placed freely, so a recreated cell could come up partitioned
    // from its own fleet. With no live sibling (they died with the host) the
    // first recreate places freely and the rest follow it here.
    const fleetHost = row.worker ? await workerFleetHost(db, row.org_id, row.worker, sbxId) : null;
    // A runner never chunked to S3 exists only where it was built: boot it there
    // or not at all (cellRecreate.ts runnerBuiltOnlyOn). The host that died is
    // usually the one that had it, so this waits for a runner that can travel.
    const { runnerBuiltOnlyOn, runnerFetchPayload } = await import('./cellRecreate');
    const builtOn = runnerBuiltOnlyOn(boot);
    if (builtOn && fleetHost && builtOn !== fleetHost) {
      console.warn(`[reconciler] recreate ${sbxId}: runner ${boot.id} exists only on ${builtOn}, but Worker ${row.worker}'s cells run on ${fleetHost} — will retry`);
      continue;
    }
    const target = builtOn ?? fleetHost;
    // Re-place onto a host that can RUN this runtime, not merely fit it — the
    // runner-kind gate is what keeps a cell off a host with no isolate runner.
    const sched = target
      ? await scheduleOnHost(target, { ...shape, pools: poolTiers(await poolPlacementForSandbox(sbxId, db)) })
      : await schedule({
        // Same host pool as before (src/hostPools.ts).
        ...(await poolPlacementForSandbox(sbxId, db)),
        ...shape,
        region: normalizeToPublicRegion(row.region) ?? undefined,
      });
    if (!sched) {
      console.warn(`[reconciler] recreate ${sbxId}: no capacity for runtime ${row.runtime}${target ? ` on ${target}${builtOn ? ', the only host its runner is on' : `, where Worker ${row.worker}'s cells run`}` : ''} — will retry`);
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
          vsockCid: sched.vsockCid, internalIp: null, errorMessage: null, templateId: boot.id,
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('autoRestoredAt', NOW())`,
        }).where(eq(sandboxes.id, sbxId));
        await enqueueHostCommand({
          hostId: sched.hostId, sandboxId: sbxId, op: 'sandbox.create',
          payload: {
            sandboxId: sbxId,
            cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
            vsockCid: sched.vsockCid,
            kernelPath: boot.kernelPath ?? undefined,
            rootfsPath: boot.rootfsPath ?? undefined,
            // What the new host needs to FETCH the runner: it is rarely already
            // there (the host that had it is the one that died). Without it the
            // boot failed "template rootfs ... missing on this host".
            ...runnerFetchPayload(boot),
            templateId: boot.id,
            // The cell's env, read from its row when the poll delivers this
            // command (hostCommandEnv.ts attachEnvByRef), not copied here. It
            // was `envVars: {}`: a cell brought back after host loss booted
            // with none of what its owner set — the same "came back
            // unconfigured" a resume had before #1214. A reference also keeps a
            // big env out of this transaction and out of host_commands.
            [ENV_BY_REF_KEY]: 1,
            // The fields the host needs to mint this sandbox's storage
            // identity. orgId and worker come from the ROW, never from anything
            // a caller supplied, so nothing can move the prefix. The WORKER is
            // the fence (cellS3Prefix: orgs/<org>/workers/<worker>/): without it
            // the host refuses the cell, and before that it booted it into the
            // org root, outside its own fleet.
            runtime: row.runtime,
            orgId: current.org_id ?? row.org_id,
            worker: row.worker ?? undefined,
          },
        }, tx);
      });
      wakeHost(sched.hostId);
      console.log(`[reconciler] recreate ${sbxId}: ${row.runtime} re-provisioned on ${sched.hostId} from template ${boot.id}${boot.id !== row.template_id ? ` (its own, ${row.template_id}, is retired)` : ''}`);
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
/**
 * SQL: a /start recently tried to bring sandbox `s` back and the box is still
 * stopped. Any start-side command newer than the last stop counts (a failed
 * sandbox.start, a fetch_snap, an unarchive), done or not: the failed ones are
 * the point, because a start that fails on its host reverts the row to 'stopped'
 * with the OLD stopped_at, so the box looks idle for as long as it was down.
 * Prod 2026-10-13: a week-old stopped box (auto_archive_days = 1) failed a start
 * on its host and the sweep archived it 57 s later, twice, while the caller was
 * still retrying. Sibling of the 2026-09-25 completed-unarchive guard below.
 * Uses host_commands_sbx_idx (sandbox_id).
 */
function startAttemptedWithin(window: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${hostCommands} a
     WHERE a.sandbox_id = s.id
       AND a.op IN ('sandbox.start', 'sandbox.resume', 'sandbox.fetch_snap', 'sandbox.unarchive')
       AND a.created_at > COALESCE(s.stopped_at, s.created_at)
       AND a.created_at > NOW() - ${window})`;
}

/**
 * The auto-archive sweep's candidates (enforceAutoArchive): stopped boxes past
 * their window, at most 4 in flight per host. Its two per-box probes of
 * host_commands (a done unarchive within the window, a start attempted within
 * it) go along host_commands_sbx_wake_idx
 * (migrations/2026-11-09-background-sweep-indexes.sql), not every command the
 * box ever had.
 *
 * PROD 2026-11-09 18:2x, read-only EXPLAIN (ANALYZE, BUFFERS) of one pass: 16.4 s.
 * The unarchive probe went along host_commands_sbx_idx and dropped 104 commands
 * per box (29 boxes, 2,916 buffers from disk), the start probe 450 more; neither
 * op set had a narrower index (243 unarchives and 1,050 fetch_snaps of ~850k
 * rows). pg_stat_activity samples (platinum-cp-ctl) caught a new pass about every
 * 20 s, 5.5-16.5 s into its run, on DataFileRead.
 */
export function autoArchiveCandidatesSql(): SQL {
  return sql`
    WITH inflight AS (
      SELECT host_id, COUNT(*) AS n
        FROM ${hostCommands}
       WHERE op = 'sandbox.archive'
         AND status IN ('pending', 'in_progress') AND finished_at IS NULL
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
      SELECT s.id, s.host_id, s.org_id,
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
         -- A box somebody just UNARCHIVED is not idle, whatever stopped_at says.
         -- /start on an archived box waits only UNARCHIVE_INLINE_WAIT_MS inline and
         -- then answers 202, leaving the start to the client's retry; when the
         -- unarchive lands, reconcileStuckArchive sets the row to 'stopped' with
         -- the OLD stopped_at, and this sweep re-archived it one cycle later.
         -- Prod 2026-09-25: a Kortix session's sandbox (auto_archive_days=1)
         -- went unarchive -> archive five times between 10:31 and 11:46, 1 to 7
         -- minutes apart, and never started; the session looked stuck for good.
         -- A completed unarchive therefore restarts the retention window, and
         -- under disk pressure still buys an hour for the start to land.
         AND NOT EXISTS (
           SELECT 1 FROM ${hostCommands} u
            WHERE u.sandbox_id = s.id
              AND u.op = 'sandbox.unarchive'
              AND u.status = 'done'
              AND u.finished_at > NOW() - CASE
                    WHEN COALESCE(p.used_frac, 0) >= ${DISK_PRESSURE_ARCHIVE_FRAC} THEN INTERVAL '1 hour'
                    ELSE (s.auto_archive_days || ' days')::INTERVAL
                  END
         )
         -- …and so is a box a /start just tried to start (see startAttemptedWithin).
         AND NOT ${startAttemptedWithin(sql`CASE
               WHEN COALESCE(p.used_frac, 0) >= ${DISK_PRESSURE_ARCHIVE_FRAC} THEN INTERVAL '1 hour'
               ELSE (s.auto_archive_days || ' days')::INTERVAL
             END`)}
    )
    SELECT e.id, e.host_id, e.org_id
      FROM eligible e
       LEFT JOIN inflight i ON i.host_id = e.host_id
     WHERE e.rn <= GREATEST(0, 4 - COALESCE(i.n, 0))
     ORDER BY e.host_id, e.rn
`;
}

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
  const archRows = await db.execute(autoArchiveCandidatesSql());

  // PER-ORG BACKGROUND HEAVY-OP CAP. The per-host bound above stops one HOST
  // drowning, but nothing stopped one ORG from spreading background heavy ops
  // (archive/backup/unarchive/fetch_snap/migrate/transfer) across every host and
  // saturating the fleet's disk/NIC — measured prod 2026-10-13, one org = ~75%
  // of fleet heavy-op churn, stalling co-resident guest boots. These ops do not
  // count against limits.org_max_inflight (that guards user-facing SPAWNS), so
  // this is the only place that bounds them. An org already at its cap has its
  // next auto-archive DEFERRED to a later tick (the queue it already has drains
  // first); nothing is failed or dropped.
  //
  // FAIL-SAFE: user-facing sandbox.start/create/resume/restore never reach this
  // sweep, so a user boot is NEVER delayed by this cap — only an org's own
  // background maintenance waits behind its own backlog.
  const heavyCap = cfgNumber(K.ORG_MAX_HEAVY_INFLIGHT);
  const heavyByOrg = new Map<string, number>();
  for (const r of (await db.execute(sql`
    SELECT s.org_id AS org_id, COUNT(*)::int AS n
      FROM ${hostCommands} hc
      JOIN ${sandboxes} s ON s.id = hc.sandbox_id
     WHERE hc.op IN ('sandbox.archive','sandbox.backup','sandbox.unarchive','sandbox.fetch_snap','sandbox.migrate','sandbox.transfer')
       AND hc.finished_at IS NULL
       AND s.org_id IS NOT NULL
     GROUP BY s.org_id
  `) as any[])) heavyByOrg.set(r.org_id, Number(r.n));

  let deferred = 0;
  for (const row of (archRows as any[])) {
    if (!row.host_id) continue;
    const org = row.org_id as string | null;
    // Defer, don't drop: a later tick re-selects this box once the org's own
    // heavy backlog drains below the cap. Count enqueues within THIS tick too,
    // so one sweep can't push a single org past the cap.
    if (org && (heavyByOrg.get(org) ?? 0) >= heavyCap) { deferred++; continue; }
    const commandId = await claimAndEnqueueSandboxArchive(db, {
      hostId: row.host_id, sandboxId: row.id,
      extraWhere: sql`${sandboxes.autoArchiveDays} > 0`,
    });
    if (!commandId) continue;
    if (org) heavyByOrg.set(org, (heavyByOrg.get(org) ?? 0) + 1);
    console.log(`[reconciler] auto-archive: ${row.id}`);
  }
  if (deferred > 0) {
    console.log(`[reconciler] auto-archive: deferred ${deferred} (org at limits.org_max_heavy_inflight=${heavyCap})`);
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
// (?max=4, hosts.ts; hosts.poll_claim_max can raise that, which only drains
// faster), while the stuck-command reaper measures the visibility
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
/**
 * Whether any archived live box opted into auto-delete could be due: the
 * predicate of sandboxes_auto_delete_due_idx word for word (so the planner can
 * read that index alone), and a retention start more than a day old, which every
 * due box has (auto_delete_days is an integer of at least 1 here).
 *
 * enforceAutoDelete runs it first and stops when it finds nothing. Its UPDATE
 * names the same predicate, but the planner stopped choosing the partial index
 * for it: prod 2026-11-20, the index held 0 rows and was last scanned
 * 2026-11-19 09:48, while 48% of all sandbox rows (nearly all deleted) carry
 * auto_delete_days = 1, so with state and auto_delete_days taken as independent
 * the planner expected ~7k candidates and read every archived live box through
 * sandboxes_live_state_idx instead (74.6k rows, 610M index tuples read by then)
 * on every 10 s cycle, 8-17 s on IO/DataFileRead when cold, on the control pool.
 * This probe is planned on its own: a first row in the index's own order, which
 * prod plans as an Index Scan of sandboxes_auto_delete_due_idx with the age
 * bound as its Index Cond (EXPLAIN 2026-11-20, cost 0.13..1.21), reading the
 * index's root page while it is empty.
 */
export function autoDeleteMaybeDueSql(): SQL {
  return sql`
    SELECT 1 AS due FROM ${sandboxes}
     WHERE state = 'archived' AND deleted_at IS NULL AND auto_delete_days > 0
       AND COALESCE(stopped_at, created_at) < NOW() - INTERVAL '1 day'
     ORDER BY host_id, COALESCE(stopped_at, created_at)
     LIMIT 1`;
}

export async function enforceAutoDelete(): Promise<void> {
  if ((await db.execute(autoDeleteMaybeDueSql()) as any[]).length === 0) return;
  // DESTROY(reconciler-auto-delete-days): UNSAFE, tracked. The org configured a
  // retention policy about the ARCHIVE; this purges a live S3 backup with it.
  const delRows = await db.execute(sql`
    WITH inflight AS (
      SELECT host_id, COUNT(*) AS n
        FROM ${hostCommands}
       WHERE op = 'sandbox.delete'
         AND status IN ('pending', 'in_progress') AND finished_at IS NULL
       GROUP BY host_id
    ), eligible AS (
      SELECT s.id, s.host_id, s.billable_since,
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
       -- The eligible CTE is a statement snapshot. A /start that claimed the row
       -- (archived -> unarchiving) or a DELETE can commit after that scan but
       -- before this UPDATE gets the row lock; re-checked here, EvalPlanQual sees
       -- the committed row and leaves it alone (as claimDueBackups does).
       AND s.state = 'archived'
       AND s.deleted_at IS NULL
       AND (e.host_id IS NULL
            OR e.rn <= GREATEST(0, ${AUTO_DELETE_PER_HOST} - COALESCE(i.n, 0)))
     RETURNING s.id, s.host_id, s.org_id, s.created_by, s.cpu, s.ram_mb, s.disk_gb, s.deleted_at,
               (s.metadata->>'pool')::text AS pool,
               -- From the CTE, i.e. BEFORE this UPDATE. A tombstone out of
               -- 'archived' no longer re-stamps it (0131); read here regardless.
               e.billable_since AS archived_since
  `);
  let settled = 0;
  for (const row of (delRows as any[])) {
    // Settle the archived tail HERE, in the cycle that wrote the tombstone. The
    // close-out (§3.53) would bill it too, from the deletion ledger's
    // prev_state; this is the fast path, not the only one. Bounded like the
    // close-out, and the compare-and-swap means nothing is settled twice.
    if (row.pool !== 'true' && row.org_id !== BUILDER_ORG_ID && settled < RESIDUAL_CLOSE_PER_CYCLE) {
      settled++;
      try {
        const res = await finalizeInterval({
          spec: { sandboxId: row.id, orgId: row.org_id, userId: row.created_by ?? null,
                  cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb },
          endAt: new Date(row.deleted_at),
          computeUntil: false,
          terminal: true,
          fromArchived: { since: row.archived_since ? new Date(row.archived_since) : null },
        });
        if (res.deferred) noteDeferredSettlement(row.id, 'auto-delete');
      } catch (e: any) {
        noteFailedSettlement();
        console.warn(`[reconciler] auto-delete flush failed for ${row.id} — archived tail unbilled: ${e?.message ?? e}`);
      }
    }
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
  // The current global browser templates are never "unused": every browser create starts from
  // one (browsers/currentTemplates.ts). Reaping a quiet one made the next create in that region
  // wait for a rebuild.
  const pinned = await currentBrowserTemplates();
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
          ${pinned.length ? sql`AND NOT (templates.org_id IS NULL AND templates.name IN (${sql.join(pinned.map((n) => sql`${n}`), sql`, `)}))` : sql``}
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
//   - nothing PINS it               — SANDBOX_PINS_TEMPLATE, which is STRICTER
//                                     than what DELETE /v1/templates/:id refuses
//                                     on (that one ignores cells), so the sweep
//                                     can never deprecate a template a user would
//                                     be told is still in use, and never retires
//                                     a runner template its cells still run on.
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
    WITH latest AS (${latestCmdCte(sql`('stopping','starting','resuming')`, LIFECYCLE_OPS_SQL, ['id', 'op', 'status', 'created_at', 'finished_at'])})
    SELECT s.id, s.host_id, s.state, s.cpu, s.ram_mb, s.disk_gb, s.gpus, l.id AS cmd_id, l.status AS cmd_status, l.op AS cmd_op,
           -- Billing attribution for the residual flush on the 'stopping' converge.
           s.org_id, s.created_by, (s.metadata->>'pool') AS pool,
           s.started_at, s.backup_s3_key, s.archive_s3_key, s.snap_refs_rootfs_key,
           extract(epoch from s.lifecycle_claimed_at)::text AS claim,
           -- A claim is also fresh while its relocation fetch_snap is still open:
           -- /start keeps the claim for a copy that outlives the inline wait
           -- (startWhenRelocated), and fetch_snap is not a lifecycle op, so
           -- nothing else would explain a claim older than the grace. And for 15
           -- seconds after its end: the waiter looks once a second, and moves the
           -- row on then. Without one (a control-plane restart) the claim goes
           -- back after them.
           -- No upper bound. NOW() is when this statement began and its snapshot
           -- comes after planning, so a claim can be visible here with a later
           -- timestamp than NOW(). That is the freshest claim there is: read as
           -- stale, it reverted a start 20 ms before its command landed. PROD
           -- 2026-11-06 22:34:17, sbx_01M6SFYS1HFJ6KR7ZTHRE6GKXC: the host
           -- finished the start, the row said stopped, /start hung for 30 s.
           ((s.lifecycle_claimed_at IS NOT NULL
             AND s.lifecycle_claimed_at >= NOW() - (${START_CLAIM_GRACE_MS} || ' milliseconds')::INTERVAL)
            OR (s.lifecycle_claimed_at IS NOT NULL AND EXISTS (
                  SELECT 1 FROM ${hostCommands} f
                   WHERE f.sandbox_id = s.id AND f.op = 'sandbox.fetch_snap'
                     AND (f.status IN ('pending', 'in_progress') OR f.finished_at >= NOW() - INTERVAL '15 seconds')
                     AND f.created_at >= s.lifecycle_claimed_at))) AS claim_fresh,
           (s.lifecycle_claimed_at IS NOT NULL AND l.created_at < s.lifecycle_claimed_at) AS cmd_predates_claim,
           (h.last_heartbeat IS NOT NULL AND h.last_heartbeat > NOW() - INTERVAL '90 seconds') AS host_fresh,
           (l.finished_at IS NOT NULL AND l.finished_at < NOW() - INTERVAL '3 minutes')        AS cmd_settled
      FROM ${sandboxes} s
      LEFT JOIN latest l ON l.sandbox_id = s.id
      LEFT JOIN ${hosts} h ON h.id = s.host_id
     WHERE s.state IN ('stopping','starting','resuming')
       AND s.deleted_at IS NULL
       AND s.org_id <> ${BUILDER_ORG_ID}
       -- Region scope: this pass pingInvm-dials the guest to truth-source it; a
       -- foreign-region CP can't reach it and would false-converge. Single-region
       -- → regionScope=true (no-op). rh: h is the LEFT JOIN used for host_fresh.
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       -- Or no command at all: a start or a resize claims the row before it queues one, and the commands of a box that
       -- lay still for 7 days are purged. Only 'starting' under a claim: a fork waits in 'resuming' without a command.
       AND (l.status IN ${TERMINAL_STATUS_SQL}
            OR (l.id IS NULL AND s.state = 'starting' AND s.lifecycle_claimed_at IS NOT NULL))
       ${onlySandbox}
  `) as any[];
  return rows;
}

/**
 * Act on the start, stop or restore a selected row was judged by, never on a
 * later one. The pass reads its rows at once, then handles them one after another
 * and pings guests on the way: by now the host may have reported after all, or the
 * owner started, stopped or restored the sandbox again. Every start and restore
 * stamps a claim of its own, and every one of them has its own command.
 *
 * `act` runs on the locked row, in one transaction with all it writes: the state,
 * the room it gives back and the command it queues. false = nothing was written:
 * the row has moved on, or the write failed. The next pass looks afresh.
 */
async function ifUnchanged(row: any, act: (tx: any) => Promise<void>): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const [same] = await tx.execute(sql`
        SELECT 1 FROM ${sandboxes}
         WHERE id = ${row.id} AND state = ${row.state} AND deleted_at IS NULL
           AND host_id IS NOT DISTINCT FROM ${row.host_id}
           AND extract(epoch from lifecycle_claimed_at)::text IS NOT DISTINCT FROM ${row.claim}
         FOR UPDATE`) as any[];
      if (!same) return false;
      // A statement of its own: it has to see what was committed while the lock was waited for.
      const [latest] = await tx.execute(sql`
        SELECT id FROM ${hostCommands} WHERE sandbox_id = ${row.id} AND op IN ${LIFECYCLE_OPS_SQL}
         ORDER BY created_at DESC, id DESC LIMIT 1`) as any[];
      if ((latest?.id ?? null) !== row.cmd_id) return false;
      await act(tx);
      return true;
    });
  } catch (e: any) {
    console.warn(`[reconciler] stuck ${row.state} ${row.id}: not converged this pass (${e?.message ?? e})`);
    return false;
  }
}

// Exported with the selection helper so the integration replay exercises the
// exact production write, without running the reconciler over unrelated test
// fixtures. true means there is nothing left to judge: the stale claim was
// reverted to stopped, or the row has moved on since it was read.
export async function revertStaleStartWithoutCommand(row: any): Promise<boolean> {
  if (!shouldRevertStartWithoutCommand(row)) return false;
  const id: string = row.id;
  const last = row.cmd_id ? `${row.cmd_status} ${row.cmd_op}` : 'none';
  const msg = `reconcile: ${row.state} with no start command in existence (latest lifecycle cmd: ${last}) — reverted, data intact`;
  const reverted = await ifUnchanged(row, async (tx) => {
    await tx.execute(sql`UPDATE ${sandboxes} SET state='stopped', error_message=COALESCE(error_message, ${msg}), stopped_at=COALESCE(stopped_at, NOW()) WHERE id=${id}`);
  });
  if (reverted) console.log(`[reconciler] ${row.state} w/ no start cmd (last was ${last}) → stopped (data intact, no delete): ${id}`);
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
    const releaseAndMaybeReap = async (tx: any, why: string) => {
      if (!row.host_id) return;
      await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
      if (neverHeldData(row)) {
        await enqueueHostCommand({ destroys: 'reconciler-stuck-start-reap', hostId: row.host_id, sandboxId: id, op: 'sandbox.delete', payload: { sandboxId: id } }, tx);
        return;
      }
      console.warn(`[reconciler] ${why} ${id}: capacity released, host artifacts KEPT (row has data) — no sandbox.delete`);
    };
    const redriveStop = async (why: string) => {
      if (!row.host_id) return;
      const queued = await ifUnchanged(row, async (tx) => {
        await enqueueHostCommand({ hostId: row.host_id, sandboxId: id, op: 'sandbox.stop', payload: { sandboxId: id } }, tx);
      });
      if (!queued) return;
      wakeHost(row.host_id);
      console.log(`[reconciler] stuck stopping (${why}) → re-enqueued stop: ${id}`);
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
    // …and a FRESH claim in that hand-off has nothing here to judge. The ping
    // below would measure a VM nobody has asked for yet, and cmd_settled the age
    // of the command before the claim. 2026-09-25: 17 of 2,924 prod starts were
    // failed this way, each 1-7 s after its POST /start. The host booted every
    // one; the heartbeat then called the failed-start row stale and the host
    // killed the fresh VM, which Kortix reported as a lost runtime.
    if (startInHandOff(row)) {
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
        const reverted = await ifUnchanged(row, async (tx) => {
          await tx.execute(sql`UPDATE ${sandboxes} SET state='stopped', error_message=COALESCE(error_message, ${msg}), stopped_at=NOW() WHERE id=${id}`);
        });
        if (reverted) console.log(`[reconciler] resuming w/ failed restore cmd (${row.cmd_status}) → stopped (data intact, no delete): ${id}`);
        continue;
      }
      const failed = await ifUnchanged(row, async (tx) => {
        await tx.execute(sql`UPDATE ${sandboxes} SET state='failed-start', error_message=COALESCE(error_message, ${msg}), stopped_at=COALESCE(stopped_at, NOW()) WHERE id=${id}`);
        await releaseAndMaybeReap(tx, 'failed start cmd');
      });
      if (!failed) continue;
      if (row.host_id) wakeHost(row.host_id);   // its delete, if one was queued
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
        await redriveStop('host fresh, guest unreachable');
        continue;
      }
      ping = 'guest-dead'; // starting/resuming: boot never reached the guest → fail it below
    }
    if (row.state === 'stopping') {
      if (ping === 'alive') {
        // The stop never took effect; re-drive it. The fresh (pending) cmd
        // means we won't re-match next cycle until it too goes terminal.
        await redriveStop('guest alive');
      } else {
        let conv: any;
        if (!await ifUnchanged(row, async (tx) => {
          [conv] = await tx.execute(sql`UPDATE ${sandboxes} SET state='stopped', stopped_at=NOW() WHERE id=${id} AND state='stopping' RETURNING stopped_at`) as any[];
          // With the transition, and only for it: a stop the host finished first gave this room back itself.
          if (row.host_id) await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
        })) continue;
        // 'stopping' IS a compute state (billingFinalize's COMPUTE_STATES), and
        // this is the running -> stopped transition for a box whose host never
        // reported one — so it is the stop flush, and nothing else will run it.
        // Prod has wedged rows here for ~11 h; converging them without a flush
        // discarded every second since the last sample.
        await settleTransition({
          id, orgId: row.org_id, userId: row.created_by ?? null,
          cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb,
          endAt: new Date(conv.stopped_at), computeUntil: true,
          pool: String(row.pool ?? '') === 'true', label: 'stuck-stopping converge',
        });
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
        // A relocation's origin copy is no longer a fallback either: the next
        // heartbeat there reaps it (relocationOrigin.ts). Nor is the image's CPU
        // record: that image is used (cpuFeatures.ts).
        const runs = await ifUnchanged(row, async (tx) => {
          await tx.execute(sql`UPDATE ${sandboxes} SET state='running', started_at=NOW(), snap_refs_capture_token='ran:' || snap_capture_token, relocation_origin_host_id=NULL, stop_cpu_features=NULL, stop_kernel_release=NULL WHERE id=${id}`);
        });
        if (runs) console.log(`[reconciler] stuck ${row.state} (guest alive) → running: ${id}`);
      } else if (row.cmd_op === 'sandbox.restore') {
        // A stuck in-place restore whose guest never came up reverts to 'stopped'
        // (rootfs + snapshot intact), NOT failed-start+delete — same non-destructive
        // rule as the failed-cmd branch above. Capacity self-heals via row state.
        const msg = `reconcile: stuck restore, guest dead`;
        const reverted = await ifUnchanged(row, async (tx) => {
          await tx.execute(sql`UPDATE ${sandboxes} SET state='stopped', error_message=COALESCE(error_message, ${msg}), stopped_at=NOW() WHERE id=${id}`);
        });
        if (reverted) console.log(`[reconciler] stuck restore (guest dead) → stopped (data intact, no delete): ${id}`);
      } else {
        // Reached only with a DONE start-class cmd (the START_OPS gate above) —
        // a genuinely mid-start box whose guest never answered. "Guest dead" is
        // still not "data worthless": the rootfs and the stop-snap it booted from
        // are on that host. So the mark frees the capacity and the delete is
        // proof-gated (releaseAndMaybeReap).
        const msg = `reconcile: stuck ${row.state}, guest dead`;
        const failed = await ifUnchanged(row, async (tx) => {
          await tx.execute(sql`UPDATE ${sandboxes} SET state='failed-start', error_message=COALESCE(error_message, ${msg}), stopped_at=COALESCE(stopped_at, NOW()) WHERE id=${id}`);
          await releaseAndMaybeReap(tx, 'stuck start, guest dead');
        });
        if (!failed) continue;
        if (row.host_id) wakeHost(row.host_id);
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
/** RESTORABLE for the aliased `sandboxes s` row in reconcileStuckArchive. */
const RESTORABLE_S = restorable('s');

export async function reconcileStuckArchive(): Promise<void> {
  const un = await db.execute(sql`
    WITH latest AS (${latestCmdCte(sql`('unarchiving')`, sql`('sandbox.unarchive')`, ['host_id', 'created_at', 'status'])})
    UPDATE ${sandboxes} s
       SET state = CASE WHEN l.status = 'done' THEN 'stopped' ELSE 'archived' END
      FROM latest l
     WHERE s.id = l.sandbox_id AND s.state = 'unarchiving' AND s.deleted_at IS NULL
       AND s.host_id = l.host_id
       AND (s.lifecycle_claimed_at IS NULL OR l.created_at >= s.lifecycle_claimed_at)
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
    RETURNING s.id, s.state
  `) as any[];
  const ar = await db.execute(sql`
    WITH latest AS (${latestCmdCte(sql`('archiving')`, sql`('sandbox.archive')`, ['host_id', 'created_at', 'status', 'error_message'])})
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
             -- The local files are gone, but a complete stop-snapshot in the CAS is
             -- the copy a re-placed resume and sandbox.unarchive rebuild from. The
             -- row is a restorable archive, not a loss (prod 2026-10-11..14: all 21
             -- rows this branch deleted held one). 'archived' also ends the loop:
             -- auto-archive and disk-pressure never pick an archived row.
             WHEN l.error_message ILIKE '%cannot stat%' AND ${snapRefsRestorable('s')} THEN 'archived'
             WHEN l.error_message ILIKE '%cannot stat%' THEN 'failed-start'
             ELSE 'stopped'
           END,
           -- DESTROY(reconciler-archive-source-gone): guarded by RESTORABLE_S. Tombstone
           -- only when nothing can restore the box: no CAS stop-snapshot, no
           -- completed S3 backup, and no archive tarball from an earlier archive
           -- (a failed-start row with archive_s3_key is unarchived by /start;
           -- storageLeakReap.ts reaps the backup of an archived box that holds
           -- one, so the tarball must count here on its own).
           -- "Unrecoverable" is a claim about the LOCAL files.
           deleted_at = CASE
             WHEN l.status <> 'done' AND l.error_message ILIKE '%cannot stat%' AND NOT ${RESTORABLE_S}
                  AND s.archive_s3_key IS NULL THEN NOW()
             ELSE s.deleted_at END,
           stopped_at = COALESCE(s.stopped_at, NOW()),
           -- The archive's age for the memory drop (archiveMemoryDrop.ts), on
           -- both arms that land 'archived' above, as the completion stamps it.
           archived_at = CASE
             WHEN l.status = 'done' THEN NOW()
             WHEN l.error_message ILIKE '%cannot stat%' AND ${snapRefsRestorable('s')} THEN NOW()
             ELSE s.archived_at END,
           error_message = CASE
             WHEN l.status <> 'done' AND l.error_message ILIKE '%cannot stat%' AND ${snapRefsRestorable('s')}
               THEN 'archive source gone on host; kept as archived — restorable from its CAS stop-snapshot'
             WHEN l.status <> 'done' AND l.error_message ILIKE '%cannot stat%' AND ${RESTORABLE_S}
               THEN 'archive source gone on host; kept (not deleted) — restorable from its completed S3 backup'
             WHEN l.status <> 'done' AND l.error_message ILIKE '%cannot stat%' AND s.archive_s3_key IS NOT NULL
               THEN 'archive source gone on host; kept (not deleted) — restorable from its earlier archive tarball'
             WHEN l.status <> 'done' AND l.error_message ILIKE '%cannot stat%'
               THEN 'archive failed: sandbox files no longer exist on host (data lost) — terminalized to stop the retry loop'
             ELSE s.error_message END
      FROM latest l
     WHERE s.id = l.sandbox_id AND s.state = 'archiving' AND s.deleted_at IS NULL
       AND s.host_id = l.host_id
       AND (s.lifecycle_claimed_at IS NULL OR l.created_at >= s.lifecycle_claimed_at)
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
       -- don't mint an unusable archived row: only converge to 'archived' when
       -- the S3 key actually landed (lost stateUpdate may have dropped it) --
       -- OR when a complete stop-snapshot in the CAS makes the row restorable
       -- without one. sandbox.archive now SKIPS the tarball when those refs are
       -- present and verified, so "no archive_s3_key" is no longer the same
       -- thing as "unusable archive". Without this clause every skipped archive
       -- whose completion was lost would strand in 'archiving' for ever, which
       -- is the exact case this sweep exists to converge.
       AND (l.status <> 'done' OR s.archive_s3_key IS NOT NULL OR ${snapRefsRestorable('s')})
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
            -- An archived sandbox whose master copy is reachable: the tarball,
            -- or a complete stop-snapshot in the CAS. Without the second arm the
            -- tarball reaper would null archive_s3_key and STOP these rows being
            -- reaped, leaving a replica row claiming a warm local copy that
            -- sandbox.archive already removed — the LIE described above, which
            -- routes a cross-host resume to a host with nothing and silently
            -- takes the cold path. Latent today (sandbox_replicas is empty in
            -- prod, replica creation is still disabled) and wrong the day it is
            -- not.
            OR (s.state = 'archived'
                AND (s.archive_s3_key IS NOT NULL OR ${snapRefsRestorable('s')}))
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
  const drifted = sql`s.deleted_at IS NOT NULL
       AND s.state <> 'deleted'
       AND NOT EXISTS (
             SELECT 1 FROM ${hostCommands} hc
              WHERE hc.sandbox_id = s.id
                AND hc.finished_at IS NULL)
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))`;
  const rows = await db.execute(sql`SELECT s.id FROM ${sandboxes} s WHERE ${drifted}`) as Array<{ id: string }>;
  for (const { id } of rows) {
    // Both or neither: no pass looks at a row that is 'deleted' already, so one
    // whose command was lost would stay without. One transaction a row: one that
    // fails holds back no other, and is tried again in the next cycle.
    try {
      const row = await db.transaction(async (tx) => {
        const [r] = await tx.execute(sql`
          UPDATE ${sandboxes} s
             SET state = 'deleted', stopped_at = COALESCE(s.stopped_at, NOW())
           WHERE s.id = ${id} AND ${drifted}
          RETURNING s.host_id
        `) as Array<{ host_id: string | null }>;
        if (r?.host_id) {
          await enqueueHostCommand({
            destroys: 'reconciler-drifted-tombstone',
            hostId: r.host_id, sandboxId: id, op: 'sandbox.delete',
            payload: { sandboxId: id },
          }, tx);
        }
        return r;
      });
      if (!row) continue;
      if (row.host_id) wakeHost(row.host_id);
      console.log(`[reconciler] drift: deleted_at set + live state → deleted (purge enqueued): ${id}`);
    } catch (e: any) {
      console.warn(`[reconciler] drift: ${id} is still to be set to deleted: ${e?.message ?? e}`);
    }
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
//
// EVERY RESTORE ENDS. A retry needs a host that has not failed it, and a region
// with one eligible host has none: the row kept its capacity, its 'restoring'
// refused every new restore, and once the failed command aged out of
// host_commands (7 days) this pass no longer saw it at all. So the retries also
// have RESTORE_RETRY_WINDOW_MS from the first failure (metadata.restoreFailedSince,
// cleared with the host list by the next restore), and a restore whose command is
// gone counts as failed. So does one its host has not picked up in
// RESTORE_PICKUP_MS, lost or heartbeating without polling. Only a command still
// 'pending': one a host has claimed may be running, whatever the host's
// heartbeat says, and ends by its report or its visibility timeout.
const RESTORE_RETRY_WINDOW_MS = 30 * 60 * 1000;
const RESTORE_PICKUP_MS = 10 * 60 * 1000;
/** `metadata` without the last restore's failures: what a new restore starts from. */
const freshRestoreMetadata = () => sql`COALESCE(metadata, '{}'::jsonb) - 'restoreFailedHosts' - 'restoreFailedSince'`;

export async function reconcileRestoringFailures(): Promise<void> {
  const maxAttempts = parseInt(process.env.PT_RESTORE_MAX_ATTEMPTS ?? '3');
  const rows = await db.execute(sql`
    WITH latest AS (${latestCmdCte(sql`('restoring')`, sql`('sandbox.restore_from_backup')`, ['id', 'status', 'error_message', 'created_at'])})
    SELECT s.id, s.org_id, s.host_id, s.cpu, s.ram_mb, s.burst_ram_mb, s.disk_gb, s.gpus, s.gpu_type, s.region, s.runtime,
           s.template_id, s.backup_s3_key,
           s.metadata, extract(epoch from s.lifecycle_claimed_at)::text AS claim, l.id AS cmd_id, l.status AS cmd_status,
           CASE WHEN l.id IS NULL THEN 'its restore command is no longer recorded'
                WHEN l.status = 'pending' THEN ${`its host did not pick the restore up in ${RESTORE_PICKUP_MS / 60_000} minutes`}
                ELSE l.error_message END AS error_message
      FROM ${sandboxes} s
      LEFT JOIN latest l ON l.sandbox_id = s.id
     WHERE s.state = 'restoring'
       AND s.deleted_at IS NULL
       -- Region scope: the retarget UPDATE below is NOT state-guarded, so two
       -- regional reconcilers would both reschedule the same row onto two hosts
       -- (double restore). Scoping to the target host's region partitions it —
       -- the failover placed it in-region. Single-region → regionScope=true.
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND (l.id IS NULL OR l.status IN ${TERMINAL_STATUS_SQL}
            -- No verdict on a host's silence this process was not up to hear (heardSilenceFor).
            OR (${heardSilenceFor(RESTORE_PICKUP_MS)} AND l.status = 'pending'
                AND l.created_at < NOW() - (${RESTORE_PICKUP_MS / 1000} || ' seconds')::INTERVAL))
     LIMIT 50
  `);
  if (!(rows as any[]).length) return;

  const { recordHostEvent } = await import('./hostEvents');
  const { schedule } = await import('./scheduler');
  const { templates: tpl } = await import('./db/schema');

  for (const row of (rows as any[])) {
    // This restore, not a later one of the same sandbox.
    const sameRestore = and(eq(sandboxes.id, row.id), eq(sandboxes.state, 'restoring'), isNull(sandboxes.deletedAt),
      sql`${sandboxes.hostId} IS NOT DISTINCT FROM ${row.host_id}`,
      sql`extract(epoch from ${sandboxes.lifecycleClaimedAt})::text IS NOT DISTINCT FROM ${row.claim}`);
    // A command read as 'pending' is taken from its host in the transaction that acts on it, and only while it still
    // is: a host that polled since is running the restore, so nothing here may move the sandbox.
    const takeUnclaimed = async (tx: any) => {
      if (row.cmd_status !== 'pending') return;
      const taken = await tx.execute(sql`
        UPDATE ${hostCommands} SET status = 'failed', finished_at = NOW(), error_message = ${row.error_message}
         WHERE id = ${row.cmd_id} AND status = 'pending' RETURNING id`) as any[];
      if (!taken.length) throw new Error('its host has picked the restore up meanwhile');
    };
    const md = (row.metadata ?? {}) as any;
    const failedSince = Number(md.restoreFailedSince) || Date.now();
    const expired = Date.now() - failedSince >= RESTORE_RETRY_WINDOW_MS;
    const failedHosts: string[] = Array.isArray(md.restoreFailedHosts) ? md.restoreFailedHosts : [];
    if (row.host_id && !failedHosts.includes(row.host_id)) failedHosts.push(row.host_id);
    const lastError = row.error_message ?? '(no error_message)';
    // `metadata || $jsonb` merges atomically in Postgres — preserves any
    // other fields a concurrent writer set on this row (tags, last_activity,
    // pool flags, etc.) while we overwrite only restoreFailedHosts. Read-
    // mutate-write would clobber those concurrent writes silently.
    const mdPatch = JSON.stringify({ restoreFailedHosts: failedHosts, restoreFailedSince: failedSince });
    // An org whose GPU access ended starts nothing: the restore ends here, its GPU free for others.
    const noGpuAccess = !!await gpuAccessRefusal({ orgId: row.org_id, gpus: row.gpus });
    // Nor does one past its GPU limit, which was lowered under the restore: this one holds its GPU already.
    const atLimit = noGpuAccess || expired || failedHosts.length >= maxAttempts ? null : await gpuLimitReached(row);
    const why = noGpuAccess ? 'stopped, GPU access is off for this organization'
      : atLimit ? `stopped, ${atLimit}`
      : failedHosts.length >= maxAttempts ? `exhausted ${failedHosts.length} hosts`
      : `found no other host in ${RESTORE_RETRY_WINDOW_MS / 60_000} minutes`;

    if (failedHosts.length >= maxAttempts || expired || noGpuAccess || atLimit) {
      let flipped = false;
      try {
        const endedAt = new Date();
        await db.transaction(async (tx) => {
          // NO deletedAt. Three hosts failing one restore is far more often one
          // bad S3 object / kernel / CAS condition than three independent
          // verdicts on the data — and the backup this failed to restore is
          // still sitting in S3, un-purged, which is the definition of "not
          // worthless". Marking releases the capacity; the tombstone was what
          // then 404'd /restore-from-backup and fed the 30-day S3 reaper, so the
          // operator's one remaining lever was removed by the failure itself.
          //
          // Only while the row is still the restore read above, on the same
          // host: the SELECT is stale by now, and a DELETE or a restore that
          // went on elsewhere owns the row (and its capacity) from then on.
          const moved = await tx.update(sandboxes).set({
            state: 'failed-start',
            errorMessage: (failedHosts.length >= maxAttempts && !noGpuAccess
              ? `restore_from_backup exhausted ${failedHosts.length} hosts` : `restore_from_backup ${why}`) + `; last error: ${lastError}`
              + ' (backup KEPT in S3 — retry with POST /v1/sandboxes/:id/restore-from-backup)',
            stoppedAt: endedAt,
            metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb ${atLimit ? sql`|| ${gpuLimitEndedMark(sql`${endedAt.toISOString()}::timestamptz`)}` : sql``}`,
          }).where(sameRestore).returning({ id: sandboxes.id });
          flipped = moved.length > 0;
          if (flipped) await takeUnclaimed(tx);
          if (flipped && row.host_id) {
            await releaseCapacity(row.host_id, row.cpu, guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), row.disk_gb, row.gpus ?? 0, tx);
          }
        });
      } catch (e: any) {
        console.warn(`[reconciler] restore-terminal for ${row.id} failed: ${e?.message ?? e}`);
        continue;
      }
      if (!flipped) continue;
      if (atLimit) {
        await recordGpuLimit(row, `restore ${why}`);
        continue;
      }
      recordHostEvent({
        hostId: row.host_id ?? 'unknown',
        sandboxId: row.id,
        kind: 'restore_failed_terminal',
        severity: 'error',
        message: `restore ${why}`,
        context: { failedHosts, lastError },
      });
      continue;
    }

    // The window opens at the first failure, not at the first retry that finds a host.
    if (!md.restoreFailedSince) await db.execute(sql`
      UPDATE ${sandboxes} SET metadata = COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb
       WHERE ${sameRestore}`);
    // Pick a fresh host. Skip if none available; we'll try next cycle, until the window closes.
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) continue;
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(row.id, db);
    const sched = await schedule({
      // Stay in the sandbox's host pool (src/hostPools.ts): a pooled box moves
      // within its pool (spilling only if its fallback allows), an unpooled one
      // never lands on a dedicated host.
      ...(await poolPlacementForSandbox(row.id, db)),
      cpu: row.cpu, ramMb: guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), diskGb: row.disk_gb, gpus: row.gpus ?? 0, gpuType: row.gpu_type,
      // Re-place onto a host that can RUN this backend, not merely fit it.
      runtime: row.runtime,
      excludeHostIds: failedHosts,
      region: normalizeToPublicRegion(row.region) ?? undefined,   // stay in-region (region-local S3/volumes)
      minSecretPolicyV,
      // Only a host that boots the template's guest kernel (guestKernel.ts).
      guestKernel: tplRow.guestKernel,
    });
    if (!sched) continue;
    const prevHostId = row.host_id;
    // Atomic: release old capacity, retarget the row, enqueue the new cmd.
    // If anything throws, the tx rolls back so we don't end up with split
    // bookkeeping (old host's capacity released but row still pointing at
    // it; or a pending cmd on a host the row no longer references).
    try {
      await db.transaction(async (tx) => {
        // Of the backup it was read with: a newer one is restored by the next pass, which reads it.
        const [locked] = await tx.select({ id: sandboxes.id }).from(sandboxes)
          .where(and(sameRestore, sql`${sandboxes.backupS3Key} IS NOT DISTINCT FROM ${row.backup_s3_key}`)).for('update');
        if (!locked) {
          throw new Error('sandbox restore generation changed before retry admission');
        }
        await takeUnclaimed(tx);
        if (prevHostId) {
          await releaseCapacity(prevHostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
        }
        await tx.update(sandboxes).set({
          hostId: sched.hostId,
          vsockCid: sched.vsockCid,
          internalIp: null,
          errorMessage: null,
          lifecycleClaimedAt: sql`NOW()`,
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
        }).where(eq(sandboxes.id, row.id));
        await enqueueHostCommand({
          hostId: sched.hostId,
          sandboxId: row.id,
          op: 'sandbox.restore_from_backup',
          payload: {
            sandboxId: row.id, s3Key: row.backup_s3_key, vsockCid: sched.vsockCid,
            cpu: row.cpu, ramMb: guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), gpus: row.gpus ?? 0,
            kernelPath: (tplRow as any).kernelPath,
          },
        }, tx);
      });
      // POST-COMMIT WAKE: the enqueue above is inside the transaction, so
      // enqueueHostCommand stays silent (the row is invisible until COMMIT). Signal here.
      wakeHost(sched.hostId);
    } catch (e: any) {
      await releaseCapacity(sched.hostId, row.cpu, guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), row.disk_gb, row.gpus ?? 0).catch(() => {});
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
const BOOT_RETRYABLE_RE = /in-VM agent didn'?t respond|vsock.*(unreachable|no such file)|ch api\.sock never|reflink capacity exhausted|gpu_host_unsupported|gpu_type_mismatch/i;
export async function reconcileFailedColdBoots(): Promise<void> {
  const maxAttempts = parseInt(process.env.PT_BOOT_MAX_ATTEMPTS ?? '3');
  if (maxAttempts <= 0) return;
  // Only rows whose LATEST creating cmd was a plain cold-boot create (not
  // restore/clone/fork) and is terminal, that are still failed-start and NOT
  // yet user-deleted-for-good (we set deleted_at ourselves only on exhaustion,
  // and we scan a bounded recent window so we never resurrect an old row).
  const rows = await db.execute(sql`
    WITH latest AS (${latestCmdCte(sql`('failed-start')`, sql`('sandbox.create','sandbox.restore_clone')`, ['op', 'status', 'error_message'])})
    SELECT s.id, s.host_id, s.cpu, s.ram_mb, s.burst_ram_mb, s.disk_gb, s.gpus, s.gpu_type, s.region, s.vsock_cid, s.runtime,
           s.org_id, s.template_id, s.env_vars, s.metadata, s.error_message,
           s.started_at, s.backup_s3_key, s.archive_s3_key, s.snap_refs_rootfs_key,
           ${FAILURE_SQL} AS failure,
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
       AND NOT ${GPU_LIMIT_ENDED_SQL}
       -- Only a sandbox that never ran. The latest CREATE is not the latest
       -- command: a box created hours ago whose resume or unarchive just
       -- failed matched too, and was cold-booted from its template on another
       -- host, its own disk and memory discarded (and its volume mounts left
       -- pointing at the host the failed start had chosen).
       AND s.started_at IS NULL
       AND s.archive_s3_key IS NULL
       AND s.snap_refs_rootfs_key IS NULL
       -- An org whose GPU access ended starts nothing: its sandboxes stay as they are, restorable once access is back.
       AND ${gpuBootAllowedSql()}
       -- A create with a gpu_type was admitted for the host its template is pinned to, and goes to no other.
       AND (s.gpu_type IS NULL OR NOT EXISTS (
             SELECT 1 FROM templates t WHERE t.id = s.template_id AND t.host_id IS NOT NULL))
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
      const ended = await db.update(sandboxes).set({
        errorMessage: `cold-boot exhausted ${failedHosts.length} host(s); last error: ${String(lastError).slice(0, 300)}`,
        ...(neverHeldData(row) ? { deletedAt: new Date() } : {}),
        metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
      }).where(sameFailure(row)).returning({ id: sandboxes.id }).catch(() => []);
      if (ended.length) recordHostEvent({
        hostId: row.host_id ?? 'unknown', sandboxId: row.id,
        kind: 'boot_failed_terminal', severity: 'error',
        message: `cold-boot exhausted ${failedHosts.length} host(s)`,
        context: { failedHosts, lastError: String(lastError).slice(0, 300) },
      });
      continue;
    }

    const endAtLimit = (ex: any, why: string) => endAtGpuLimit(ex, row,
      `not booted on another host: ${why}. Stop a sandbox with GPUs, then create this one again`);
    let atLimit = await gpuLimitReached(row);
    if (atLimit) {
      if (await endAtLimit(db, atLimit)) await recordGpuLimit(row, `failed boot not retried on another host: ${atLimit}`);
      continue;
    }

    // Pick a host that hasn't already failed this boot.
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) continue;
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(row.id, db);
    // The guest's RAM: a burst RAM create's retry boots at its burst_ram_mb again (scheduler.ts guestRamMb).
    const guestRam = guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null });
    const sched = await schedule({
      // Stay in the sandbox's host pool (src/hostPools.ts): a pooled box moves
      // within its pool (spilling only if its fallback allows), an unpooled one
      // never lands on a dedicated host.
      ...(await poolPlacementForSandbox(row.id, db)),
      cpu: row.cpu, ramMb: guestRam, diskGb: row.disk_gb, gpus: row.gpus ?? 0, gpuType: row.gpu_type,
      // Re-place onto a host that can RUN this backend, not merely fit it.
      runtime: row.runtime,
      excludeHostIds: failedHosts,
      region: normalizeToPublicRegion(row.region) ?? undefined,   // stay in-region (region-local S3/volumes)
      minSecretPolicyV,
      // A cold boot from the template: only a host that boots its guest kernel
      // (guestKernel.ts). With none free the row stays failed-start.
      guestKernel: tplRow.guestKernel,
    });
    if (!sched) continue; // no other host free this cycle — try again next cycle
    const prevHostId = row.host_id;
    let claimed = false, ended = false;
    try {
      claimed = await db.transaction(async (tx) => {
        atLimit = await gpuLimitReachedLocked(tx, row); // the last GPU can be taken since the check above
        if (atLimit) { ended = await endAtLimit(tx, atLimit); return false; }
        // Flip state so a stale duplicate completion from the OLD host can't
        // win against the retry (the state WHERE guards the update).
        const moved = await tx.update(sandboxes).set({
          state: 'provisioning',
          hostId: sched.hostId,
          vsockCid: sched.vsockCid,
          internalIp: null,
          errorMessage: null,
          stoppedAt: null,
          lifecycleClaimedAt: sql`NOW()`,
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
        }).where(sameFailure(row)).returning({ id: sandboxes.id });
        if (!moved.length) return false; // someone else moved it, or it failed again — skip enqueue
        await enqueueHostCommand({
          hostId: sched.hostId,
          sandboxId: row.id,
          op: 'sandbox.create',
          payload: {
            sandboxId: row.id, cpu: row.cpu, ramMb: guestRam, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
            // The retry is the create's cold boot again: the org's burst vCPUs for its template (seedBaker.ts).
            ...burstColdPayloadFor(row.org_id, tplRow, row.cpu, row.gpus, row.runtime),
            vsockCid: sched.vsockCid,
            kernelPath: (tplRow as any).kernelPath, rootfsPath: (tplRow as any).rootfsPath,
            envVars: row.env_vars ?? {},
            templateId: (tplRow as any).id,
            manifestS3Key: (tplRow as any).manifestS3Key ?? undefined,
            totalSizeBytes: (tplRow as any).totalSizeBytes ?? undefined,
          },
        }, tx);
        return true;
      });
    } catch (e: any) {
      console.warn(`[reconciler] boot-retry for ${row.id} failed: ${e?.message ?? e}`);
    }
    if (!claimed) {
      await releaseCapacity(sched.hostId, row.cpu, guestRam, row.disk_gb, row.gpus ?? 0).catch(() => {});
      if (ended) await recordGpuLimit(row, `failed boot not retried on another host: ${atLimit}`);
      continue;
    }
    // POST-COMMIT WAKE: the enqueue above runs inside the transaction, so
    // enqueueHostCommand stays silent (row invisible until COMMIT). Signal here.
    wakeHost(sched.hostId);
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
const BUILD_CAPACITY_WAIT_MS = safeIntEnv('PT_BUILD_CAPACITY_WAIT_MS', 20 * 60_000, { min: 60_000, max: 6 * 3600_000 });

// Exported for the integration test harness (reconciler.buildhostloss.int.test.ts),
// same rationale as reconcileStuckTransitions above.
export async function reconcileWedgedTemplateBuilds(): Promise<void> {
  // No host-loss verdict on silence this CP did not hear (see listeningSinceMs).
  if (!heardSilenceFor(HOST_LOST_GRACE_MS)) return;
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
       AND NOT ${waitsForAHost('h')} -- reconcileQueuedBuilds' and failBuildsWithoutHost's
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
      return typeof v === 'string' ? v.length > 0 : !!v && Object.keys(v).length > 0;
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
    const needs = hostNeeds(row.payload);
    const host = budgetLeft && !carriedSecret
      ? await pickHealthyBuildHost(replacementRegion, deadHostId, {
          ...needs, avoidHostIds: [...needs.avoidHostIds, ...await lineageAvoidHosts(row.org_id, row.template_name)],
        })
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
// don't race a healthy build during the gap between its two cmd enqueues;
// builds driven by ANY process are excluded by their metadata.builderAliveAt
// heartbeat (seedBaker.ts stampBuilderAlive), which stops when that process
// dies. 90 s = three missed BUILDER_HEARTBEAT_MS beats.
export async function reconcileSnapshotBuilderRows(): Promise<void> {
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
       AND COALESCE((s.metadata->>'builderAliveAt')::timestamptz < NOW() - INTERVAL '90 seconds', true)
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
// Case (C) below: a delivered build that never sent a heartbeat. Longer than the
// host's 15 min build-context download, which runs before the first heartbeat.
export const PT_BUILD_START_GRACE_MS = safeIntEnv('PT_BUILD_START_GRACE_MS', 1_800_000, { min: 300_000, max: 6 * 3600_000 });
const PT_BUILD_ABANDON_TIMEOUT_MS = safeIntEnv('PT_BUILD_ABANDON_TIMEOUT_MS', 1_200_000, { min: 120_000, max: 12 * 3600_000 });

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
  // Every case below judges staleness of what the host REPORTS (output, build
  // heartbeat, first heartbeat after pickup). Reports this CP was not running to
  // receive are not staleness (see listeningSinceMs): wait out the longest window.
  if (!heardSilenceFor(Math.max(PT_BUILD_STALL_TIMEOUT_MS, PT_BUILD_ABANDON_TIMEOUT_MS, PT_BUILD_START_GRACE_MS))) return;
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
           EXTRACT(EPOCH FROM (NOW() - t.build_last_heartbeat_at))::int AS heartbeat_age_s,
           (t.build_last_heartbeat_at IS NULL AND t.build_last_output_at IS NULL) AS never_started
      FROM templates t
      JOIN ${hostCommands} hc
        ON hc.payload->>'templateId' = t.id
       AND hc.op IN ${BUILD_PRODUCING_OPS_SQL}
       AND hc.status IN ('pending', 'in_progress')
      JOIN ${hosts} h ON h.id = hc.host_id
     WHERE t.state = 'building'
       AND h.state <> 'lost'
       AND (
         -- (A) WEDGED CHILD, LIVE SUPERVISOR. The agent is still heartbeating
         -- for this build but the build itself has produced nothing: a hung
         -- fetch, a runaway RUN. The original case.
         (    t.build_last_output_at IS NOT NULL AND t.build_last_heartbeat_at IS NOT NULL
          AND t.build_last_heartbeat_at > NOW() - (${PT_BUILD_STALL_TIMEOUT_MS / 1000} || ' seconds')::INTERVAL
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
         OR (     t.build_last_output_at IS NOT NULL
              AND t.build_last_heartbeat_at < NOW() - (${PT_BUILD_ABANDON_TIMEOUT_MS / 1000} || ' seconds')::INTERVAL)
         -- (C) DELIVERED, NEVER STARTED. The host acked the build and never sent
         -- one heartbeat. With the claim capped at the host's build slots
         -- (hostCommandClaim.ts) a delivered build starts at once, so silence
         -- past the grace (which covers the context download) means it never
         -- will. Before this case nothing reaped it short of the 100 min
         -- visibility timeout (PROD 2026-10-24).
         -- Both columns NULL: an old agent's running build still streams output
         -- (build_last_output_at), so this cannot catch one.
         OR (     t.build_last_heartbeat_at IS NULL AND t.build_last_output_at IS NULL
              AND hc.status = 'in_progress' AND hc.acked_at IS NOT NULL
              AND hc.picked_at < NOW() - (${PT_BUILD_START_GRACE_MS / 1000} || ' seconds')::INTERVAL)
       )
       AND ${regionScope(sql`h.region`)}
     LIMIT 50
  `);
  if (!(rows as any[]).length) return;

  const { recordHostEvent } = await import('./hostEvents');
  const graceMin = Math.round(PT_BUILD_STALL_TIMEOUT_MS / 60_000);
  const startGraceMin = Math.round(PT_BUILD_START_GRACE_MS / 60_000);
  const neverStartedNote = `[reconcile: build delivered but no heartbeat for > ${startGraceMin} min — the host never started it]`;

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
         SET status = 'failed', finished_at = NOW(), payload = ${ENDED_PAYLOAD_SQL},
             error_message = COALESCE(error_message || ' ', '') || ${row.never_started ? neverStartedNote : `[reconcile: build produced no output for > ${graceMin} min on a live host — stalled/wedged build]`}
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
             build_logs = COALESCE(NULLIF(build_logs, ''), '') || E'\n' || ${row.never_started
               ? `${neverStartedNote} — terminalized so callers stop polling (see host_commands for the underlying command).`
               : `[reconcile] build produced no output for > ${graceMin} min while the host stayed live — terminalized as a stalled/wedged build (see host_commands for the underlying command).`}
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
      kind: row.never_started ? 'template_build_never_started' : 'template_build_stalled',
      severity: 'error',
      message: row.never_started
        ? `template ${row.template_name} build was delivered and never started (no heartbeat in ${startGraceMin} min) — terminalized to failed`
        : `template ${row.template_name} build produced no output for > ${graceMin} min on a live host — terminalized to failed`,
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
    SELECT s.id, s.org_id, s.host_id, s.template_id, s.cpu, s.ram_mb, s.burst_ram_mb, s.disk_gb, s.gpus, s.gpu_type, s.runtime,
           s.region, s.backup_s3_key,
           s.last_backup_at, s.backup_interval_min, s.snap_refs_generation, s.error_message,
           ${FAILURE_SQL} AS failure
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
       -- only it.
       AND (s.error_message LIKE '%stop-meta%'
            OR s.error_message LIKE '%A backup exists but is%')
       AND NOT ${GPU_LIMIT_ENDED_SQL}
       AND ${regionScope(sql`s.region`)}
       AND NOT ${LIVE_EXCLUSIVE_MOUNT_SQL}
       -- An org whose GPU access ended starts nothing: its sandboxes stay as they are, restorable once access is back.
       AND ${gpuBootAllowedSql()}
     LIMIT 20
  `);
  if (!(rows as any[]).length) return;

  const { schedule } = await import('./scheduler');
  const { templates: tpl } = await import('./db/schema');
  const { recordHostEvent } = await import('./hostEvents');

  for (const row of (rows as any[])) {
    const sbxId = row.id as string;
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
      }).where(sameFailure(row));
      console.warn(`[reconciler] lost stop-snap ${sbxId}: backup ${age} — refusing to auto-restore`);
      continue;
    }
    const endAtLimit = (ex: any, why: string) => endAtGpuLimit(ex, row,
      `stop snapshot was lost, so this sandbox cannot resume where it left off. Its backup was not restored: ${why}. ${FREE_A_GPU}`);
    let atLimit = await gpuLimitReached(row);
    if (atLimit) {
      if (await endAtLimit(db, atLimit)) await recordGpuLimit(row, `not restored from its backup: ${atLimit}`);
      continue;
    }

    // The template first: its guest kernel bounds the hosts this can go to.
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) {
      console.warn(`[reconciler] lost stop-snap ${sbxId}: template ${row.template_id} missing — skipping`);
      continue;
    }
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(sbxId, db);
    const sched = await schedule({
      // Stay in the sandbox's host pool (src/hostPools.ts): a pooled box moves
      // within its pool (spilling only if its fallback allows), an unpooled one
      // never lands on a dedicated host.
      ...(await poolPlacementForSandbox(sbxId, db)),
      cpu: row.cpu, ramMb: guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), diskGb: row.disk_gb, gpus: row.gpus ?? 0, gpuType: row.gpu_type,
      // Re-place onto a host that can RUN this backend, not merely fit it.
      runtime: row.runtime,
      region: normalizeToPublicRegion(row.region) ?? undefined,
      minSecretPolicyV,
      guestKernel: tplRow.guestKernel,
    });
    if (!sched) {
      console.warn(`[reconciler] lost stop-snap ${sbxId}: no capacity — will retry`);
      continue;
    }
    let claimed = false, ended = false;
    try {
      await db.transaction(async (tx) => {
        atLimit = await gpuLimitReachedLocked(tx, row); // the last GPU can be taken since the check above
        if (atLimit) { ended = await endAtLimit(tx, atLimit); return; }
        if (!await backupStillGood(tx, row, STALE_MULTIPLIER, false)) return;
        // Nothing to release: what made it 'failed-start' gave its room back.
        const moved = await tx.update(sandboxes).set({
          state: 'restoring', errorMessage: null, prevHostId: row.host_id, metadata: freshRestoreMetadata(),
          hostId: sched.hostId, vsockCid: sched.vsockCid, internalIp: null, lifecycleClaimedAt: sql`NOW()`,
        }).where(sameFailure(row)).returning({ id: sandboxes.id });
        if (!moved.length) return;
        await enqueueHostCommand({
          hostId: sched.hostId, sandboxId: sbxId, op: 'sandbox.restore_from_backup',
          payload: {
            sandboxId: sbxId, s3Key: row.backup_s3_key, vsockCid: sched.vsockCid,
            cpu: row.cpu, ramMb: guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), gpus: row.gpus ?? 0,
            kernelPath: (tplRow as any).kernelPath,
          },
        }, tx);
        claimed = true;
      });
    } catch (error: any) {
      await releaseCapacity(sched.hostId, row.cpu, guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), row.disk_gb, row.gpus ?? 0).catch(() => {});
      console.warn(`[reconciler] lost stop-snap ${sbxId}: admission failed — ${error?.message ?? error}`);
      continue;
    }
    if (!claimed) {
      await releaseCapacity(sched.hostId, row.cpu, guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), row.disk_gb, row.gpus ?? 0).catch(() => {});
      if (ended) await recordGpuLimit(row, `not restored from its backup: ${atLimit}`);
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


/** The host `h` is lost, in this region, for longer than a blip. */
const lostHostSql = () => sql`h.state = 'lost' AND ${regionScope(sql`h.region`)}
       AND h.last_heartbeat < NOW() - (${HOST_LOST_GRACE_MS / 1000} || ' seconds')::INTERVAL`;
/** The host of sandbox `id` is given up: the verdict on which reconcileLostHostSandboxes takes its sandboxes off it. */
export const onLostHostSql = (id: SQL): SQL<boolean> => (heardSilenceFor(HOST_LOST_GRACE_MS)
  ? sql<boolean>`EXISTS (SELECT 1 FROM sandboxes ls JOIN hosts h ON h.id = ls.host_id WHERE ls.id = ${id} AND ${lostHostSql()})` : sql<boolean>`false`);

/** Run `take`, which moves the sandbox off its lost host and answers the rows it took, with the end of the boots that
 *  host still held (endBootsOnLostHost). A take that found the row moved by something else, or the host back by the
 *  time it held the locks, changes nothing. The host last: a completion locks command, sandbox, host. */
async function takeOffLostHost(row: { id: string; host_id: string; gpus: number | null }, take: (tx: any) => Promise<any>): Promise<any[]> {
  const notOurs = new Error('row moved');
  try {
    return await db.transaction(async (tx) => {
      await endBootsOnLostHost(tx, row);
      const rows = await take(tx) as any[];
      if (!rows.length) throw notOurs;
      const lost = await tx.execute(sql`SELECT 1 FROM hosts h WHERE h.id = ${row.host_id} AND ${lostHostSql()} FOR SHARE`) as any[];
      if (!lost.length) throw notOurs;
      return rows;
    });
  } catch (e) {
    if (e === notOurs) return [];
    throw e;
  }
}

// §1.5 Host-loss auto-failover, extracted from cycle() so the settlement it
// now performs can be driven directly by a test. Behaviour is unchanged: the
// cycle calls it in the same place, and everything it touches was already
// module scope.
export async function reconcileLostHostSandboxes(sandboxId?: string): Promise<void> {
  // No host-loss verdict on silence this CP did not hear (see listeningSinceMs).
  if (!heardSilenceFor(HOST_LOST_GRACE_MS)) return;
  // `sandboxId` is optional and defaults to fleet-wide: production (cycle(), §1.5)
  // calls it with no argument and behaves exactly as before. It exists for the
  // same reason selectStuckTransitionRows() takes one — every branch below
  // settles an interval, i.e. WRITES BILLING ROWS, so an integration test that
  // drives this pass unscoped bills every lost-host sandbox in the database,
  // including other tenants'. The region predicate is not a scope: it is
  // satisfied by any row in the CP's own region, which is where a shared dev
  // database's foreign fixtures live too.
  const onlySandbox = sandboxId ? sql`AND s.id = ${sandboxId}` : sql``;
  const lostHost = lostHostSql();
  const ended = await reapBootsOnLostHosts(sandboxId ? sql`${lostHost} ${onlySandbox}` : lostHost);
  if (ended.length) console.warn(`[reconciler] ended ${ended.length} GPU boot(s) their lost host never answered: ${ended.slice(0, 5).join(', ')}`);
  // 1.5) Host-loss auto-failover. When a host has been state='lost' (i.e.
  // 5 min no heartbeat) for > HOST_LOST_GRACE_MS, the sandboxes on it can't
  // be recovered locally. Two paths:
  //   (a) backup_s3_key NOT NULL → schedule onto a fresh host, queue
  //       sandbox.restore_from_backup, flip state='restoring'. The user
  //       sees a brief blip but their data survives (up to the last
  //       sandbox.backup which is up to backup_interval_min stale).
  //   (b) no backup → flip to failed-start with a clear error message so
  //       the user/SDK can react. Release capacity.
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
    SELECT s.id, s.host_id, s.template_id, s.cpu, s.ram_mb, s.burst_ram_mb, s.disk_gb,
           -- created_by: billing attribution for the residual flush each branch
           -- below now performs. Without it the per-user accumulators would be
           -- blank for every host-loss settlement.
           -- A sandbox with a volume mounted exclusively is never restored from
           -- a backup: the image holds the volume as it was then, and the one
           -- writer may not go back in time. It takes the no-backup branch.
           s.gpus, s.gpu_type, s.region, s.org_id, s.created_by, CASE WHEN ${LIVE_EXCLUSIVE_MOUNT_SQL} THEN NULL ELSE s.backup_s3_key END AS backup_s3_key, s.vsock_cid,
           s.last_backup_at, s.backup_interval_min, extract(epoch from s.lifecycle_claimed_at)::text AS claim,
           -- Which backend to re-place onto. schedule() gates the host on it.
           s.runtime
      FROM ${sandboxes} s
      JOIN hosts h ON h.id = s.host_id
     WHERE s.state IN ('running', 'starting', 'resuming')
       AND s.deleted_at IS NULL
       AND s.org_id <> ${BUILDER_ORG_ID}
       AND ${lostHost}
       ${onlySandbox}
     LIMIT 50
  `);
  for (const row of (lostSbx as any[])) {
    const sbxId = row.id as string;
    const hasBackup = !!row.backup_s3_key;
    // The selection is stale by the time a branch writes: a DELETE, a stop, a move to another host or a later start
    // in between owns the row.
    const asSelected = and(eq(sandboxes.id, sbxId), isNull(sandboxes.deletedAt), eq(sandboxes.hostId, row.host_id),
      inArray(sandboxes.state, ['running', 'starting', 'resuming']),
      sql`extract(epoch from ${sandboxes.lifecycleClaimedAt})::text IS NOT DISTINCT FROM ${row.claim}`);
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
        const upd = await takeOffLostHost(row, (tx) => tx.execute(sql`
          WITH prev AS (SELECT state FROM ${sandboxes} WHERE id = ${sbxId})
          UPDATE ${sandboxes}
             SET state = 'failed-start',
                 error_message = ${`backup too stale to restore (last completed ${lastBackup ? Math.floor(ageMs / 60_000) + ' min ago' : 'never'}, interval=${row.backup_interval_min} min) — disk left INTACT on that host, backup still in S3`},
                 stopped_at = NOW()
           WHERE ${asSelected}
             AND (
               last_backup_at IS NULL
               OR last_backup_at < NOW() - (${(intervalMs * BACKUP_STALE_MULTIPLIER) / 1000} || ' seconds')::INTERVAL
             )
           RETURNING id, stopped_at, (SELECT state FROM prev) AS prev_state
        `));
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
    // An org whose GPU access ended starts nothing. The branch below marks the box and settles what it ran, all the
    // same; restorePhantomReaped brings it back from its backup if access does.
    const noGpuAccess = !!await gpuAccessRefusal({ orgId: row.org_id, gpus: row.gpus });
    // Nor does one past its GPU limit. That is final (gpuLimitEndedMark below): only the org can free a GPU.
    const atLimit = hasBackup && !noGpuAccess ? await gpuLimitReached(row) : null;
    if (hasBackup && !noGpuAccess && !atLimit) {
      // Try to schedule onto a fresh host (NOT the lost one). Skip if no
      // capacity — we'll try again next cycle.
      const { schedule } = await import('./scheduler');
      // The template first: its guest kernel bounds the hosts this can go to.
      const { templates: tpl } = await import('./db/schema');
      const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
      if (!tplRow) {
        console.warn(`[reconciler] auto-failover ${sbxId}: template ${row.template_id} missing — skipping`);
        continue;
      }
      const minSecretPolicyV = await requiredSecretPolicyVForSandbox(sbxId, db);
      const sched = await schedule({
        // Stay in the sandbox's host pool (src/hostPools.ts): a pooled box moves
        // within its pool (spilling only if its fallback allows), an unpooled one
        // never lands on a dedicated host.
        ...(await poolPlacementForSandbox(sbxId, db)),
        cpu: row.cpu, ramMb: guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), diskGb: row.disk_gb, gpus: row.gpus ?? 0, gpuType: row.gpu_type,
        // Re-place onto a host that can RUN this backend, not merely fit it.
        runtime: row.runtime,
        // Keep the box IN its region — failover never crosses regions (S3 CAS is
        // region-local, so a cross-region restore 404s).
        region: normalizeToPublicRegion(row.region) ?? undefined,
        minSecretPolicyV,
        // The backup's rootfs carries the template's guest-kernel modules.
        guestKernel: tplRow.guestKernel,
      });
      if (!sched) {
        console.warn(`[reconciler] auto-failover ${sbxId}: no capacity for restore_from_backup — will retry`);
        continue;
      }
      // Retarget the sandbox and the restore command as one commit.
      let claimed = false;
      let settled: FinalizeResult | undefined;
      try {
        claimed = (await takeOffLostHost(row, async (tx) => {
          settled = undefined; // a re-run transaction settles again
          const [locked] = await tx.select({ state: sandboxes.state }).from(sandboxes).where(asSelected).limit(1).for('update');
          if (!locked || !await backupStillGood(tx, row, BACKUP_STALE_MULTIPLIER, true)) return [];
          await tx.update(sandboxes).set({
            prevHostId: row.host_id,
            hostId: sched.hostId,
            vsockCid: sched.vsockCid,
            internalIp: null,
            state: 'restoring',
            errorMessage: null,
            lifecycleClaimedAt: sql`NOW()`,
            metadata: freshRestoreMetadata(),
          }).where(eq(sandboxes.id, sbxId));
          // Settle in THIS transaction, so the retarget and the bill for what
          // ran before it commit together. `locked.state` was read FOR UPDATE
          // and verified in running/starting/resuming, so it is the exact
          // pre-transition state — the one fact a later re-read can no longer
          // recover, since 'restoring' is not a compute state and the restore
          // re-anchors started_at when the guest comes up on the new host.
          settled = await settleTransition({
            id: sbxId, orgId: row.org_id, userId: row.created_by ?? null,
            cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb,
            endAt: lostAt, computeUntil: isComputeState(locked.state),
            label: 'host-loss (failover)', tx,
          });
          await enqueueHostCommand({
            hostId: sched.hostId, sandboxId: sbxId, op: 'sandbox.restore_from_backup',
            payload: {
              sandboxId: sbxId, s3Key: row.backup_s3_key, vsockCid: sched.vsockCid,
              cpu: row.cpu, ramMb: guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), gpus: row.gpus ?? 0,
              kernelPath: (tplRow as any).kernelPath,
            },
          }, tx);
          return [sbxId];
        })).length > 0;
      } catch (error: any) {
        await releaseCapacity(sched.hostId, row.cpu, guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), row.disk_gb, row.gpus ?? 0).catch(() => {});
        console.warn(`[reconciler] auto-failover ${sbxId}: admission failed — ${error?.message ?? error}`);
        continue;
      }
      if (!claimed) {
        await releaseCapacity(sched.hostId, row.cpu, guestRamMb({ ramMb: row.ram_mb, burstRamMb: row.burst_ram_mb ?? null }), row.disk_gb, row.gpus ?? 0).catch(() => {});
        continue;
      }
      noteWriteOff(settled);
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
      const lost = (await takeOffLostHost(row, (tx) => tx.execute(sql`
        WITH prev AS (SELECT state FROM ${sandboxes} WHERE id = ${sbxId})
        UPDATE ${sandboxes}
           SET state = 'failed-start',
               stopped_at = NOW(),
               error_message = ${(noGpuAccess ? 'host hardware unreachable > 10 min; its backup was not restored: GPU access is off for this organization '
                 : atLimit ? `host hardware unreachable > 10 min; its backup was not restored: ${atLimit}. ${FREE_A_GPU} `
                 : 'host hardware unreachable > 10 min; no backup configured to restore ')
                 + '(disk left INTACT on that host — recoverable if it returns)'}
               ${atLimit ? sql`, metadata = COALESCE(metadata, '{}'::jsonb) || ${gpuLimitEndedMark(sql`NOW()`)}` : sql``}
         WHERE ${asSelected}
        RETURNING id, stopped_at, (SELECT state FROM prev) AS prev_state
      `)))[0];
      if (!lost) continue;
      if (lost) {
        await settleTransition({
          id: sbxId, orgId: row.org_id, userId: row.created_by ?? null,
          cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb,
          endAt: new Date(lost.stopped_at),
          computeUntil: isComputeState(lost.prev_state),
          label: noGpuAccess ? 'host-loss (no GPU access)' : atLimit ? 'host-loss (GPU limit)' : 'host-loss (no backup)',
        });
      }
      if (atLimit) await recordGpuLimit(row, `not restored from its backup after its host was lost: ${atLimit}`);
      await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      console.log(`[reconciler] auto-failover ${sbxId}: ${noGpuAccess ? 'NO GPU ACCESS' : atLimit ? 'GPU LIMIT' : 'NO BACKUP'} — flipped to failed-start`);
    }
  }
}
