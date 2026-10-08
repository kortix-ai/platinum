// Fleet disk rebalancing — the decision, separated from the doing.
//
// WHY THIS EXISTS
// Disk is the resource that actually takes hosts down on this fleet, and until
// now nothing evened it out. There were exactly two disk mechanisms and both are
// REACTIVE: cordon a host at >90% used, and evict cold CAS chunks under
// pressure. Both fire only once a host is already in trouble, and neither moves
// a single byte to the host sitting half empty beside it.
//
// Two entirely routine events leave the fleet lopsided with no way back:
//
//   - a DRAIN dumps every stopped sandbox onto whichever host had the lowest CPU
//     at that moment. Observed on prod 2026-08-04: evacuating node-2 (dying CPU)
//     left node-4 at 61% disk while node-1 sat at 48%.
//   - a NEW HOST joins empty and only ever receives NEW placements, so it stays
//     near-empty for as long as the existing sandbox population lives — exactly
//     when you added it because the others were full.
//
// So: move stopped sandboxes DOWN the disk gradient, continuously and slowly.
// That keeps any one host from climbing alone into the cordon threshold, and it
// lets a freshly added host absorb EXISTING load rather than only future load.
//
// WHY THE PLANNER IS PURE
// Everything subtle here is in the control law — which host is the source, which
// is the target, when to start, when to stop, and when to refuse. That logic
// decides whether production sandboxes move, so it is worth testing
// exhaustively. Kept pure it is tested against explicit fleet shapes with no
// database and no ambient rows; rebalanceFleet() in reconciler.ts does the IO
// and is thin enough to read in one screen.

import { migrationCompatReason } from './migration';

// ── The control law ───────────────────────────────────────────────────────
//
// These are deliberately hardcoded. They are one coherent control law, not a set
// of knobs to tune: TRIGGER > SETTLED is what gives hysteresis, and MIN_SOURCE
// is what keeps the whole thing asleep on a fleet that is nowhere near full.

/** Start moving when fullest − emptiest exceeds this many percentage points. */
export const REBALANCE_TRIGGER_SPREAD_PCT = 12;

/**
 * Once balancing has STARTED, keep going until the gap is down to this.
 *
 * Strictly below TRIGGER, and that gap is the hysteresis. Without it the pass
 * starts at 12pp and stops at 12pp, which parks the fleet exactly on the
 * threshold and re-fires on every wobble across it — churn that moves sandboxes
 * forever without ever making the fleet level. With it, a fleet that crosses
 * 12pp is driven down to 6pp and then left alone until it drifts 12pp apart
 * again.
 *
 * It is also the hard floor for a FORCED rebalance: moving onto a host that is
 * not meaningfully emptier is not a rebalance, it is just IO, and it can invert
 * the gradient.
 */
export const REBALANCE_SETTLED_SPREAD_PCT = 6;

/**
 * How long a balancing episode stays "in progress" after its last move.
 *
 * This is what makes the hysteresis above real without inventing new state: a
 * recent rebalance event means we are mid-episode, so the lower threshold
 * applies. Comfortably longer than the cooldown (so an episode survives the
 * pause between batches) and short enough that a fleet which has been quiet for
 * half an hour is treated as settled again.
 */
export const REBALANCE_EPISODE_SEC = 1800;

/**
 * Never shuffle bytes around a fleet that is not filling up. At 20% vs 35% the
 * spread is wide but the transfer buys nothing — no host is anywhere near the
 * 90% cordon — and it would burn S3 bandwidth on every quiet fleet forever.
 */
export const REBALANCE_MIN_SOURCE_PCT = 55;

/** Migrations started per pass. Each is an S3 CAS transfer; this is not a race. */
export const REBALANCE_MIGRATIONS_PER_CYCLE = 2;
/** Candidates fetched per rebalance cycle, so a guest-IP skip (reconciler) has a stand-in. */
export const REBALANCE_GUEST_IP_OVERFETCH = 4;

