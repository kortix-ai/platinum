// One settled charge of the egress, template build or snapshot meter, or of a browser's CAPTCHA solve.
//
// Every meter writes the same three things for a settled quantity, inside the
// transaction that also moves its own cursor (billed_through, settled_bytes):
//
//   1. one billing_events row at the price read now and stamped on it, under an
//      id derived from the settlement key, so a replay inserts nothing;
//   2. the period accruals (org, and the member when attributed) when the
//      accumulator sink is on;
//   3. the credit debit when enforcement covers the org (billing.mode live).
//
// Rows 2 and 3 go through the settlement outbox exactly like inference
// (api/inference.ts): recorded in the caller's transaction, shipped by the
// caller after commit, picked up by the shipper loop if that ship fails. The
// debit's outbox key is its ledger idempotency key, so the same settlement can
// never charge twice.
//
// Callers check configLoaded() and billingSinks().metering before pricing
// anything, and resolve enforcement BEFORE opening their transaction
// (debitEnabledFor may query).
import { sql } from 'drizzle-orm';
import { cfgNumber } from './config';
import { debitEnabledFor } from './billingFinalize';
import { ledgerDedupReady } from './billingGuard';
import { recordSettlementRows, type SettlementKind, type SettlementRow } from './billingSettlementShip';
import { USAGE_DIVISORS } from './usageSource';

type MeterName = 'egress' | 'residential_proxy' | 'template_build' | 'snapshot_storage' | 'worker_storage' | 'captcha';

type Charge = {
  /** Deterministic settlement key: the same settled interval always yields the same key. */
  key: string;
  meter: MeterName;
  kind: SettlementKind;
  orgId: string;
  userId: string | null;
  sandboxId: string | null;
  eventType: string;
  sizeClass: string;
  quantity: number;
  unitPriceMicros: number;
  ts: Date;
  metadata?: Record<string, unknown>;
};

type Tx = { execute: (q: any) => Promise<any> };

/** A whole, non-negative µ$ price from config (validateMicrosPrice already refuses fractions). */
export const meterPrice = (key: string): number => Math.max(0, Math.round(cfgNumber(key)));

/** µ$ for a quantity at a price, using the size_class divisor every reader uses. Exact integer rounding. */
export function chargeMicros(quantity: number, unitPriceMicros: number, sizeClass: string): number {
  const d = BigInt(USAGE_DIVISORS[sizeClass] ?? 1);
  const raw = BigInt(Math.max(0, Math.trunc(quantity))) * BigInt(Math.max(0, Math.trunc(unitPriceMicros)));
  const micros = Number((raw + d / 2n) / d);
  if (!Number.isSafeInteger(micros)) throw new Error('meter charge exceeds safe integer range');
  return micros;
}

/**
 * Which of these orgs a settlement may debit. Resolved before any transaction
 * opens. A ledger without its dedup guard is never debited: usage is still
 * recorded and accrued, as in inference.ts.
 */
export async function debitScope(orgIds: Iterable<string>, label: string): Promise<(orgId: string) => boolean> {
  const on = new Set<string>();
  for (const org of new Set(orgIds)) if (await debitEnabledFor(org)) on.add(org);
  if (on.size && !(await ledgerDedupReady())) {
    console.error(`[${label}] not debiting ${on.size} org(s): the credit_ledger dedup guard is NOT enforcing, so a `
      + 'replayed debit could charge twice; usage is still recorded and accrued');
    on.clear();
  }
  return (orgId) => on.has(orgId);
}

const periodOf = (ts: Date) => new Date(Date.UTC(ts.getUTCFullYear(), ts.getUTCMonth(), 1)).toISOString();

/**
 * Record one charge inside the caller's transaction. Returns the outbox keys to
 * ship once that transaction commits; [] when this key was already recorded.
 */
export async function recordCharge(tx: Tx, c: Charge, opts: { enforced: boolean; accumulators: boolean }): Promise<string[]> {
  if (!(c.quantity > 0)) return [];
  const inserted = await tx.execute(sql`
    INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, quantity, unit_price_micros, ts)
    VALUES (${`bill_${c.key}`}, ${c.orgId}, ${c.sandboxId}, ${c.userId}, ${c.eventType}, ${c.sizeClass},
            ${Math.trunc(c.quantity)}, ${c.unitPriceMicros}, ${c.ts.toISOString()}::timestamptz)
    ON CONFLICT (id) DO NOTHING RETURNING id`) as unknown as unknown[];
  if (!inserted.length) return [];
  const micros = chargeMicros(c.quantity, c.unitPriceMicros, c.sizeClass);
  if (micros <= 0) return [];
  const period = periodOf(c.ts);
  const owed: SettlementRow[] = [];
  if (opts.accumulators) {
    owed.push({ key: `${c.key}#org`, kind: c.kind, target: 'org', orgId: c.orgId, sandboxId: c.sandboxId, periodStart: period, micros });
    if (c.userId) owed.push({ key: `${c.key}#user`, kind: c.kind, target: 'user', orgId: c.orgId, userId: c.userId, sandboxId: c.sandboxId, periodStart: period, micros });
  }
  if (opts.enforced) {
    owed.push({ key: c.key, kind: c.kind, target: 'debit', orgId: c.orgId, sandboxId: c.sandboxId, periodStart: period, micros,
      bumpDebited: opts.accumulators, metadata: { meter: c.meter, period, quantity: Math.trunc(c.quantity), ...c.metadata } });
  }
  return recordSettlementRows(tx, owed);
}
