// Snapshot storage meter: user snapshots (snapshots.kind = 'user', taken by
// POST /v1/sandboxes/:id/snapshot) bill GiB-hours of their unique bytes from
// created_at until the snapshot is deleted or its sandbox is.
//
// snapshots.billed_through is the cursor. Each settlement locks the row, bills
// [COALESCE(billed_through, created_at), end) and moves billed_through to end in
// the same transaction as the billing_events row and the outbox rows, so a
// replay finds nothing left to bill. end = LEAST(now, sandbox.deleted_at): a
// deleted sandbox's snapshots stop accruing with it, except a durable one
// (snapshotsDurable.ts), which outlives its sandbox and accrues until it is
// deleted itself. One settlement bills at most the last hour before end
// (MAX_SNAPSHOT_SETTLE_MS).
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
 * The meter columns of a new snapshot row, from the host's sandbox.snapshot
 * result. A user snapshot is billed on allocatedBytes (blocks it actually
 * occupies on disk, so a reflinked or sparse image is not billed at its
 * apparent size). An agent too old to report allocatedBytes only gives the
 * apparent sizeBytes, which bills a sparse rootfs at its full size forever:
 * that row is left unbilled (kind NULL), under-billing rather than over.
 */
export function snapshotMeterFields(
  result: { allocatedBytes?: unknown; sizeBytes?: unknown } | null | undefined,
  userSnapshot: boolean,
): { uniqueBytes: number; kind: 'user' | null } {
  const pick = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  const allocated = pick(result?.allocatedBytes);
  return { uniqueBytes: allocated ?? pick(result?.sizeBytes) ?? 0, kind: userSnapshot && allocated != null ? 'user' : null };
}
const GIB = 1024 * 1024 * 1024;
// Longest interval one settlement bills. Time the cursor did not move through
// (metering off, a stalled leader) is forgiven past this, the same idea as the
// uptime sampler's MAX_SAMPLE_SECS, instead of back-billing all of it at once.
const MAX_SNAPSHOT_SETTLE_MS = 3600_000;

type SnapshotSettleCtx = { enforced: (orgId: string) => boolean; accumulators: boolean; price: number };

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
           (EXTRACT(EPOCH FROM CASE WHEN s.durable THEN NULL ELSE sb.deleted_at END) * 1000)::bigint AS deleted_ms,
           sb.org_id, sb.created_by
      FROM snapshots s JOIN sandboxes sb ON sb.id = s.sandbox_id
     WHERE s.id = ${snapshotId} AND s.kind = 'user'
     FOR UPDATE OF s`) as any[];
  const r = rows[0];
  if (!r) return [];
  const toMs = Math.min(endMs, r.deleted_ms == null ? Infinity : Number(r.deleted_ms));
  const fromMs = Math.max(Number(r.from_ms), toMs - MAX_SNAPSHOT_SETTLE_MS);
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
       AND COALESCE(s.billed_through, s.created_at) < LEAST(${end}::timestamptz,
             CASE WHEN s.durable THEN 'infinity'::timestamptz ELSE COALESCE(sb.deleted_at, 'infinity') END)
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