/**
 * A box this close to its auto-archive deadline is not worth moving. The move
 * fills the receiver's chunk cache, and the archive then throws the box off
 * that host anyway, freeing the source's disk without any transfer. Coldest-
 * first selection picked exactly these: of 174 boxes moved to prod node-1,
 * 97 were archived about 11 hours later and 10 were ever started.
 */
export const REBALANCE_ARCHIVE_HORIZON_HOURS = 24;

/**
 * How long a box whose move failed sits out of the rebalance. Selection is
 * coldest-first, so a box that fails for a lasting reason (a snapshot the
 * target cannot fetch) is the first candidate again every cycle, and the cycle
 * still records progress because the second candidate moves. Prod node-1 saw
 * two boxes fetched 16 times each, about 130 s apart, that way.
 */
export const REBALANCE_FAILED_RETRY_SEC = 6 * 3600;

/**
 * The critical safety property.
 *
 * hosts.metadata.diskUsage is refreshed by host HEARTBEAT, so a migration is NOT
 * reflected in disk_pct immediately. Without a cooldown this pass would re-read a
 * stale gradient every 10s cycle and keep moving sandboxes it had already moved,
 * overshooting the target straight into the cordon this exists to prevent.
 *
 * Gating on the last rebalance EVENT rather than an in-process timer also means a
 * CP restart or a leader handover cannot reset the clock and stampede.
 */
export const REBALANCE_COOLDOWN_SEC = 120;

/** Just enough of a host row for the planner to decide. */
export type RebalanceHost = {
  id: string;
  publicIp?: string | null;
  family?: string | null;
  region?: string | null;
  /** 0–100, filesystem used percent, from hosts.metadata.diskUsage. */
  diskPct: number;
  /**
   * May GIVE sandboxes but never receive them. Set by the caller for a host
   * cordoned for disk_pressure: a cordon means "no new load", and that is
   * exactly the host that most needs relieving. Prod 2026-09-16 19:2x: node-5
   * crossed the 90% cordon and was excluded from both ends, so the one
   * mechanism that could have moved its 2,173 stopped sandboxes to a 70% peer
   * went idle; an operator drain had to do it by hand.
   */
  sourceOnly?: boolean;
};

export type RebalancePlan =
  | { move: false; reason: string; spreadPct: number | null }
  | { move: true; source: RebalanceHost; target: RebalanceHost; receivers: RebalanceHost[]; spreadPct: number; describe: string };

/**
 * Decide whether to move sandboxes, and between which two hosts.
 *
 * `hosts` must already be filtered to viable participants — ready,
 * heartbeating, in region, and either uncordoned or cordoned for disk_pressure
 * (passed with `sourceOnly`: it may give, never receive). Any other cordon is
 * excluded at BOTH ends by the caller: it must not receive load, and pulling from
 * it is the drain pass's job, not this one's.
 *
 * `force` bypasses the trigger threshold and the min-source floor for an
 * operator who just added a host and does not want to wait for the gradient. It
 * does NOT bypass the settled floor or the compatibility check — a manual button
 * may skip an optimisation's patience, never its safety.
 *
 * `inEpisode` says a balancing run is already under way (the caller saw a recent
 * rebalance event). It lowers the bar from TRIGGER to SETTLED so the run
 * finishes the job instead of stopping back on the threshold it started at.
 */
