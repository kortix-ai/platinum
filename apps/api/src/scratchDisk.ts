// Scratch disks: a root-volume sandbox's never-saved local disk (PTXP v2 P1,
// docs/internal/ptxp-v2.md §2 "Rebuildable", §3 "Scratch", §8 row C).
//
// WHY. A PTXP box kept everything on its root volume: the OS, the user's code,
// every cache, node_modules and Docker data, all versioned and replicated on
// one schedule. On 2026-10-27 that tree reached ~4.2M files, the save path's
// file index hit its cap, saves failed for four hours and a stop dropped
// 14.6 GB of work (docs/internal/root-disk-unsaved.md). The bytes that matter
// are a few GB; tens of GB of rebuildable data took them down. A scratch disk
// is where the rebuildable bytes go instead: it is never versioned, never
// replicated and never part of a save.
//
// MODEL. One sandbox_scratch_disks row per sandbox (id = the sandbox id):
//   - the host that holds the file (<data root>/scratch/<id>.img) is host_id;
//   - every boot op enqueued for the sandbox carries `scratch: {sizeGb}` (see
//     scratchForCommand, called by enqueueHostCommand) and moves host_id to the
//     host it is enqueued on; a boot on another host starts empty there, and the
//     old host's file is offered for deletion (reconcileScratchReport);
//   - hosts report the files they hold with their allocated bytes; the row is
//     'present' (billed) while its host reports it;
//   - a stopped sandbox's file is kept 7 days, then evicted; under disk
//     pressure a host evicts stopped sandboxes' files oldest first
//     (evictableScratch); the sandbox's delete deletes it.
//
// Behind flags.scratch_disk_enabled (per org: org_overrides.scratchDisk) and
// only for root-volume sandboxes in P1.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { SCRATCH_KEEP_STOPPED_MS, SCRATCH_MAX_GB, SCRATCH_MIN_GB, scratchDiskEnabled } from './config';

type Ex = { execute: (q: any) => Promise<any> };

/** A create's scratch request after validation. */
export type ScratchRequest = { sizeGb: number; from: string | null; fromHostId: string | null };

export class ScratchError extends Error {
  constructor(readonly status: 400 | 404, readonly code: string, message: string) { super(message); }
}

/**
 * Validate a create's scratch_gb / scratch_from. Returns null when the create
 * asks for no scratch disk.
 *
 *  - scratch_gb 0 or absent: none (scratch_from alone is refused);
 *  - only for a sandbox that boots from a volume (root_volume): a template
 *    sandbox already keeps its whole disk on its host, and its stop/resume
 *    path (memory snapshots that name every disk) does not carry one;
 *  - scratch_from names a sandbox of the same org that has a scratch disk; its
 *    file is copied (reflink) only when the new sandbox lands on the same host,
 *    so its host is returned as a placement preference.
 */
export async function parseScratchCreate(
  orgId: string,
  raw: { scratch_gb?: number | null; scratch_from?: string | null; root_volume?: unknown },
  ex: Ex = db,
): Promise<ScratchRequest | null> {
  const sizeGb = raw.scratch_gb ?? 0;
  const from = raw.scratch_from ?? null;
  if (!sizeGb) {
    if (from) throw new ScratchError(400, 'bad_request', 'scratch_from needs scratch_gb');
    return null;
  }
  if (!Number.isInteger(sizeGb) || sizeGb < SCRATCH_MIN_GB || sizeGb > SCRATCH_MAX_GB) {
    throw new ScratchError(400, 'bad_request', `scratch_gb must be an integer from ${SCRATCH_MIN_GB} to ${SCRATCH_MAX_GB}`);
  }
  if (!raw.root_volume) {
    throw new ScratchError(400, 'bad_request', 'scratch_gb needs root_volume: a scratch disk belongs to a sandbox that boots from a volume');
  }
  if (!scratchDiskEnabled(orgId)) throw new ScratchError(404, 'not_found', 'scratch disks are not enabled for this organization');
  let fromHostId: string | null = null;
  if (from) {
    const rows = await ex.execute(sql`
      SELECT d.host_id FROM sandbox_scratch_disks d JOIN sandboxes s ON s.id = d.id
       WHERE d.id = ${from} AND d.org_id = ${orgId} AND s.org_id = ${orgId}
         AND d.state IN ('pending','present') AND s.deleted_at IS NULL`) as Array<{ host_id: string | null }>;
    if (!rows.length) throw new ScratchError(404, 'not_found', `scratch_from: sandbox ${from} has no scratch disk in this organization`);
    fromHostId = rows[0]!.host_id;
  }
  return { sizeGb, from, fromHostId };
}

