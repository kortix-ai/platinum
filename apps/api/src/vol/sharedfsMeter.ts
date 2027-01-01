// Shared volumes (fs_type 'sharedfs') in the block volumes' usage, limits and
// bill.
//
// The metadata service keeps each shared volume's counters exact as it
// commits every write (hosts/sharedfs/internal/metad/quota.go): files,
// logical bytes, and stored bytes (each distinct chunk once, from a scan at
// most every 10 minutes). Once a minute the region's leader reads them all in
// one call per 1,000 volumes (sfsMeterBatch) and writes them to the volume
// rows, in the columns block volumes use:
//
//   logical_bytes, file_count   GET /v1/volumes/:v usage, every minute
//   unique_bytes                (a fork: only what it adds to the volume it
//                               was forked from, metad/forkusage.go)
//                               the bill and the org's stored-bytes budget:
//                               volume_billing_record opens a billing
//                               interval at the volume price when it moves,
//                               and volume_org_usage sums it per org. Written
//                               when it moves by 1% or 64 MiB, or hourly, so
//                               a busy volume does not churn intervals
//   swept_at, swept_bytes       when and what unique_bytes was last set from
//                               (the block sweep never records a shared
//                               volume: recordSweep skips them)
//
// The same call sets each volume's byte quota, which every mount enforces
// (ENOSPC past it): the volume's size cap, lowered to what the org's
// stored-bytes budget still has room for. The org's room is read once per
// pass, so several volumes of one org filling at once can take it past its
// budget by what they write within a pass (about a minute), as block volume
// mount commits can (assertStoredBudget never refuses those). Without a
// growth snapshot, an org's exact read is kept for up to ROOM_REUSE_MS and
// brought up to date by a cheap read on each pass (orgRoom below).

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sfsOrgWriteOps, volLimits } from '../config';
import { PT_REGION } from '../cpRegion';
import { volumeSizeCap } from './limits';
import { orgStoredBytes, orgStoredExactMarked, orgStoredFromMark, orgStoredUpperBound, type OrgStoredMark } from './service';
import { sfsMeterBatch, sharedfsFilesConfigured, type SfsMeter } from './sharedfsFiles';

type Tx = any;
const GIB = 1024 ** 3;
const PAGE = 1000;
/** unique_bytes moves when it changed by this fraction, or this many bytes, or this long ago. */
const BILL_FRACTION = 0.01;
const BILL_BYTES = 64 * 1024 * 1024;
const BILL_EVERY_MS = 60 * 60_000;

type Row = { id: string; org_id: string; max_bytes: number | null; size_gb: number; logical_bytes: number; unique_bytes: number; swept_at: string | null };

/**
 * The byte quota a shared volume's mounts enforce. `room`: what its org's
 * budget has left (null = no budget). 0 is a quota (an empty volume of an
 * org with nothing left takes no bytes); null is none (no size, no budget).
 */
export function sharedfsQuota(v: { maxBytes: number | null; sizeGb: number; logicalBytes: number }, room: number | null): number | null {
  const cap = volumeSizeCap({ maxBytes: v.maxBytes, sizeGb: v.sizeGb } as any);
  const left = room === null ? null : Math.max(0, Number(v.logicalBytes) + Math.max(0, room));
  if (!(cap > 0)) return left;
  return left === null ? cap : Math.min(cap, left);
}

/** A quota as the metadata service's batch takes it: max_bytes (0 = no room), or no_limit. */
export function quotaItem(q: number | null): { max_bytes: number } | { no_limit: true } {
  return q === null ? { no_limit: true } : { max_bytes: Math.max(0, Math.trunc(q)) };
}

/** One page of this region's live shared volumes, in id order after `after`: the meter's read, along
 *  volumes_sharedfs_live_id_idx (migrations/2026-12-09-volumes-sharedfs-meter-index.sql). */
