// Shadow usage capture: the one statement this integration adds to native
// settlement, and the rules that keep it from ever being the reason billing
// fails.
//
// Everything here is observe-only. No pricing, no credit, no wallet, no
// enforcement input. If this file were deleted, native billing would produce
// identical money.

import { sql } from 'drizzle-orm';
import { cfgBool, cfgNumber, K } from '../config';
import { buildUsageEvent, USAGE_CONTRACT_VERSION, usageUnit, type UsageEventInput, type UsageMeter } from './contract';

/** What capture should do for one settlement, decided BEFORE the transaction
 *  opens and frozen for its whole lifetime including retries. */
export type CaptureMode = 'off' | 'capture' | 'shed';

// ---------------------------------------------------------------------------
// Backlog ceiling
// ---------------------------------------------------------------------------
// The ceiling is evaluated from a cached estimate refreshed off the settlement
// path. It is never counted inside the transaction: that transaction runs on a
// single connection under a 2s statement timeout, a 500ms lock timeout and a 3s
// total deadline, and counting a million-row backlog there would make shadow
// metering the thing that starts failing billing settlements.
//
// A stale estimate deliberately fails TOWARD capture. Overshooting the budget by
// one refresh interval is recoverable; silently losing coverage is not.
//
// ── THE CEILING IS PER PROCESS BECAUSE THE SAMPLE IS PER PROCESS ────────────
//
// This state is module memory, which means it is exactly one control-plane
// process's opinion. That is only safe if EVERY process that settles keeps its
// own opinion up to date. It previously was not: the sampler ran inside the
// leader-gated delivery loop, so a follower -- and during a blue-green swap both
// halves of the fleet, and after any leader change the new follower -- never
// called this at all. `backlogEstimate` stayed null there for the life of the
// process, `shedding` stayed false, and the ceiling that exists to stop the
// outbox growing without bound was enforced only on the one process that happens
// to hold the lease. Every other process kept inserting.
//
// The fix is not a shared value: a shared value has to be published by someone,
// and "someone" is a leader again, with a staleness window across exactly the
// handovers that broke it. Instead the sampler is started unconditionally in
// every process (runtime.ts `startBacklogSampler`, wired outside
// `globalLeader.runAsLeader` in server.ts), and the probe it runs is bounded by
// the ceiling so that N processes sampling costs N bounded index reads rather
// than N table scans. No process depends on another's liveness, so a leader
// change and a blue-green overlap are not special cases -- there is nothing to
// hand over.

let backlogEstimate: number | null = null;
let backlogSampledAt = 0;
let shedding = false;

/** Feed the cached estimate. Called by this process's own backlog sampler,
 *  off-transaction. `at` is injectable so a test can age a sample without
 *  sleeping. */
export function setBacklogEstimate(pending: number, at: number = Date.now()): void {
  backlogEstimate = pending;
  backlogSampledAt = at;
  const ceiling = Math.max(0, Math.round(cfgNumber(K.USAGE_EXPORT_MAX_BACKLOG)));
  if (ceiling <= 0) { shedding = false; return; }
  // Hysteresis. A single threshold flaps on and off around the ceiling and
  // would scatter one interval across both covered and shed states.
  // The release band is at least one row wide. A percentage alone degenerates
  // at small ceilings -- at a ceiling of 1, 90% rounds to a band that can never
  // be entered, so shedding would latch on forever.
  const release = Math.min(ceiling - 1, Math.floor(ceiling * 0.9));
  if (!shedding && pending >= ceiling) shedding = true;
  else if (shedding && pending <= release) shedding = false;
}

export function backlogShedding(): boolean { return shedding; }
export function backlogPending(): number | null { return backlogEstimate; }
/** When this process last sampled, epoch ms; 0 when it never has. Exposed so
 *  the diagnostics can show a sampler that has stopped, which is the failure
 *  that makes the ceiling silently stop applying in THIS process. */
