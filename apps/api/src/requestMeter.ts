import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { billingEvents } from './db/schema';
import { billingSinks, cfgNumber, cfgBool, cfgJson, K } from './config';
import { useCredits } from './credits';
import { withJournal, type RequestBucket } from './requestJournal';

/** Durable before the proxy releases its response. Price and attribution are
 * captured now, not reconstructed after a retry or sandbox deletion. */
export function bumpRequests(sandboxId: string, orgId: string, userId: string | null = null): void {
  const sinks = billingSinks();
  if (!sinks.metering) return;
  withJournal(j => j.capture(sandboxId, orgId, userId,
    Math.max(0, Math.round(cfgNumber(K.REQUESTS_PRICE))), sinks.rows, sinks.accumulators, new Date()));
}

export function pendingRequests(): ReadonlyMap<string, number> {
  return withJournal(j => j.counts());
}

/** Claim, event, accrual, ledger and balance commit together. The cumulative
 * claim serializes flushers and makes unknown COMMIT outcomes safe to retry. */
export async function settleRequestBucket(b: RequestBucket): Promise<number> {
  const enabled = cfgBool(K.BILLING_ENFORCED);
  const allowlist = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
  return db.transaction(async tx => {
    // Settlement must retry a failed eligibility read, not permanently settle
    // the bucket for free through the request admission gate's fail-open cache.
    const [org] = await tx.execute(sql`SELECT metadata FROM bauth_organization
      WHERE id = ${b.org_id}`) as any[];
    if (!org) throw new Error('request settlement organization missing');
    const enforced = enabled && (!Array.isArray(allowlist) || !allowlist.length || allowlist.includes(b.org_id))
      && String(org.metadata?.internal ?? '') !== 'true';
    await tx.execute(sql`INSERT INTO billing_request_watermarks
      (id, org_id, sandbox_id, user_id, ts, unit_price_micros, rows_enabled, quantity)
      VALUES (${b.id}, ${b.org_id}, ${b.sandbox_id}, ${b.user_id}, ${b.ts}::timestamptz,
              ${b.unit}, ${!!b.rows_enabled}, 0) ON CONFLICT (id) DO NOTHING`);
    const [claim] = await tx.execute(sql`SELECT quantity FROM billing_request_watermarks
      WHERE id = ${b.id} FOR UPDATE`) as any[];
    const delta = b.quantity - Number(claim.quantity);
    if (delta <= 0) return 0;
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
    if (enforced && micros > 0) {
      await useCredits({ orgId: b.org_id, amountMicros: micros, tx,
        idempotencyKey: `requests:${b.id}:${claim.quantity}:${b.quantity}`,
        description: 'sandbox requests', metadata: { sandboxId: b.sandbox_id, quantity: delta } });
      if (b.accumulators) await tx.execute(sql`UPDATE billing_usage_period_org
        SET debited_micros = debited_micros + ${micros}, updated_at = now()
        WHERE org_id = ${b.org_id} AND period_start = ${period}::timestamptz`);
    }
    await tx.execute(sql`UPDATE billing_request_watermarks SET quantity = ${b.quantity}
      WHERE id = ${b.id}`);
    return delta;
  });
}

let cursor = '';
export async function flushRequestUsage(now: Date = new Date()): Promise<Array<{ sandboxId: string; quantity: number }>> {
  // Disabled freezes previously captured usage; never discard it on a toggle.
  if (!billingSinks().metering) return [];
  const written: Array<{ sandboxId: string; quantity: number }> = [];
  let failure: unknown;
  const batch = withJournal(j => j.pending(cursor));
  if (cursor && batch.length < 256) {
    // Fill the page after wrapping, including active hourly counters whose
    // stable ids precede the cursor but gained requests since the last flush.
    batch.push(...withJournal(j => j.pending()).filter(b => b.id <= cursor).slice(0, 256 - batch.length));
  }
  for (const b of batch) {
    try {
      const quantity = await settleRequestBucket(b);
      withJournal(j => j.acknowledge(b.id, b.quantity, now));
      if (quantity) written.push({ sandboxId: b.sandbox_id, quantity });
    } catch (error) { failure ??= error; }
    // Rotate even on failure: poison buckets cannot starve newer tenants.
    cursor = b.id;
  }
  const backlog = withJournal(j => j.backlog());
  if (backlog.buckets) console.warn('[billing] request backlog', JSON.stringify(backlog));
  if (failure) {
    // Carry what DID settle: one poison bucket must not make a healthy
    // sibling's settled usage invisible to the caller.
    if (failure && typeof failure === 'object') (failure as { settled?: unknown }).settled = written;
    throw failure;
  }
  return written;
}