/**
 * GiB a sandbox's scratch disk reserves in placement while it runs: its full
 * size, whatever it holds yet (a sparse file can fill to its size). 0 when it
 * has none. Added to disk_gb by every placement of the sandbox, and summed by
 * reconcileHostCapacity (scheduler.ts).
 */
export async function scratchReserveGb(sandboxId: string, ex: Ex = db): Promise<number> {
  const rows = await ex.execute(sql`
    SELECT size_gb FROM sandbox_scratch_disks WHERE id = ${sandboxId} AND state <> 'deleted'`) as Array<{ size_gb: number }>;
  return rows.length ? Number(rows[0]!.size_gb) : 0;
}

/** The row of a new sandbox's scratch disk, inside its spawn transaction. */
export async function insertScratchRow(
  tx: Ex,
  args: { sandboxId: string; orgId: string; createdBy: string | null; sizeGb: number; hostId: string },
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO sandbox_scratch_disks (id, org_id, created_by, size_gb, host_id, state)
    VALUES (${args.sandboxId}, ${args.orgId}, ${args.createdBy}, ${args.sizeGb}, ${args.hostId}, 'pending')
    ON CONFLICT (id) DO NOTHING`);
}

/**
 * The `scratch` field of a boot op enqueued for `sandboxId` on `hostId`, or
 * null when the sandbox has no scratch disk. Moves the row to that host: a
 * boot elsewhere starts an empty disk there ('pending' until that host reports
 * it), and the old host's file is no longer the sandbox's (it is offered for
 * deletion on that host's next report).
 */
export async function scratchForCommand(ex: Ex, sandboxId: string, hostId: string): Promise<{ sizeGb: number } | null> {
  const rows = await ex.execute(sql`
    UPDATE sandbox_scratch_disks
       SET host_id = ${hostId},
           state = CASE WHEN host_id IS DISTINCT FROM ${hostId} OR state = 'evicted' THEN 'pending' ELSE state END,
           allocated_bytes = CASE WHEN host_id IS DISTINCT FROM ${hostId} OR state = 'evicted' THEN 0 ELSE allocated_bytes END,
           updated_at = now()
     WHERE id = ${sandboxId} AND state <> 'deleted'
     RETURNING size_gb`) as Array<{ size_gb: number }>;
  return rows.length ? { sizeGb: Number(rows[0]!.size_gb) } : null;
}

/** What a host reports about one scratch file it holds. */
export type ScratchFileReport = { sandboxId: string; allocatedBytes: number; sizeBytes: number };

/** At most this many deletions offered per report: the host deletes them off its heartbeat path,
 *  but freeing a large file's extents is not free (see reapBatch in api/hosts.ts). */
export const SCRATCH_DROP_BATCH = 5;

const GIB = 1024 ** 3;
/**
 * The bytes a scratch disk is billed on: what it holds, rounded UP to a whole
 * GiB (a disk holding anything bills at least 1 GiB). Every change of the
 * billed figure closes one billing interval and opens another, and the volume
 * meter settles a bounded number of intervals per cycle for every volume of the
 * region, so the figure moves in GiB steps, and at most every
 * SCRATCH_BILL_MIN_INTERVAL_MS unless it moved by SCRATCH_BILL_JUMP or more.
 */
export function scratchBilledBytes(allocated: number): number {
  const b = Math.max(0, Math.trunc(allocated));
  return b === 0 ? 0 : Math.ceil(b / GIB) * GIB;
}
export const SCRATCH_BILL_MIN_INTERVAL_MS = 15 * 60_000;
/** A relative change at least this large is recorded at once. */
export const SCRATCH_BILL_JUMP = 0.1;

/**
 * Reconcile one host's report of the scratch files it holds (every ~30 s,
 * heartbeat `scratchDisks`; the report is the host's complete listing).
 * Returns the sandbox ids whose file this host should delete.
 *
 *  - a file the row places on this host: billed bytes recorded (scratchBilledBytes,
 *    rate-limited), state 'present'. An 'evicted' row on this host whose
 *    sandbox still lives is re-adopted: the host still holds it (it was marked
 *    evicted while the host was down, or by a lost report);
 *  - a file whose row is gone, deleted, on another host, or whose sandbox is
 *    deleted or has been stopped longer than the keep window: dropped (and
 *    the row marked 'deleted' / 'evicted' accordingly);
 *  - a row 'present' on this host that the complete listing does not contain:
 *    'evicted' (the host says the file is not there).
 *
 * `running` is the host's own list of sandboxes it runs: a file of a sandbox
 * this host runs is never dropped, whatever the row says.
 */
export async function reconcileScratchReport(
  hostId: string,
  files: ScratchFileReport[],
  running: Set<string>,
  now: Date = new Date(),
  ex: Ex = db,
): Promise<string[]> {
  const ids = files.map((f) => f.sandboxId).filter((s) => /^sbx_[A-Za-z0-9]+$/.test(s)).slice(0, 5000);
  const drop: string[] = [];
  if (ids.length) {
    const arr = `{${ids.join(',')}}`;
    const rows = await ex.execute(sql`
      SELECT i.id, d.host_id, d.state, s.state AS sbx_state, s.deleted_at, s.stopped_at, s.host_id AS sbx_host_id
        FROM unnest(${arr}::text[]) AS i(id)
        LEFT JOIN sandbox_scratch_disks d ON d.id = i.id
        LEFT JOIN sandboxes s ON s.id = i.id`) as Array<{
          id: string; host_id: string | null; state: string | null; sbx_state: string | null;
          deleted_at: Date | string | null; stopped_at: Date | string | null; sbx_host_id: string | null }>;
    const byId = new Map(rows.map((r) => [r.id, r]));
    const keepCutoff = now.getTime() - SCRATCH_KEEP_STOPPED_MS;
    for (const f of files) {
      const r = byId.get(f.sandboxId);
      if (!r) continue;
      if (running.has(f.sandboxId)) {
        if (r.state && r.state !== 'deleted' && r.host_id === hostId) await notePresent(ex, f, hostId, now);
        continue;
      }
      const sandboxGone = !r.sbx_state || r.deleted_at != null || r.sbx_state === 'deleted';
      if (!r.state || sandboxGone) {
        drop.push(f.sandboxId);
        if (r.state && r.state !== 'deleted') await markState(ex, f.sandboxId, 'deleted');
        continue;
      }
      if (r.host_id !== hostId || r.state === 'deleted') { drop.push(f.sandboxId); continue; }
      const stoppedMs = r.stopped_at ? new Date(r.stopped_at).getTime() : NaN;
      if (r.sbx_state === 'stopped' && Number.isFinite(stoppedMs) && stoppedMs < keepCutoff) {
        drop.push(f.sandboxId);
        await markState(ex, f.sandboxId, 'evicted');
        continue;
      }
      await notePresent(ex, f, hostId, now);
    }
  }
  // Present here, but the host's complete listing does not have it: the host
  // evicted or lost the file.
  await ex.execute(sql`
    UPDATE sandbox_scratch_disks SET state = 'evicted', allocated_bytes = 0, updated_at = now()
     WHERE host_id = ${hostId} AND state = 'present'
       AND NOT (id = ANY(${`{${ids.join(',')}}`}::text[]))`);
  return drop.slice(0, SCRATCH_DROP_BATCH);
}

async function notePresent(ex: Ex, f: ScratchFileReport, hostId: string, now: Date): Promise<void> {
  const billed = scratchBilledBytes(f.allocatedBytes);
  const since = new Date(now.getTime() - SCRATCH_BILL_MIN_INTERVAL_MS).toISOString();
  // A billed-figure change is a billing-interval transition (the trigger fires
  // only on state / allocated_bytes): becoming present (or re-adopted) always
  // writes, a change of the figure writes when it is big or the last one is
  // old enough. updated_at is when the figure (or state) last changed.
  await ex.execute(sql`
    UPDATE sandbox_scratch_disks
       SET state = 'present', allocated_bytes = ${billed}, reported_at = now(), updated_at = now()
     WHERE id = ${f.sandboxId} AND host_id = ${hostId} AND state IN ('pending','present','evicted')
       AND (state <> 'present'
            OR (allocated_bytes <> ${billed}
                AND (updated_at < ${since}::timestamptz
                     OR abs(${billed}::bigint - allocated_bytes) >= greatest(allocated_bytes, ${GIB}::bigint) * ${SCRATCH_BILL_JUMP}::float8)))`);
  await ex.execute(sql`
    UPDATE sandbox_scratch_disks SET reported_at = now()
     WHERE id = ${f.sandboxId} AND host_id = ${hostId} AND state = 'present'`);
}

async function markState(ex: Ex, id: string, state: 'evicted' | 'deleted'): Promise<void> {
  await ex.execute(sql`
    UPDATE sandbox_scratch_disks SET state = ${state}, allocated_bytes = 0, updated_at = now()
     WHERE id = ${id} AND state <> 'deleted'`);
}

/**
 * Stopped sandboxes' scratch files on `hostId`, oldest stop first: what a host
 * under disk pressure may delete. Never a sandbox that is not stopped.
 */
export async function evictableScratch(hostId: string, limit = 50, ex: Ex = db): Promise<Array<{ sandboxId: string; allocatedBytes: number; stoppedAt: string | null }>> {
  const rows = await ex.execute(sql`
    SELECT d.id, d.allocated_bytes, s.stopped_at
      FROM sandbox_scratch_disks d JOIN sandboxes s ON s.id = d.id
     WHERE d.host_id = ${hostId} AND d.state IN ('pending','present')
       AND s.state = 'stopped' AND s.deleted_at IS NULL
     ORDER BY s.stopped_at ASC NULLS FIRST, d.id
     LIMIT ${Math.max(1, Math.min(500, limit))}`) as Array<{ id: string; allocated_bytes: number | string; stopped_at: Date | string | null }>;
  return rows.map((r) => ({
    sandboxId: r.id,
    allocatedBytes: Number(r.allocated_bytes ?? 0),
    stoppedAt: r.stopped_at ? new Date(r.stopped_at).toISOString() : null,
  }));
}

/** A host evicted these files under disk pressure: stop billing them now. */
export async function markScratchEvicted(hostId: string, sandboxIds: string[], ex: Ex = db): Promise<number> {
  const ids = sandboxIds.filter((s) => /^sbx_[A-Za-z0-9]+$/.test(s)).slice(0, 500);
  if (!ids.length) return 0;
  const rows = await ex.execute(sql`
    UPDATE sandbox_scratch_disks SET state = 'evicted', allocated_bytes = 0, updated_at = now()
     WHERE host_id = ${hostId} AND state IN ('pending','present') AND id = ANY(${`{${ids.join(',')}}`}::text[])
     RETURNING id`) as unknown[];
  return rows.length;
}

/**
 * The region sweep (vol/gc.ts startVolumeLoops, every minute):
 *  - rows of deleted sandboxes become 'deleted';
 *  - a 'present' row whose host is down or retired per its hosts row ('lost',
 *    'gone', or no row at all) becomes 'evicted', so nothing is billed for a
 *    file nobody can reach. A missing report alone never evicts: a host that
 *    comes back and still holds the file re-adopts the row on its next
 *    report (reconcileScratchReport).
 */
export async function sweepScratchDisks(ex: Ex = db): Promise<{ deleted: number; hostDown: number }> {
  // DESTROY(scratch-disk-row-deleted)
  const deleted = await ex.execute(sql`
    UPDATE sandbox_scratch_disks d SET state = 'deleted', allocated_bytes = 0, updated_at = now()
      FROM (SELECT d2.id FROM sandbox_scratch_disks d2 LEFT JOIN sandboxes s ON s.id = d2.id
             WHERE d2.state <> 'deleted' AND (s.id IS NULL OR s.deleted_at IS NOT NULL OR s.state = 'deleted')
             LIMIT 500) g
     WHERE d.id = g.id RETURNING d.id`) as unknown[];
  const hostDown = await ex.execute(sql`
    UPDATE sandbox_scratch_disks d SET state = 'evicted', allocated_bytes = 0, updated_at = now()
     WHERE d.state = 'present'
       AND NOT EXISTS (SELECT 1 FROM hosts h WHERE h.id = d.host_id AND h.state NOT IN ('lost', 'gone'))
     RETURNING d.id`) as unknown[];
  return { deleted: deleted.length, hostDown: hostDown.length };
}

/** The sandbox response's `scratch_disk` (null when it has none). Stable contract (PTXP reads it). */
export type ScratchDiskView = {
  size_gb: number;
  allocated_bytes: number;
  host_id: string | null;
  state: string;
  /** When a stopped sandbox's disk is evicted (7 days after its stop); null while it runs. */
  expires_at: string | null;
};

export async function scratchDisksFor(
  sbxs: Array<{ id: string; state?: string | null; stoppedAt?: Date | string | null }>,
  ex: Ex = db,
): Promise<Map<string, ScratchDiskView>> {
  const out = new Map<string, ScratchDiskView>();
  const ids = sbxs.map((s) => s.id).filter((s) => /^sbx_[A-Za-z0-9]+$/.test(s));
  if (!ids.length) return out;
  const rows = await ex.execute(sql`
    SELECT id, size_gb, allocated_bytes, host_id, state FROM sandbox_scratch_disks
     WHERE id = ANY(${`{${ids.join(',')}}`}::text[]) AND state <> 'deleted'`) as Array<{
       id: string; size_gb: number; allocated_bytes: number | string; host_id: string | null; state: string }>;
  return scratchDisksFromRows(sbxs, rows);
}

export type ScratchPageRow = { id: string; size_gb: number; allocated_bytes: number | string; host_id: string | null; state: string };
export function scratchDisksFromRows(
  sbxs: Array<{ id: string; state?: string | null; stoppedAt?: Date | string | null }>, rows: ScratchPageRow[],
): Map<string, ScratchDiskView> {
  const out = new Map<string, ScratchDiskView>();
  const byId = new Map(sbxs.map((s) => [s.id, s]));
  for (const r of rows) {
    const s = byId.get(r.id);
    const stopped = s?.state === 'stopped' && s.stoppedAt ? new Date(s.stoppedAt).getTime() : NaN;
    out.set(r.id, {
      size_gb: Number(r.size_gb),
      allocated_bytes: Number(r.allocated_bytes ?? 0),
      host_id: r.host_id,
      state: r.state,
      expires_at: Number.isFinite(stopped) && r.state !== 'evicted' ? new Date(stopped + SCRATCH_KEEP_STOPPED_MS).toISOString() : null,
    });
  }
  return out;
}

/** `scratch_disk` on every sandbox of a page: one batched lookup, null when none. Never throws. */
export async function withScratchDisks<T extends { id: string; state?: string | null; stoppedAt?: Date | string | null }>(rows: T[]): Promise<Array<T & { scratch_disk: ScratchDiskView | null }>> {
  let disks = new Map<string, ScratchDiskView>();
  try { disks = await scratchDisksFor(rows); } catch (e) {
    console.warn('[scratch_disk] lookup failed', (e as Error)?.message);
  }
  return rows.map((r) => ({ ...r, scratch_disk: disks.get(r.id) ?? null }));
}

/** One sandbox's `scratch_disk`. Never throws: a failed lookup reads null. */
export async function scratchDiskFor(sbx: { id: string; state?: string | null; stoppedAt?: Date | string | null }): Promise<ScratchDiskView | null> {
  try { return (await scratchDisksFor([sbx])).get(sbx.id) ?? null; } catch (e) {
    console.warn('[scratch_disk] lookup failed', (e as Error)?.message);
    return null;
  }
}
