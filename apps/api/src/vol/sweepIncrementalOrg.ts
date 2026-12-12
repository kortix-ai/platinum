// The incremental sweep (vol/sweepIncremental.ts) over one org's bucket and
// rows: the full sweep's own reads (orgSweepIO) plus the records of recipe
// writes (vol/recipeWrites.ts). Not scheduled: the block sweep loop still
// runs the full sweep only. Where the ledger lives between runs is held in
// this process here (the last completed run's state, per org); a home that
// survives a restart and is shared by the control planes (beside the reach
// records in the bucket, or in Postgres) is for the owner to choose. Without
// one, the first run after a restart counts every root again: a full walk.

import { db } from '../db/client';
import { orgSweepIO } from './gc';
import { readRecipeWrites } from './recipeWrites';
import { volS3 } from './s3';
import { cloneIncState, newIncState, sweepIncremental, type IncState, type IncWork, type IncrementalIO } from './sweepIncremental';

const states = new Map<string, IncState>();

export function orgIncrementalIO(org: string, trashMs: number, now: number): IncrementalIO {
  const s3 = volS3();
  if (!s3) throw new Error('incremental sweep: no volume store configured');
  const io = orgSweepIO(s3, org, trashMs, now);
  return {
    volumes: io.volumes.bind(io),
    roots: io.roots.bind(io),
    readRoot: io.readRoot.bind(io),
    readMap: io.readMap.bind(io),
    held: io.held.bind(io),
    oldestIntentMs: io.oldestIntentMs.bind(io),
    objKey: io.objKey.bind(io),
    trashKey: io.trashKey.bind(io),
    stat: io.stat.bind(io),
    copy: io.copy.bind(io),
    del: io.del.bind(io),
    async readRecipe(sha) {
      const r = await io.readRecipe?.(sha);
      if (!r) return null;
      return r instanceof Uint8Array ? r : r.packs;
    },
    recipeWrites: (ids) => readRecipeWrites(db, ids),
  };
}

/** One incremental run of org; its state is kept only when the run completes. */
export async function sweepOrgIncremental(org: string, opts: { now?: number; trashMs: number; dryRun?: boolean }): Promise<IncWork> {
  const now = opts.now ?? Date.now();
  const io = orgIncrementalIO(org, opts.trashMs, now);
  const prev = states.get(org);
  const next = prev ? cloneIncState(prev, io) : newIncState(io);
  const work = await sweepIncremental(io, next, { now, trashMs: opts.trashMs, dryRun: opts.dryRun });
  if (!opts.dryRun) states.set(org, next);
  return work;
}