export function sharedfsPageSql(after: string, region: string | null) {
  return sql`
      SELECT id, org_id, max_bytes, size_gb, logical_bytes, unique_bytes, swept_at FROM volumes
       WHERE fs_type = 'sharedfs' AND driver = 'vold' AND deleted_at IS NULL AND id > ${after}
         ${region ? sql`AND region IS NOT DISTINCT FROM ${region}` : sql``}
       ORDER BY id LIMIT ${PAGE}`;
}

/** Whether a measured stored figure should be written to unique_bytes (the bill). */
export function billMoves(prev: number, next: number, sweptAt: Date | null, now = Date.now()): boolean {
  if (next === prev) return sweptAt === null || now - sweptAt.getTime() >= BILL_EVERY_MS;
  if (sweptAt === null || now - sweptAt.getTime() >= BILL_EVERY_MS) return true;
  const d = Math.abs(next - prev);
  return d >= BILL_BYTES || d >= BILL_FRACTION * Math.max(prev, 1);
}

/**
 * The billed figure for a measurement: stored when measured, else logical
 * (never less than stored). A fork not measured yet has none (null): most of
 * its logical bytes are its source's, billed there, so its bill stays put.
 */
export function billedBytes(m: SfsMeter): number | null {
  if (m.fork && !m.stored_exact) return null;
  return Math.max(0, Math.trunc(m.stored_exact ? Number(m.stored) : Number(m.bytes)));
}

/**
 * AN ORG'S ROOM, WITHOUT AN EXACT READ ON EVERY PASS.
 *
 * The exact read (orgStoredBytes' measure) sums every counted volume's uploads
 * since its sweep. Prod 2026-12-10, an org with ~31k counted volumes whose
 * block sweep had not landed in 9 days: 14-26 s of IO/DataFileRead each, every
 * pass (once a minute), and on the background lane the 5 s hedge sent it a
 * second time beside the first: about half of every minute with one of them
 * running. Its growth snapshot never stood in for it: the snapshot's own read
 * hit the 30 s statement timeout, and this meter's bills move the org's swept
 * bytes every pass, which retires a snapshot anyway (vol/service.ts
 * orgStoredBound).
 *
 * So the bound is tried first, as before. Without one, the org's last exact
 * read is kept for ROOM_REUSE_MS as a mark (vol/service.ts OrgStoredMark): its
 * growth up to a cutoff. Each pass adds what the database says now: the swept
 * bytes (this meter's own bills included), the uploads after the cutoff, and
 * the open reservations, the cheap reads orgStoredBound makes. That is never
 * below the exact number (orgStoredFromMark), so a kept read never overstates
 * the room, and it is the used bytes that are kept, not a room: a budget
 * changed since is applied as it is now. A room under ROOM_REUSE_MIN_FRACTION
 * of the budget, or a mark too old, is read exactly, as every pass did.
 *
 * The exact read runs in a READ ONLY transaction: it holds one connection of
 * the pool that serves it (the background lane, outside a request) for its
 * seconds, nothing is queued behind it there, and a statement in a transaction
 * is never hedged (db/readOnlyRetry.ts). Not on retentionDb: that client's one
 * connection also runs the growth snapshot reads, which for this org time out
 * at 30 s, and the pass would wait behind them.
 */
export const ROOM_REUSE_MS = 10 * 60_000;
export const ROOM_REUSE_MIN_FRACTION = 0.1;
type Kept = { mark: OrgStoredMark; at: number };
const kept = new Map<string, Kept>();
/** Tests only: forget every org's kept read. */
export function resetMeterRoomsForTests(): void { kept.clear(); }

export type RoomReads = {
  bound: (orgId: string) => Promise<number | null>;
  exact: (orgId: string) => Promise<{ bytes: number; mark: OrgStoredMark }>;
  fromMark: (orgId: string, mark: OrgStoredMark) => Promise<number | null>;
};
const ROOM_READS: RoomReads = {
  bound: (orgId) => orgStoredUpperBound(orgId),
  exact: (orgId) => db.transaction((tx: Tx) => orgStoredExactMarked(orgId, tx), { accessMode: 'read only' }),
  fromMark: (orgId, mark) => orgStoredFromMark(orgId, mark),
};

