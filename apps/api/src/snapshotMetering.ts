// Snapshot storage meter: user snapshots (snapshots.kind = 'user', taken by
// POST /v1/sandboxes/:id/snapshot) bill GiB-hours of their unique bytes from
// created_at until the snapshot is deleted or its sandbox is.
//
// snapshots.billed_through is the cursor. Each settlement locks the row, bills
// [COALESCE(billed_through, created_at), end) and moves billed_through to end in
// the same transaction as the billing_events row and the outbox rows, so a
// replay finds nothing left to bill. end = LEAST(now, sandbox.deleted_at): a
// deleted sandbox's snapshots stop accruing with it.
//
// The leader's billing loop sweeps every 10 minutes; DELETE of a snapshot
// settles its tail in the same transaction that removes the row.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { billingSinks, configLoaded, K } from './config';
import { shipKeys } from './billingSettlementShip';
import { debitScope, meterPrice, recordCharge } from './meterCharge';

type Tx = { execute: (q: any) => Promise<any> };

/**
 * The bytes a snapshot is billed for, from the host's sandbox.snapshot
 * result: allocatedBytes (blocks the snapshot actually occupies on disk, so a
 * reflinked or sparse image is not billed at its apparent size) when the
 * agent reports it, else sizeBytes.
 */
export function snapshotBilledBytes(result: { allocatedBytes?: unknown; sizeBytes?: unknown } | null | undefined): number {
  const pick = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  return pick(result?.allocatedBytes) ?? pick(result?.sizeBytes) ?? 0;
}
const GIB = 1024 * 1024 * 1024;

export type SnapshotSettleCtx = { enforced: (orgId: string) => boolean; accumulators: boolean; price: number };

/** The pricing context, or null when nothing may be metered right now. */
export async function snapshotSettleCtx(orgIds: Iterable<string>): Promise<SnapshotSettleCtx | null> {
  if (!configLoaded()) return null;
  const sinks = billingSinks();
  if (!sinks.metering) return null;
  return { enforced: await debitScope(orgIds, 'snapshot-billing'), accumulators: sinks.accumulators, price: meterPrice(K.SNAPSHOT_PRICE) };
}

/**
 * Settle one user snapshot up to `endMs` inside the caller's transaction.
 * Returns the outbox keys to ship after commit.
 */
export async function settleSnapshotTx(tx: Tx, snapshotId: string, endMs: number, ctx: SnapshotSettleCtx): Promise<string[]> {
  // Millisecond precision on both ends: the cursor written back is a JS
  // instant, so the next settlement starts exactly where this one stopped.
  const rows = await tx.execute(sql`
    SELECT s.id, s.sandbox_id, GREATEST(s.unique_bytes, 0)::bigint AS bytes,
           (EXTRACT(EPOCH FROM date_trunc('milliseconds', COALESCE(s.billed_through, s.created_at))) * 1000)::bigint AS from_ms,
           (EXTRACT(EPOCH FROM sb.deleted_at) * 1000)::bigint AS deleted_ms,
           sb.org_id, sb.created_by
      FROM snapshots s JOIN sandboxes sb ON sb.id = s.sandbox_id
     WHERE s.id = ${snapshotId} AND s.kind = 'user'
     FOR UPDATE OF s`) as any[];
  const r = rows[0];
  if (!r) return [];
  const fromMs = Number(r.from_ms);
  const toMs = Math.min(endMs, r.deleted_ms == null ? Infinity : Number(r.deleted_ms));
  if (!(toMs > fromMs)) return [];
  await tx.execute(sql`UPDATE snapshots SET billed_through = ${new Date(toMs).toISOString()}::timestamptz WHERE id = ${snapshotId}`);
  const gibSeconds = Math.round((Number(r.bytes) / GIB) * ((toMs - fromMs) / 1000));
  return recordCharge(tx, {
    key: `snapshot:${snapshotId}:${fromMs}:${toMs}`,
    meter: 'snapshot_storage', kind: 'snapshot',
    orgId: r.org_id, userId: r.created_by ?? null, sandboxId: r.sandbox_id,
    eventType: 'sandbox.snapshot', sizeClass: 'storage',
    quantity: gibSeconds, unitPriceMicros: ctx.price, ts: new Date(),
    metadata: { snapshotId, from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), bytes: Number(r.bytes) },
  }, { enforced: ctx.enforced(r.org_id), accumulators: ctx.accumulators });
}

/** Leader sweep: settle every user snapshot with unbilled time, oldest cursor first. */
export async function sampleSnapshotBilling(opts: { now?: Date; limit?: number } = {}): Promise<{ settled: number; failed: number }> {
  const out = { settled: 0, failed: 0 };
  const limit = Math.max(1, Math.min(5000, Math.trunc(opts.limit ?? 1000)));
  const endMs = (opts.now ?? new Date()).getTime();
  const end = new Date(endMs).toISOString();
  const due = await db.execute(sql`
    SELECT s.id, sb.org_id
      FROM snapshots s JOIN sandboxes sb ON sb.id = s.sandbox_id
     WHERE s.kind = 'user'
       AND COALESCE(s.billed_through, s.created_at) < LEAST(${end}::timestamptz, COALESCE(sb.deleted_at, 'infinity'))
     ORDER BY COALESCE(s.billed_through, s.created_at)
     LIMIT ${limit}`) as unknown as Array<{ id: string; org_id: string }>;
  if (!due.length) return out;
  const ctx = await snapshotSettleCtx(due.map((d) => d.org_id));
  if (!ctx) return out;
  for (const d of due) {
    try {
      const keys = await db.transaction((tx) => settleSnapshotTx(tx, d.id, endMs, ctx));
      if (keys.length) await shipKeys(keys);
      out.settled++;
    } catch (e: any) {
      out.failed++;
      console.warn(`[snapshot-billing] settle ${d.id} failed (retried next pass): ${e?.message ?? e}`);
    }
  }
  return out;
}
