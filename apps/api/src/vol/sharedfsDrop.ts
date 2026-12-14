// Deleting a shared volume (volumes.fs_type 'sharedfs') frees its storage.
//
// The API's delete only marks the row (deleted_at, deletion_started_at) and
// returns. The metadata service then drops the volume
// (hosts/sharedfs/internal/metad/drop.go, through the file API's
// POST /v1/volumes/{vol}/drop): it ends every session of the volume, deletes
// its rows in bounded batches and takes it out of its registry. Its chunks
// are then named by no volume and the chunk collector frees them; a chunk
// another volume also names stays.
//
// A volume a fork still reads is retired instead: the service keeps only
// what the forks read and finishes the drop itself when the last fork is
// dropped. Here that is deletion_error 'retired: …', retried every 10
// minutes until the service answers dropped.
//
// Done in the background: once right after the delete (kickSharedfsDrop)
// and by the reapers' pass (runSharedfsDrops, every minute) until
// deletion_completed_at is set. Every call is idempotent.

import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumes } from '../db/schema';
import { call, sharedfsFilesConfigured } from './sharedfsFiles';
import { FORK_CREATING } from './service';

export type SfsDropResult = {
  state: 'dropped' | 'retired' | 'dropping';
  children?: string[]; rows_deleted?: number; batches?: number; pruned?: number; cascaded?: string[];
};

/** The file API's drop call; a test swaps in its own. */
export interface SfsDropper { drop(vol: string): Promise<SfsDropResult> }

export const sfsDropper: SfsDropper = {
  async drop(vol) {
    // waits up to 25 s; a longer drop answers 'dropping' and goes on
    return (await call('POST', vol, 'drop', { wait: 25 }, { timeoutMs: 60_000 })).json() as Promise<SfsDropResult>;
  },
};

let impl: SfsDropper = sfsDropper;
/** Test seam (null = the file API). */
export function __setSfsDropperForTests(d: SfsDropper | null): void { impl = d ?? sfsDropper; }

const RETIRED = 'retired: ';

/** Drop one deleted shared volume and record the outcome on its row. */
export async function dropSharedfsVolume(id: string, d: SfsDropper = impl): Promise<SfsDropResult | null> {
  const now = new Date();
  const ofRow = (ids: string[]) => and(inArray(volumes.id, ids), eq(volumes.fsType, 'sharedfs'), isNotNull(volumes.deletedAt), isNull(volumes.deletionCompletedAt));
  let r: SfsDropResult;
  try {
    r = await d.drop(id);
  } catch (e: any) {
    await db.update(volumes).set({ deletionError: String(e?.message ?? e).slice(0, 500), updatedAt: now }).where(ofRow([id]));
    throw e;
  }
  if (r.state === 'dropped') {
    // a retired source this drop finished (its last fork) is done too
    await db.update(volumes).set({ deletionCompletedAt: now, deletionError: null, updatedAt: now }).where(ofRow([id, ...(r.cascaded ?? [])]));
  } else if (r.state === 'retired') {
    const kids = (r.children ?? []).slice(0, 20).join(', ');
    await db.update(volumes).set({ deletionError: `${RETIRED}kept while its forks read it (${kids})`.slice(0, 500), updatedAt: now }).where(ofRow([id]));
  } else {
    await db.update(volumes).set({ deletionError: null, updatedAt: now }).where(ofRow([id]));
  }
  return r;
}

/** Right after a delete: start the drop now, not at the next pass. */
export function kickSharedfsDrop(id: string): void {
  if (!sharedfsFilesConfigured()) return;
  void dropSharedfsVolume(id).catch((e) => console.warn(`[sharedfs] drop ${id}: ${e?.message ?? e} (the reapers retry)`));
}

/** A fork that was not finished is a deleted volume from here on: it can no longer go live. */
const abandonFork = (id: string) => db.update(volumes).set({ deletionError: null })
  .where(and(eq(volumes.id, id), eq(volumes.deletionError, FORK_CREATING), isNotNull(volumes.deletedAt)));

/** Drop a fork whose creation failed (sharedfsHistory.ts sfsFork): now, or with the reapers' next pass. */
export async function dropAbandonedFork(id: string): Promise<void> {
  await abandonFork(id);
  kickSharedfsDrop(id);
}

/**
 * Every deleted shared volume not yet dropped, oldest first: due at once
 * while dropping, a minute after a failure, ten minutes after 'retired'. A
 * fork still being created after ten minutes was abandoned (its control
 * plane stopped).
 */
export async function runSharedfsDrops(limit = 50, d: SfsDropper = impl): Promise<{ due: number; dropped: number; retired: number; dropping: number; failed: string[] }> {
  const out = { due: 0, dropped: 0, retired: 0, dropping: 0, failed: [] as string[] };
  if (d === sfsDropper && !sharedfsFilesConfigured()) return out;
  const rows = await db.select({ id: volumes.id }).from(volumes).where(and(
    eq(volumes.fsType, 'sharedfs'), isNotNull(volumes.deletedAt), isNull(volumes.deletionCompletedAt),
    sql`(${volumes.updatedAt} IS NULL OR ${volumes.updatedAt} < now() - CASE
           WHEN ${volumes.deletionError} LIKE ${RETIRED + '%'} OR ${volumes.deletionError} = ${FORK_CREATING} THEN interval '10 minutes'
           WHEN ${volumes.deletionError} IS NOT NULL THEN interval '1 minute'
           ELSE interval '0 seconds' END)`,
  )).orderBy(volumes.deletedAt).limit(limit);
  out.due = rows.length;
  for (const r of rows) {
    try {
      await abandonFork(r.id);
      const x = await dropSharedfsVolume(r.id, d);
      if (x?.state === 'dropped') out.dropped++;
      else if (x?.state === 'retired') out.retired++;
      else out.dropping++;
    } catch (e: any) {
      out.failed.push(r.id);
      if (out.failed.length <= 3) console.warn(`[sharedfs] drop ${r.id}: ${e?.message ?? e}`);
    }
  }
  return out;
}