/** What the org's stored-bytes budget `cap` (as it is now) has left, for this pass. */
export async function orgRoom(orgId: string, cap: number, now: number, reads: RoomReads = ROOM_READS): Promise<number> {
  const bound = await reads.bound(orgId);
  if (bound !== null) return cap - bound;
  const k = kept.get(orgId);
  if (k && now - k.at >= 0 && now - k.at < ROOM_REUSE_MS) {
    const used = await reads.fromMark(orgId, k.mark);
    if (used !== null && cap - used >= cap * ROOM_REUSE_MIN_FRACTION) return cap - used;
  }
  const exact = await reads.exact(orgId);
  kept.set(orgId, { mark: exact.mark, at: now });
  return cap - exact.bytes;
}

export type MeterPass = { volumes: number; measured: number; billed: number; busy: number; errors: number };

/**
 * One pass over this region's live shared volumes: set their quotas, record
 * their counters, and bill their stored bytes (see the top of this file).
 */
export async function meterSharedfs(opts: { now?: number; batch?: typeof sfsMeterBatch; reads?: RoomReads } = {}): Promise<MeterPass> {
  const out: MeterPass = { volumes: 0, measured: 0, billed: 0, busy: 0, errors: 0 };
  const batch = opts.batch ?? sfsMeterBatch;
  if (!opts.batch && !sharedfsFilesConfigured()) return out;
  const now = opts.now ?? Date.now();
  for (const [orgId, k] of kept) if (!(now - k.at < ROOM_REUSE_MS)) kept.delete(orgId);
  const room = new Map<string, number | null>();
  let after = '';
  for (;;) {
    const rows = await db.execute(sharedfsPageSql(after, PT_REGION || null)) as Row[];
    if (!rows.length) break;
    after = rows[rows.length - 1]!.id;
    out.volumes += rows.length;
    for (const r of rows) {
      if (room.has(r.org_id)) continue;
      const gib = volLimits(r.org_id).volMaxStoredGiB;
      room.set(r.org_id, gib === null ? null : await orgRoom(r.org_id, gib * GIB, now, opts.reads));
    }
    const items = rows.map((r) => ({
      id: r.id, org: r.org_id, org_write_ops: sfsOrgWriteOps(r.org_id),
      ...quotaItem(sharedfsQuota({ maxBytes: r.max_bytes === null ? null : Number(r.max_bytes), sizeGb: Number(r.size_gb), logicalBytes: Number(r.logical_bytes) }, room.get(r.org_id) ?? null)),
    }));
    const res = await batch(items);
    out.errors += Object.keys(res.errors).length;
    const measured = rows.filter((r) => res.volumes[r.id]).map((r) => ({ r, m: res.volumes[r.id]! }));
    out.measured += measured.length;
    if (!measured.length) { if (rows.length < PAGE) break; continue; }
    // The counters: no billing column moves, so the billing trigger answers
    // at once (0160: its open interval already bills these bytes).
    await db.execute(sql`
      UPDATE volumes v SET logical_bytes = x.l, file_count = x.f
        FROM jsonb_to_recordset(${JSON.stringify(measured.map(({ r, m }) => ({ id: r.id, l: Math.max(0, Math.trunc(Number(m.bytes))), f: Math.max(0, Math.trunc(Number(m.files))) })))}::jsonb)
             AS x(id text, l bigint, f bigint)
       WHERE v.id = x.id AND (v.logical_bytes <> x.l OR v.file_count <> x.f)`);
    const bills = measured
      .map(({ r, m }) => ({ r, bytes: billedBytes(m) }))
      .flatMap(({ r, bytes }) => (bytes !== null && billMoves(Number(r.unique_bytes), bytes, r.swept_at ? new Date(r.swept_at) : null, now) ? [{ id: r.id, bytes }] : []));
    if (bills.length) {
      const r = await recordSharedfsBill(bills);
      out.billed += r.billed;
      out.busy += r.busy;
    }
    if (rows.length < PAGE) break;
  }
  return out;
}

