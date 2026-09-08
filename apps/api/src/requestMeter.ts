// Process-memory capture: crashes lose active and pending counts. See the internal
// engineering document and #933. Postgres settlement is atomic and replay-safe.
import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
import { url } from './db/client';
import { RequestSettlementDatabase } from './requestSettlementDb';
import { billingEvents } from './db/schema';
import { billingSinks, cfgNumber, cfgBool, cfgJson, configLoaded, K } from './config';
import { useCredits } from './credits';
import { RequestBuffer, type RequestBatch, type RequestReservation } from './requestBuffer';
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
// Disabled stops admission; previously captured work settles under its frozen policy.
export const flushRequestUsage = (_now?: Date) => buffer.flush();
let retryTimer: ReturnType<typeof setInterval> | undefined;
export function startRequestMeter() {
  if (retryTimer) return;
  retryTimer = setInterval(() => { void buffer.flush(false).catch(() => {}); }, 1000);
  retryTimer.unref();
}
export const drainRequestUsage = async (timeoutMs = 5_000) => {
  clearInterval(retryTimer); retryTimer = undefined;
  try { return await buffer.drain(timeoutMs); } finally { await requestSettlementDb.close(); }
};

/** Claim, event, accrual, ledger and balance commit together. The cumulative
 * claim serializes flushers and makes unknown COMMIT outcomes safe to retry. */
export async function settleRequestBucket(b: RequestBatch): Promise<number> {
  if (!Number.isSafeInteger(b.from) || !Number.isSafeInteger(b.quantity) || b.from < 0 || b.quantity <= b.from ||
      !Number.isSafeInteger(b.unit) || b.unit < 0 || !Number.isSafeInteger((b.quantity - b.from) * b.unit) ||
      new Date(b.ts).toISOString() !== b.ts || !b.ts.endsWith(':00:00.000Z')) throw new Error('invalid request batch');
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
      // `period` on the debit, not just on the accrual. The ledger row's
      // created_at is when the settlement RAN, which is not the period it pays
      // for: a request captured at 23:00 on the last day of a month and settled
      // after midnight accrues to the old period and lands in the ledger under
      // the new one. Without this stamp the reconciler compares an August
      // accrual against September ledger rows and calls correct billing
      // `ledger_mismatch`.
      await useCredits({ orgId: b.org_id, amountMicros: micros, tx,
        idempotencyKey: `requests:${b.id}:${claim.quantity}:${b.quantity}`,
        description: 'sandbox requests',
        metadata: { sandboxId: b.sandbox_id, quantity: delta, period } });
      if (b.accumulators) await tx.execute(sql`UPDATE billing_usage_period_org
        SET debited_micros = debited_micros + ${micros}, updated_at = now()
        WHERE org_id = ${b.org_id} AND period_start = ${period}::timestamptz`);
    }
    await tx.execute(sql`UPDATE billing_request_watermarks SET quantity = ${b.quantity}
      WHERE id = ${b.id}`);
    return delta;
  });
}
