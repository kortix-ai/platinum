// Process-memory capture: crashes lose active and pending counts. See the internal
// engineering document and #933. Postgres settlement is atomic and replay-safe.
import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
import { url } from './db/client';
import { RequestSettlementDatabase } from './requestSettlementDb';
import { billingEvents } from './db/schema';
import { billingSinks, cfgNumber, cfgBool, cfgJson, configLoaded, K } from './config';
import { useCredits } from './credits';
import { probeLedgerGuards } from './billingLedgerGuards';
import { captureMessage } from './observability';
import { RequestBuffer, type RequestBatch, type RequestReservation } from './requestBuffer';
import { captureMode, recordUsageOutbox } from './openmeter/capture';
export type { RequestBatch, RequestReservation } from './requestBuffer';

export const requestSettlementDb = new RequestSettlementDatabase(url);
const buffer = new RequestBuffer(settleRequestBucket);
const noop: RequestReservation = { served() {}, release() {} };
export function reserveRequest(sandboxId: string, orgId: string, userId: string | null = null,
  internal = false): RequestReservation {
  // A receipt freezes its price, its sinks and its enforcement scope for good.
  // Capturing against a configuration that has never loaded would freeze the
  // SHIPPED defaults into it — a price the operator never set, in a mode they
  // may have turned off — and a frozen policy is not revisable. Admit nothing
  // until the config has been read once; loadConfig retries every 20s.
  if (!configLoaded()) return noop;
  const sinks = billingSinks();
  if (!sinks.metering) return noop;
  const allowlist = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
  const unit = Math.max(0, Math.round(cfgNumber(K.REQUESTS_PRICE)));
  if (!Number.isSafeInteger(unit) || !Number.isSafeInteger(unit * buffer.limits.maxQuantity)) throw new Error('unsafe request price');
  const reservation = buffer.reserve({ sandbox_id: sandboxId, org_id: orgId, user_id: userId,
    ts: new Date().toISOString().slice(0, 13) + ':00:00.000Z', unit,
    rows_enabled: sinks.rows, accumulators: sinks.accumulators,
    enforced: cfgBool(K.BILLING_ENFORCED) && !internal &&
      (!Array.isArray(allowlist) || !allowlist.length || allowlist.includes(orgId)) });
  return { served: () => billingSinks().metering ? reservation.served() : reservation.release(), release: reservation.release };
}
export function bumpRequests(sandboxId: string, orgId: string, userId: string | null = null, internal = false): void {
  reserveRequest(sandboxId, orgId, userId, internal).served();
}
export const pendingRequests = () => buffer.counts();
export const requestMeterDiagnostics = () => buffer.diagnostics();
/** The cap the stream gauge is read against; without it a dashboard cannot tell
 *  a busy buffer from a full one. */
export const requestMeterStreamCapacity = buffer.limits.streams;
// Disabled stops admission; previously captured work settles under its frozen policy.
export const flushRequestUsage = (_now?: Date) => buffer.flush();

// ── Saturation watch ────────────────────────────────────────────────────────
// A full buffer is not a quiet degradation. reserve() throws, and both proxy
// paths turn that into a refusal: sandboxProxy.ts:766 answers 503 and
// sandboxProxy.ts:560 closes the WebSocket with 1013. So a wedged meter bills
// nothing AND serves nothing, and the only signal it ever emitted was a
// console.warn on the 1st and every 1000th rejection.
//
// It is watched here rather than in scripts/alert-cron.ts because the counter
// lives in this process's memory. Nothing in Postgres moves when admissions are
// refused, so a cron that reads the database cannot see this outage at all.
// Both blue-green colours run their own buffer and page for their own.
export const SATURATION_ALERT_AFTER_MS = 60_000;
export const SATURATION_REPEAT_MS = 600_000;
export const SATURATION_CLEAR_MS = 30_000;
type SaturationVerdict = 'ok' | 'refusing' | 'alert' | 'recovered';
let seenRejected = 0, refusingSince = 0, alertedAt = 0, quietSince = 0;
/** One pass of the watch. `now` and `d` are seams so a test can drive the
 *  episode on its own clock without a full buffer behind it. */