/**
 * Write measured stored bytes to unique_bytes. As recordSweep: rows locked
 * in id order SKIP LOCKED, and a volume whose open billing interval the meter
 * (sampleVolumeBilling) holds is left for the next pass, never waited on.
 */
async function recordSharedfsBill(bills: Array<{ id: string; bytes: number }>): Promise<{ billed: number; busy: number }> {
  return db.transaction(async (tx: Tx) => {
    await tx.execute(sql`SELECT set_config('platinum.billing_at', date_trunc('milliseconds', clock_timestamp())::text, true)`);
    const ids = bills.map((b) => b.id).sort();
    const inIds = sql.join(ids.map((id) => sql`${id}`), sql`, `);
    const got = (await tx.execute(sql`SELECT id FROM volumes WHERE id IN (${inIds}) ORDER BY id FOR NO KEY UPDATE SKIP LOCKED`) as Array<{ id: string }>).map((r) => r.id);
    if (!got.length) return { billed: 0, busy: ids.length };
    const inGot = sql.join(got.map((id) => sql`${id}`), sql`, `);
    const open = (await tx.execute(sql`SELECT DISTINCT resource_id AS id FROM volume_billing_intervals
      WHERE source_kind = 'volumes' AND resource_id IN (${inGot}) AND ended_at IS NULL`) as Array<{ id: string }>).map((r) => r.id);
    const claimed = new Set((await tx.execute(sql`SELECT resource_id AS id FROM volume_billing_intervals
      WHERE source_kind = 'volumes' AND resource_id IN (${inGot}) AND ended_at IS NULL
      ORDER BY id FOR UPDATE SKIP LOCKED`) as Array<{ id: string }>).map((r) => r.id));
    const free = new Set(got.filter((id) => !open.includes(id) || claimed.has(id)));
    const write = bills.filter((b) => free.has(b.id));
    if (write.length) {
      await tx.execute(sql`
        UPDATE volumes v SET unique_bytes = x.bytes, swept_bytes = x.bytes, swept_at = now()
          FROM jsonb_to_recordset(${JSON.stringify(write)}::jsonb) AS x(id text, bytes bigint)
         WHERE v.id = x.id AND v.fs_type = 'sharedfs' AND v.deleted_at IS NULL`);
    }
    return { billed: write.length, busy: ids.length - write.length };
  });
}

/** A new shared volume's quota, as the metering pass would set it: its size, lowered to its org's stored-bytes room. */
export async function newSharedfsQuota(orgId: string, v: { maxBytes: number | null; sizeGb: number; logicalBytes?: number }): Promise<number | null> {
  const gib = volLimits(orgId).volMaxStoredGiB;
  const room = gib === null ? null : gib * GIB - await orgStoredBytes(orgId, db, { bounded: true });
  return sharedfsQuota({ ...v, logicalBytes: v.logicalBytes ?? 0 }, room);
}

/**
 * Tell the metadata service a new shared volume's org (its chunks go to that
 * org's store of the block volumes: hosts/sharedfs/internal/metad/orgstore.go)
 * and, given one, its byte quota, before its first mount writes any: else
 * its mounts enforce no quota (df shows 1 TiB) until the next metering pass.
 * Best effort: the metering pass names every live volume's org and quota
 * again within a minute.
 */
export async function registerSharedfsOrg(id: string, orgId: string, maxBytes?: number | null, batch: typeof sfsMeterBatch = sfsMeterBatch): Promise<void> {
  if (batch === sfsMeterBatch && !sharedfsFilesConfigured()) return;
  // 0 is sent: a volume made with no room left takes nothing from its first mount
  const item = { id, org: orgId, ...(maxBytes !== undefined ? quotaItem(maxBytes) : {}) };
  await batch([item]).catch((e: any) => console.warn(`[sharedfs] org of ${id} not registered yet: ${e?.message ?? e}`));
}
