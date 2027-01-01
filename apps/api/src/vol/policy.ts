/**
 * Volume policy: two numbers, and everything that follows from them.
 *
 *   RPO_TARGET_S    how many seconds of acknowledged writes a host loss may
 *                   cost a saved mount (durability against cost)
 *   RETENTION_DAYS  how long history is kept (restores against storage)
 *
 * Neither is an operator setting any more: the admin page keeps only the
 * break-glass vol.gc.block_sweep_paused. Each is a constant equal to the old
 * registry default, and a stored row for its retired key (vol.rpo_target_s,
 * vol.retention_days) still wins (config.ts retiredNumber).
 *
 * Every other volume timing is the same decision as one of these, so it is
 * derived here and nowhere else, from the effective value above. The host
 * derives its own two points from the target it is sent (policy.rpoTargetS):
 * a crash-consistent cut at a quarter of it, slowed writes from half of it.
 * What the control plane sends hosts is unchanged (policy.backgroundMs,
 * minIntervalMs, rpoTargetS, rpoAlertS, backpressureS, backpressureBytes);
 * only where the numbers come from moved.
 *
 * A retired key that still has a stored row wins over its derivation
 * (config.ts retiredNumber), so a deployment that had tuned one runs the same
 * after this as before. At the shipped defaults every value is the one the
 * old registry defaulted to (policy.test.ts pins them).
 */
import { K, retiredNumber } from '../config';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The durability target, seconds (stored vol.rpo_target_s row wins). */
export const RPO_TARGET_S = 60;

/** Days of history kept (stored vol.retention_days row wins). */
export const RETENTION_DAYS = 7;

/** The newest head-chain commits always retained, however old. */
export const RETENTION_COMMITS = 50;

/** Dirty bytes past which a host slows a saved mount's writes until a commit lands. Memory on the host, not durability. */
export const RPO_BACKPRESSURE_BYTES = 4 * 1024 ** 3;

/**
 * A sub_path drive-log mount's flush-commit spacing: 0 sends nothing and the
 * host keeps its own 500 / 2000 ms. Sub-second merge spacing, three orders
 * below any RPO, so not derived from it.
 */
export const DRIVE_LOG_FLUSH_GAP_MS = { min: 0, max: 0 } as const;

/**
 * How long an unreferenced volume object waits before quarantine, and stays in
 * trash/ before deletion. Never below 48: a dedup refresh (gc.ts
 * claimCommitObjects) only moves an object's LastModified once it is a day
 * old, so a shorter window could delete a block a new commit just reused.
 */
export const GC_TRASH_HOURS = 48;

/** Tags per volume, block and shared alike. Each tag pins its commit (and its blocks) forever. */
export const MAX_TAGS = 100;
export const maxTags = (): number => Math.max(1, retiredNumber(K.VOL_MAX_TAGS, MAX_TAGS) || MAX_TAGS);

export type VolRpoPolicy = {
  /** The bound (policy.rpoTargetS). */
  targetS: number;
  /** The host's crash-consistent cut (host-side, from targetS). */
  cutS: number;
  /** Where the host starts slowing writes (host-side, from targetS). */
  slowS: number;
  /** At risk: the warning in root_disk/work_disk, ptxp status and the at-risk gauge. */
  warnS: number;
  /** Past this unsaved the host alerts vold.rpo_breach (policy.rpoAlertS). */
  alertS: number;
  /** Older hosts' (vol_v 12-14) cliff: past this unsaved they slow writes (policy.backpressureS). */
  backpressureS: number;
  backpressureBytes: number;
  /** A dirty mount commits in the background at most this often (policy.backgroundMs). */
  backgroundMs: number;
  /** A root disk or exclusive mount commits at most this often (policy.minIntervalMs floor). */
  rootMinIntervalMs: number;
  driveLogFlushGapMinMs: number;
  driveLogFlushGapMaxMs: number;
};

/**
 * Everything the durability number decides. Pure in `targetS`; the retired
 * keys' stored rows (if any) override their derivations.
 */
export function rpoPolicy(targetS: number = retiredNumber(K.VOL_RPO_TARGET_S, RPO_TARGET_S)): VolRpoPolicy {
  // Twelve background commits per target: three before the host's cut at a
  // quarter, so the cut is the exception and not the cadence.
  const twelfthMs = Math.round(targetS * 1000 / 12);
  return {
    targetS,
    cutS: targetS / 4,
    slowS: targetS / 2,
    warnS: retiredNumber(K.VOL_RPO_WARN_S, targetS * 3 / 4),
    alertS: retiredNumber(K.VOL_RPO_ALERT_S, targetS),
    backpressureS: retiredNumber(K.VOL_RPO_BP_S, clamp(targetS * 15, 60, 86_400)),
    backpressureBytes: retiredNumber(K.VOL_RPO_BP_BYTES, RPO_BACKPRESSURE_BYTES),
    backgroundMs: retiredNumber(K.VOL_BACKGROUND_COMMIT_MS, clamp(twelfthMs, 1000, 600_000)),
    rootMinIntervalMs: retiredNumber(K.VOL_ROOT_MIN_INTERVAL_MS, clamp(twelfthMs, 1000, 60_000)),
    driveLogFlushGapMinMs: retiredNumber(K.VOL_DRIVE_LOG_FLUSH_GAP_MIN_MS, DRIVE_LOG_FLUSH_GAP_MS.min),
    driveLogFlushGapMaxMs: retiredNumber(K.VOL_DRIVE_LOG_FLUSH_GAP_MAX_MS, DRIVE_LOG_FLUSH_GAP_MS.max),
  };
}

export type VolHistoryPolicy = {
  /** Head-chain and side commits younger than this are retained. */
  retentionDays: number;
  /** The newest this many head-chain commits are always retained. */
  retentionCommits: number;
  /** Quarantine age and trash life of an unreferenced object. */
  trashMs: number;
  /** Between runs of the _platform sweep (when its mode is not off). */
  platformSweepEveryMs: number;
};

/** Everything the history number decides. Pure in `days`, as rpoPolicy. */
export function historyPolicy(days: number = retiredNumber(K.VOL_RETENTION_DAYS, RETENTION_DAYS) || RETENTION_DAYS): VolHistoryPolicy {
  return {
    retentionDays: days,
    retentionCommits: retiredNumber(K.VOL_RETENTION_COMMITS, RETENTION_COMMITS),
    trashMs: Math.max(GC_TRASH_HOURS, retiredNumber(K.VOL_GC_TRASH_HOURS, GC_TRASH_HOURS)) * HOUR_MS,
    // Sweeping _platform more often than history expires finds nothing new.
    platformSweepEveryMs: Math.max(1, retiredNumber(K.VOL_PLATFORM_SWEEP_DAYS, clamp(days, 1, 90))) * DAY_MS,
  };
}