export function checkRequestMeterSaturation(now = Date.now(),
  d = buffer.diagnostics()): SaturationVerdict {
  const refused = d.rejected - seenRejected;
  seenRejected = d.rejected;
  if (refused > 0) {
    quietSince = 0;
    refusingSince ||= now;
    if (now - refusingSince < SATURATION_ALERT_AFTER_MS || now - alertedAt < SATURATION_REPEAT_MS) return 'refusing';
    alertedAt = now;
    captureMessage('request meter is refusing admissions: sandbox requests are being turned away and not billed',
      'error', { alertKey: 'request_meter.saturated', refusingForMs: now - refusingSince,
        refusedTotal: d.rejected, refusedSinceLastCheck: refused, streams: d.streams,
        idleStreams: d.idle, active: d.active, pending: d.pending, reclaimed: d.reclaimed });
    return 'alert';
  }
  if (!refusingSince) return 'ok';
  // One quiet tick is not recovery — the sweep frees the map once a minute, so a
  // wedged buffer admits a burst and jams again. Hold the episode open until
  // admissions have been clean for a window wider than that sawtooth.
  quietSince ||= now;
  if (now - quietSince < SATURATION_CLEAR_MS) return 'refusing';
  const paged = alertedAt > 0;
  refusingSince = 0; alertedAt = 0; quietSince = 0;
  if (paged) captureMessage('request meter admissions recovered', 'warning',
    { alertKey: 'request_meter.saturated', refusedTotal: d.rejected, streams: d.streams, reclaimed: d.reclaimed });
  return 'recovered';
}
/** Test seam: the watch keeps per-process episode state. */
export function resetRequestMeterSaturationWatch() {
  seenRejected = buffer.diagnostics().rejected; refusingSince = 0; alertedAt = 0; quietSince = 0;
}

let retryTimer: ReturnType<typeof setInterval> | undefined;
export function startRequestMeter() {
  if (retryTimer) return;
  retryTimer = setInterval(() => {
    checkRequestMeterSaturation();
    void buffer.flush(false).catch(() => {});
  }, 1000);
  retryTimer.unref();
}
export const drainRequestUsage = async (timeoutMs = 5_000) => {
  clearInterval(retryTimer); retryTimer = undefined;
  try { return await buffer.drain(timeoutMs); } finally { await requestSettlementDb.close(); }
};

/** Claim, event, accrual, ledger and balance commit together. The cumulative
 * claim serializes flushers and makes unknown COMMIT outcomes safe to retry. */
/**
 * Is the ledger dedup key enforcing? Cached, and probed through the caller's own
 * executor so this path keeps its private-connection isolation.
 */
let guardOkAt = 0;
let guardOk = false;
async function ledgerGuardOk(ex: { execute: (q: any) => Promise<any> }): Promise<boolean> {
  if (Date.now() - guardOkAt < 60_000) return guardOk;
  try {
    const report = await probeLedgerGuards(ex as any);
    // report.ok, not !describeBreach(report): describeBreach returns an ARRAY of
    // problem lines, and an empty array is truthy, so negating it is always
    // false and the guard could never report healthy.
    guardOk = report.ok === true;
    guardOkAt = Date.now();
  } catch {
    // A failed probe must not decide the question either way: keep the last
    // known answer rather than inventing a verdict about the money path.
  }
  return guardOk;
}

