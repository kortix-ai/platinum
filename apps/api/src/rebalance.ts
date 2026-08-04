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
 * Stop when the gap is down to this. Strictly below TRIGGER, and that gap IS the
 * hysteresis: a fleet that starts balancing keeps going until it is properly
 * level, instead of stopping the instant it drops under the trigger and then
 * re-triggering on the next wobble. It is also the floor for a FORCED rebalance
 * — moving onto a host that is not meaningfully emptier is not a rebalance, it
 * is just IO, and it can invert the gradient.
 */
export const REBALANCE_SETTLED_SPREAD_PCT = 6;

/**
 * Never shuffle bytes around a fleet that is not filling up. At 20% vs 35% the
 * spread is wide but the transfer buys nothing — no host is anywhere near the
 * 90% cordon — and it would burn S3 bandwidth on every quiet fleet forever.
 */
export const REBALANCE_MIN_SOURCE_PCT = 55;

/** Migrations started per pass. Each is an S3 CAS transfer; this is not a race. */
export const REBALANCE_MIGRATIONS_PER_CYCLE = 2;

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
};

export type RebalancePlan =
  | { move: false; reason: string; spreadPct: number | null }
  | { move: true; source: RebalanceHost; target: RebalanceHost; spreadPct: number; describe: string };

/**
 * Decide whether to move sandboxes, and between which two hosts.
 *
 * `hosts` must already be filtered to viable participants — ready, uncordoned,
 * heartbeating, in region. A cordoned host is excluded at BOTH ends by the
 * caller: it must not receive load (that is what cordon means), and pulling from
 * it is the drain pass's job, not this one's.
 *
 * `force` bypasses the trigger threshold and the min-source floor for an
 * operator who just added a host and does not want to wait for the gradient. It
 * does NOT bypass the settled floor or the compatibility check — a manual button
 * may skip an optimisation's patience, never its safety.
 */
export function planRebalance(hosts: RebalanceHost[], opts: { force?: boolean } = {}): RebalancePlan {
  if (hosts.length < 2) {
    return { move: false, reason: `need 2+ healthy hosts to rebalance (have ${hosts.length})`, spreadPct: null };
  }

  // Sort rather than trusting caller order — the source/target choice is the
  // whole decision and must not depend on how the query happened to come back.
  const ranked = [...hosts].sort((a, b) => b.diskPct - a.diskPct);
  const source = ranked[0];
  const target = ranked[ranked.length - 1];
  const spreadPct = source.diskPct - target.diskPct;
  const pct = (h: RebalanceHost) => `${h.publicIp ?? h.id} ${h.diskPct.toFixed(0)}%`;
  const describe = `${pct(source)} → ${pct(target)}`;

  if (!opts.force) {
    if (source.diskPct < REBALANCE_MIN_SOURCE_PCT) {
      return { move: false, spreadPct,
        reason: `fleet is not filling up (fullest ${source.diskPct.toFixed(0)}% < ${REBALANCE_MIN_SOURCE_PCT}%)` };
    }
    if (spreadPct < REBALANCE_TRIGGER_SPREAD_PCT) {
      return { move: false, spreadPct,
        reason: `fleet is balanced (spread ${spreadPct.toFixed(0)}pp < ${REBALANCE_TRIGGER_SPREAD_PCT}pp)` };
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

  return { move: true, source, target, spreadPct, describe };
}