export function planRebalance(
  hosts: RebalanceHost[],
  opts: { force?: boolean; inEpisode?: boolean } = {},
): RebalancePlan {
  if (hosts.length < 2) {
    return { move: false, reason: `need 2+ healthy hosts to rebalance (have ${hosts.length})`, spreadPct: null };
  }

  // Sort rather than trusting caller order — the source/target choice is the
  // whole decision and must not depend on how the query happened to come back.
  const ranked = [...hosts].sort((a, b) => b.diskPct - a.diskPct);
  const source = ranked[0];
  const receivers = ranked.filter((h) => !h.sourceOnly);
  const target = receivers[receivers.length - 1];
  if (!target || target.id === source.id) {
    return { move: false, reason: `no uncordoned host can receive (fullest is ${source.publicIp ?? source.id} at ${source.diskPct.toFixed(0)}%)`, spreadPct: null };
  }
  const spreadPct = source.diskPct - target.diskPct;
  const pct = (h: RebalanceHost) => `${h.publicIp ?? h.id} ${h.diskPct.toFixed(0)}%`;
  const describe = `${pct(source)} → ${pct(target)}`;

  if (!opts.force) {
    if (source.diskPct < REBALANCE_MIN_SOURCE_PCT) {
      return { move: false, spreadPct,
        reason: `fleet is not filling up (fullest ${source.diskPct.toFixed(0)}% < ${REBALANCE_MIN_SOURCE_PCT}%)` };
    }
    // Mid-episode the bar drops to SETTLED, so a run that has already started
    // finishes levelling the fleet rather than stopping where it began.
    const bar = opts.inEpisode ? REBALANCE_SETTLED_SPREAD_PCT : REBALANCE_TRIGGER_SPREAD_PCT;
    if (spreadPct < bar) {
      return { move: false, spreadPct,
        reason: opts.inEpisode
          ? `fleet is level (spread ${spreadPct.toFixed(0)}pp < ${bar}pp) — rebalance complete`
          : `fleet is balanced (spread ${spreadPct.toFixed(0)}pp < ${bar}pp)` };
    }
  }

  // Applies even when forced.
  if (spreadPct < REBALANCE_SETTLED_SPREAD_PCT) {
    return { move: false, reason: `already level (spread ${spreadPct.toFixed(0)}pp)`, spreadPct };
  }

  // Snapshot compatibility. A CoW/CH snapshot restores only on a CPU that
  // presents a compatible feature set, which is what `family` encodes; moving
  // across an incompatible pair produces a sandbox that cannot resume.
  const incompat = migrationCompatReason(source as any, target as any);
  if (incompat) {
    return { move: false, reason: `hosts are snapshot-incompatible: ${incompat}`, spreadPct };
  }

  // Every disk-relief target, emptiest first, filtered to those a snapshot from
  // `source` can actually resume on. The caller moves each sandbox to the
  // emptiest of these that does NOT already claim its guest IP
  // (pickTargetAvoidingGuestIp) — so an address the single emptiest host holds
  // no longer skips the sandbox and stalls the whole rebalance, exactly as the
  // drain pass already falls back. `target` (the emptiest) is always the head:
  // it is non-sourceOnly, not the source, and just passed the compat guard.
  const reliefTargets = ranked
    .filter((h) => !h.sourceOnly && h.id !== source.id && !migrationCompatReason(source as any, h as any))
    .sort((a, b) => a.diskPct - b.diskPct);

  return { move: true, source, target, receivers: reliefTargets, spreadPct, describe };
}

/**
 * After a rebalance cycle, what should happen before the next one?
 *
 * - `retry`  — a move threw (transient S3/host hiccup); the gradient is still
 *   there, so re-run next cycle. Never back off on a transient failure.
 * - `backoff` — nothing moved and the ONLY reason was guest-IP collisions on
 *   every relief target. Re-scanning immediately would repeat an identical
 *   skip, so wait out the cooldown; a freed address (archive/delete/resume)
 *   makes the row movable and the next scan takes it. This is the shared-IP
 *   residual that surfaces once the movable-with-a-free-target rows have
 *   drained (prod node-1 2026-09-18: 1,576 skip lines / 45 min, zero moves).
 * - `none`   — progress was made (or nothing was blocked); clear any backoff.
 *
 * Pure so the precedence — a transient failure outranks a block — is asserted
 * directly rather than inferred from the reconciler that drives it.
 */
export function rebalanceBackoffDecision(a: { moved: number; blocked: number; failed: number }):
  'none' | 'retry' | 'backoff' {
  if (a.moved > 0) return 'none';
  if (a.failed > 0) return 'retry';
  if (a.blocked > 0) return 'backoff';
  return 'none';
}