export async function settleRequestBucket(b: RequestBatch): Promise<number> {
  if (!Number.isSafeInteger(b.from) || !Number.isSafeInteger(b.quantity) || b.from < 0 || b.quantity <= b.from ||
      !Number.isSafeInteger(b.unit) || b.unit < 0 || !Number.isSafeInteger((b.quantity - b.from) * b.unit) ||
      new Date(b.ts).toISOString() !== b.ts || !b.ts.endsWith(':00:00.000Z')) throw new Error('invalid request batch');
  // Decided before the transaction opens and frozen for its lifetime, so a
  // mid-flight flag flip cannot make one attempt of a retried settlement
  // disagree with the next. Shadow only: it can add one statement, never
  // change a price, a debit, or an outcome.
  const shadow = captureMode();
  return requestSettlementDb.transaction(async tx => {
    await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
    await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
    await tx.execute(sql`INSERT INTO billing_request_watermarks
      (id, org_id, sandbox_id, user_id, ts, unit_price_micros, rows_enabled, quantity, accumulators_enabled, enforced)
      VALUES (${b.id}, ${b.org_id}, ${b.sandbox_id}, ${b.user_id}, ${b.ts}::timestamptz,
              ${b.unit}, ${b.rows_enabled}, 0, ${b.accumulators}, ${b.enforced}) ON CONFLICT (id) DO NOTHING`);
    const [claim] = await tx.execute(sql`SELECT * FROM billing_request_watermarks
      WHERE id = ${b.id} FOR UPDATE`) as any[];
    if (claim.org_id !== b.org_id || claim.sandbox_id !== b.sandbox_id || claim.user_id !== b.user_id ||
        Number(claim.unit_price_micros) !== b.unit || claim.rows_enabled !== b.rows_enabled ||
        claim.accumulators_enabled !== b.accumulators || claim.enforced !== b.enforced ||
        new Date(claim.ts).toISOString() !== b.ts) throw new Error('request receipt identity mismatch');
    if (Number(claim.quantity) >= b.quantity) return 0;
    if (Number(claim.quantity) !== b.from) throw new Error('request receipt sequence mismatch');
    // A confirmed replay needs no live organization. Advancing usage does;
    // keep deletion from racing financial settlement after this check.
    const [org] = await tx.execute(sql`SELECT id FROM bauth_organization
      WHERE id = ${b.org_id} FOR KEY SHARE`) as any[];
    if (!org) throw new Error('request settlement organization missing');
    const delta = b.quantity - b.from;
    const micros = delta * b.unit;
    if (!Number.isSafeInteger(micros)) throw new Error('request charge exceeds safe integer range');
    const period = b.ts.slice(0, 7) + '-01T00:00:00.000Z';
    if (b.rows_enabled) await tx.insert(billingEvents).values({
      id: `bill_${ulid()}`, orgId: b.org_id, sandboxId: b.sandbox_id, userId: b.user_id,
      eventType: 'sandbox.requests', sizeClass: 'requests', storageTier: null,
      quantity: delta, unitPriceMicros: b.unit, ts: new Date(b.ts),
    });
    if (b.accumulators) {
      await tx.execute(sql`INSERT INTO billing_usage_period_org
        (org_id, period_start, accrued_micros, settle_count)
        VALUES (${b.org_id}, ${period}::timestamptz, ${micros}, 1)
        ON CONFLICT (org_id, period_start) DO UPDATE SET
          accrued_micros = billing_usage_period_org.accrued_micros + EXCLUDED.accrued_micros,
          settle_count = billing_usage_period_org.settle_count + 1, updated_at = now()`);
      if (b.user_id) await tx.execute(sql`INSERT INTO billing_usage_period_user
        (org_id, user_id, period_start, accrued_micros, settle_count)
        VALUES (${b.org_id}, ${b.user_id}, ${period}::timestamptz, ${micros}, 1)
        ON CONFLICT (org_id, user_id, period_start) DO UPDATE SET
          accrued_micros = billing_usage_period_user.accrued_micros + EXCLUDED.accrued_micros,
          settle_count = billing_usage_period_user.settle_count + 1, updated_at = now()`);
    }
    if (b.enforced && micros > 0) {
      // The dedup guard, asked before money moves and only when money is owed.
      // credit_ledger_idempotency_key_key is created ONLY by the hand-applied
      // migration lane, so a database that ran db:migrate alone has the column
      // and no unique index -- and then every redelivered settlement applies
      // again. Refusing leaves the claim unwritten, so the same requests are
      // settled next flush rather than charged twice now.
      //
      // Probed through THIS transaction, not through billingGuard's
      // ledgerDedupReady(). That helper reads the main pool, and this settlement
      // deliberately runs on a private one-connection client so it can still
      // drain while the pool is closing -- reaching for the main pool here left
      // a connection nothing closes, and a process that settles and exits hung
      // until it was killed (observed as exit 143 in the two-process race test).
      // Cached briefly because it is a catalogue read on a per-flush path.
      if (!(await ledgerGuardOk(tx))) {
        console.error('[requests] refusing to settle: the credit_ledger dedup guard is NOT enforcing, '
          + `so this debit could apply again on replay (stream=${b.id}); not claiming, will retry`);
        // Thrown, not returned: this is inside the settlement transaction, so
        // throwing rolls back the claim with it and the buffer's per-stream
        // retry keeps the pending batch. Returning would drop the requests.
        throw new Error('requests: ledger dedup guard is not enforcing; refusing to debit');
      }
      // `period` on the debit, not just on the accrual. The ledger row's
      // created_at is when the settlement RAN, which is not the period it pays
      // for: a request captured at 23:00 on the last day of a month and settled
      // after midnight accrues to the old period and lands in the ledger under
      // the new one. Without this stamp the reconciler compares an August
      // accrual against September ledger rows and calls correct billing
      // `ledger_mismatch`.
      // THE THIRD SETTLEMENT PATH, and it had both of the defects the other two
      // were just fixed for. It is easy to miss precisely because it compiles
      // either way: ignoring a return value is not a type error.
      //
      // A replayed idempotency key applies NOTHING -- useCredits claims its
      // ledger row with a targetless ON CONFLICT DO NOTHING -- so incrementing
      // debited_micros regardless inflates the column documented as the cash
      // truth, and reconcileAccruals then reports ledger_mismatch on correct
      // data or hides a real over-debit behind the noise.
      const res = await useCredits({ orgId: b.org_id, amountMicros: micros, tx,
        idempotencyKey: `requests:${b.id}:${claim.quantity}:${b.quantity}`,
        description: 'sandbox requests',
        metadata: { sandboxId: b.sandbox_id, quantity: delta, period } });
      if (b.accumulators && res.applied) await tx.execute(sql`UPDATE billing_usage_period_org
        SET debited_micros = debited_micros + ${micros}, updated_at = now()
        WHERE org_id = ${b.org_id} AND period_start = ${period}::timestamptz`);
    }
    await tx.execute(sql`UPDATE billing_request_watermarks SET quantity = ${b.quantity}
      WHERE id = ${b.id}`);
    // Last, after the claim has advanced. Everything above is what makes an
    // unknown COMMIT outcome safe to retry, and an extra statement in the
    // middle would widen the window that protects.
    await recordUsageOutbox(tx, shadow, { orgId: b.org_id, sandboxId: b.sandbox_id,
      userId: b.user_id, usageTs: b.ts, quantity: delta, settlementRef: b.id,
      settlementFrom: b.from, settlementTo: b.quantity });
    return delta;
  });
}
