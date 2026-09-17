// SHIP A SETTLEMENT: the regional outbox row becomes period accrual and a
// credit debit in the GLOBAL database, exactly once.
//
// Why this exists: a flush (billingFinalize) runs in the region's database —
// watermark, usage rows, segments — and the money side of the same interval
// lives in the home region's database (db/ownership.ts). One transaction
// cannot span the two. The flush commits an outbox row keyed by the usage
// idempotency key; this module moves it.
//
// Exactly once, from at-least-once: the global transaction first INSERTs the
// key into billing_settlement_claims ON CONFLICT DO NOTHING RETURNING. Only a
// returned row proceeds to the period upserts (which are additive and would
// double-count on a blind retry) and to the debit (which dedups on the same
// key in credit_ledger anyway). A shipment that applied but lost its
// acknowledgement — crash between the global commit and the outbox stamp — is
// retried, finds no returned row, and just stamps the outbox.
//
// In a single-database deployment dbGlobal === db and all of this is two short
// local transactions instead of one. The behaviour is identical.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { useCredits } from './credits';

export type ShipOutcome =
  | { status: 'shipped'; applied: boolean; debitedMicros: number }
  | { status: 'already' }
  | { status: 'missing' }
  | { status: 'failed'; error: string };

type OutboxRow = {
  key: string; sandbox_id: string; org_id: string; user_id: string | null;
  period_start: string; micros: number | string; settles: number;
  enforced: boolean; accrue: boolean; metadata: Record<string, unknown> | null;
  shipped_at: string | null; attempts: number;
};

export async function shipSettlement(key: string): Promise<ShipOutcome> {
  const rows = await db.execute(sql`
    SELECT key, sandbox_id, org_id, user_id, period_start::text AS period_start, micros, settles,
           enforced, accrue, metadata, shipped_at::text AS shipped_at, attempts
      FROM billing_settlement_outbox WHERE key = ${key}`) as unknown as OutboxRow[];
  const row = rows[0];
  if (!row) return { status: 'missing' };
  if (row.shipped_at) return { status: 'already' };
  const micros = Math.round(Number(row.micros));
  try {
    const out = await dbGlobal.transaction(async (g) => {
      const claimed = await g.execute(sql`
        INSERT INTO billing_settlement_claims (key, org_id) VALUES (${row.key}, ${row.org_id})
        ON CONFLICT (key) DO NOTHING RETURNING key`) as unknown as Array<{ key: string }>;
      if (!claimed.length) return { applied: false, debitedMicros: 0 };
      if (row.accrue && micros > 0) {
        await g.execute(sql`
          INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, settle_count)
          VALUES (${row.org_id}, ${row.period_start}::timestamptz, ${micros}, ${row.settles})
          ON CONFLICT (org_id, period_start) DO UPDATE
            SET accrued_micros = billing_usage_period_org.accrued_micros + EXCLUDED.accrued_micros,
                settle_count   = billing_usage_period_org.settle_count   + EXCLUDED.settle_count,
                updated_at     = now()`);
        if (row.user_id) {
          await g.execute(sql`
            INSERT INTO billing_usage_period_user (org_id, user_id, period_start, accrued_micros, settle_count)
            VALUES (${row.org_id}, ${row.user_id}, ${row.period_start}::timestamptz, ${micros}, ${row.settles})
            ON CONFLICT (org_id, user_id, period_start) DO UPDATE
              SET accrued_micros = billing_usage_period_user.accrued_micros + EXCLUDED.accrued_micros,
                  settle_count   = billing_usage_period_user.settle_count   + EXCLUDED.settle_count,
                  updated_at     = now()`);
        }
      }
      let debitedMicros = 0;
      if (row.enforced && micros > 0) {
        const res = await useCredits({
          orgId: row.org_id,
          amountMicros: micros,
          idempotencyKey: row.key,
          description: 'sandbox usage',
          metadata: row.metadata ?? undefined,
          tx: g,
        });
        if (!res.applied) {
          console.warn(`[billing] debit already applied, not charging again sandbox=${row.sandbox_id} key=${row.key} micros=${micros}`);
        } else {
          debitedMicros = micros;
          if (row.accrue) {
            await g.execute(sql`
              UPDATE billing_usage_period_org
                 SET debited_micros = debited_micros + ${debitedMicros}, updated_at = now()
               WHERE org_id = ${row.org_id} AND period_start = ${row.period_start}::timestamptz`);
          }
        }
      }
      return { applied: true, debitedMicros };
    });
    await db.execute(sql`
      UPDATE billing_settlement_outbox SET shipped_at = now(), attempts = attempts + 1, last_error = NULL WHERE key = ${key}`);
    return { status: 'shipped', ...out };
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    await db.execute(sql`
      UPDATE billing_settlement_outbox SET attempts = attempts + 1, last_error = ${msg} WHERE key = ${key}`).catch(() => {});
    return { status: 'failed', error: msg };
  }
}

/** Ship every unshipped row old enough for its attempt count. Returns how many shipped. */
export async function shipPendingSettlements(limit = 100): Promise<{ shipped: number; failed: number }> {
  // Backoff by attempts: 0 → now, 1 → 5 s, 2 → 30 s, 3+ → 5 min. Ordered oldest first.
  const rows = await db.execute(sql`
    SELECT key FROM billing_settlement_outbox
     WHERE shipped_at IS NULL
       AND created_at < now() - (CASE WHEN attempts = 0 THEN interval '0'
                                      WHEN attempts = 1 THEN interval '5 seconds'
                                      WHEN attempts = 2 THEN interval '30 seconds'
                                      ELSE interval '5 minutes' END)
     ORDER BY created_at ASC
     LIMIT ${limit}`) as unknown as Array<{ key: string }>;
  let shipped = 0, failed = 0;
  for (const { key } of rows) {
    const out = await shipSettlement(key);
    if (out.status === 'failed') failed++; else shipped++;
  }
  return { shipped, failed };
}

const TICK_MS = 2_000;
let timer: ReturnType<typeof setInterval> | null = null;
let passing = false;
let nudged: ReturnType<typeof setTimeout> | null = null;

async function pass(): Promise<void> {
  if (passing) return;
  passing = true;
  try {
    const r = await shipPendingSettlements();
    if (r.failed) console.warn(`[billing] settlement shipper: ${r.shipped} shipped, ${r.failed} failed (kept for retry)`);
  } catch (e: any) {
    console.error(`[billing] settlement shipper pass failed: ${e?.message ?? e}`);
  } finally { passing = false; }
}

/** Region-leader loop: moves outbox rows the flushes could not ship themselves. */
export function startSettlementShipper(): void {
  if (timer) return;
  timer = setInterval(() => { void pass(); }, TICK_MS);
  timer.unref?.();
  void pass();
  console.log(`[billing] settlement shipper started (every ${TICK_MS / 1000}s)`);
}

/** A flush inside a caller's transaction asks for a pass soon after that transaction can have committed. */
export function nudgeSettlementShipper(): void {
  if (!timer || nudged) return;
  nudged = setTimeout(() => { nudged = null; void pass(); }, 250);
  nudged.unref?.();
}

export function stopSettlementShipperForTests(): void {
  if (timer) clearInterval(timer);
  timer = null;
  if (nudged) clearTimeout(nudged);
  nudged = null;
}