export function backlogSampledAtMs(): number { return backlogSampledAt; }
/** Age of this process's own sample, or null when it has never taken one. */
export function backlogSampleAgeMs(now: number = Date.now()): number | null {
  return backlogSampledAt === 0 ? null : Math.max(0, now - backlogSampledAt);
}

/** Test seam: reset module state between cases. */
export function __resetCaptureStateForTest(): void { backlogEstimate = null; backlogSampledAt = 0; shedding = false; }

/** Decide once, before opening the transaction.
 *
 * Reading the flag inside the transaction would let a mid-flight flip produce a
 * row on one attempt of a retried settlement and not on the next, which is the
 * one way a replayed batch could disagree with itself. */
export function captureMode(): CaptureMode {
  if (!cfgBool(K.USAGE_EXPORT_CAPTURE_ENABLED)) return 'off';
  return shedding ? 'shed' : 'capture';
}

export type CaptureInput = Omit<UsageEventInput, 'meter'> & { meter?: UsageMeter };

/** Record one settled usage delta, inside the caller's transaction.
 *
 * Contract with the native settlement path:
 *  * `off` issues no statement at all.
 *  * `capture` issues exactly one INSERT.
 *  * `shed` issues exactly one UPSERT into the gap table instead.
 * So the transaction never grows by more than one statement in any mode.
 *
 * There is deliberately no try/catch and no SAVEPOINT here. A failed statement
 * inside a Postgres transaction poisons that transaction; catching in JS and
 * continuing would only fail at COMMIT with a worse error, and a SAVEPOINT
 * would double the statement count inside a 2s budget to survive a case that
 * only a bug or a full disk produces. If this statement cannot run, the
 * settlement fails and the existing buffer retries the identical batch, which
 * is the behaviour that already exists for every other write in here. */
export async function recordUsageOutbox(tx: any, mode: CaptureMode, input: CaptureInput): Promise<void> {
  if (mode === 'off') return;
  const meter: UsageMeter = input.meter ?? 'requests';
  const quantity = input.settlementTo - input.settlementFrom;
  if (quantity <= 0) return;

  if (mode === 'shed') {
    // The gap is the record that this interval was not observed. It is summed,
    // not merely flagged, so the skipped quantity stays recoverable.
    await tx.execute(sql`INSERT INTO billing_usage_export_gaps
      (org_id, meter, usage_ts, shed_quantity, shed_settlements, reason)
      VALUES (${input.orgId}, ${meter}, ${input.usageTs}::timestamptz, ${quantity}, 1, 'backlog_ceiling')
      ON CONFLICT (org_id, meter, usage_ts) DO UPDATE SET
        shed_quantity = billing_usage_export_gaps.shed_quantity + EXCLUDED.shed_quantity,
        shed_settlements = billing_usage_export_gaps.shed_settlements + 1,
        last_shed_at = now()`);
    return;
  }

  const event = buildUsageEvent({ ...input, meter, quantity });
  // ON CONFLICT DO NOTHING is paranoia with a purpose. A conflict is impossible
  // by construction -- the native replay guard returns before this hook is ever
  // reached a second time for the same bounds -- so a conflict would mean a bug.
  // A shadow table's primary key must not be what fails a billing transaction.
  await tx.execute(sql`INSERT INTO billing_usage_outbox
    (id, schema_version, meter, org_id, sandbox_id, user_id, usage_ts, quantity, unit,
     settlement_ref, settlement_from, settlement_to, payload)
    VALUES (${event.id}, ${USAGE_CONTRACT_VERSION}, ${meter}, ${input.orgId}, ${input.sandboxId},
            ${input.userId}, ${input.usageTs}::timestamptz, ${quantity}, ${usageUnit(meter)},
            ${input.settlementRef}, ${input.settlementFrom}, ${input.settlementTo},
            ${JSON.stringify(event)}::jsonb)
    ON CONFLICT (id) DO NOTHING`);
}
