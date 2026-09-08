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

let backlogEstimate: number | null = null;
let shedding = false;

/** Feed the cached estimate. Called by the exporter's sampler, off-transaction. */
export function setBacklogEstimate(pending: number): void {
  backlogEstimate = pending;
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

/** Test seam: reset module state between cases. */
export function __resetCaptureStateForTest(): void { backlogEstimate = null; shedding = false; }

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
