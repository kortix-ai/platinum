// Ghost host_commands: commands whose sandbox row was hard-deleted (the 30-day
// tombstone purge, the failed-start reapers). The reconciler deletes them.
//
// It used to find them by scanning every command of the last 7 days against
// sandboxes, every ~5 minutes. Prod 2026-11-05 (read-only EXPLAIN ANALYZE):
// a parallel seq scan of host_commands (585 MB, 858k rows), 77,126 blocks
// read, 4.2 s, 0 rows found; in a 5-minute pg_statio sample that was half of
// all host_commands reads and ~8% of the database's.
//
// Every hard delete is a sandbox_deletions row (the ledger trigger, migration
// 0046: hard_deleted = true) with a monotonic id. So a pass reads only the
// ledger rows after the last one it saw, and looks up their commands through
// host_commands_sbx_idx. The full scan still runs on the first pass of a
// process and once a day: a ledger row committed out of id order (a long
// transaction) can fall behind the cursor, and that sweep is what catches it.
import { sql } from 'drizzle-orm';
// The control pool, as when this pass lived inline in the reconciler (whose
// `db` is dbControl). Moved here by #2768 it imported the REQUEST pool: the
// full sweep a new process runs on its first pass (prod 2026-11-05 02:27,
// right after a deploy) sat 6.4 s in IO on a request connection, and user
// reads queued behind it hedged at 5 s.
import { dbControl as db } from './db/client';

/** The full 7-day scan runs at most this often (and on a process's first pass). */
export const GHOST_FULL_SWEEP_MS = 24 * 3600_000;
/** Ledger rows one incremental pass reads; the rest wait for the next pass. */
export const GHOST_LEDGER_BATCH = 5_000;
/**
 * Ledger rows younger than this are left for the next pass: a sequence id is
 * taken at insert and committed later, so a younger row with a lower id may
 * still be in flight when a newer one is read.
 */
const LEDGER_SETTLE_S = 60;

type State = { cursor: number | null; fullAt: number; settleS: number };
const state: State = { cursor: null, fullAt: 0, settleS: LEDGER_SETTLE_S };

/** Tests only: forget the cursor, and wait `settleS` for a ledger row instead of a minute. */
export function resetGhostCommandsForTests(settleS = LEDGER_SETTLE_S): void { state.cursor = null; state.fullAt = 0; state.settleS = settleS; }

/** The incremental pass: commands of sandboxes hard-deleted since `after`. Exported for its plan test. */
export function ghostIncrementalQuery(after: number, batch = GHOST_LEDGER_BATCH, settleS = LEDGER_SETTLE_S) {
  // Every settled ledger row moves the cursor, tombstones too: advanced only
  // past hard deletes, a quiet day would re-read every tombstone since.
  return sql`
    WITH seen AS MATERIALIZED (
      SELECT id, sandbox_id, hard_deleted FROM sandbox_deletions
       WHERE id > ${after} AND deleted_at < now() - make_interval(secs => ${settleS})
       ORDER BY id
       LIMIT ${batch}),
    del AS (
      DELETE FROM host_commands c
       WHERE c.sandbox_id IN (SELECT sandbox_id FROM seen WHERE hard_deleted)
         AND NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = c.sandbox_id)
       RETURNING c.id)
    SELECT (SELECT max(id) FROM seen)::bigint AS upto, (SELECT count(*) FROM del)::int AS deleted`;
}

/** The full scan, unchanged: every command of the last 7 days whose sandbox row is gone. */
const fullSweepQuery = () => sql`
  DELETE FROM host_commands c
   WHERE c.sandbox_id IS NOT NULL
     AND c.created_at > NOW() - INTERVAL '7 days'
     AND NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = c.sandbox_id)
   RETURNING c.id`;

/** One reaper pass. Returns how many ghost commands it deleted and which form ran. */
export async function reapGhostCommands(now = Date.now()): Promise<{ deleted: number; full: boolean }> {
  if (state.cursor === null || now - state.fullAt >= GHOST_FULL_SWEEP_MS) {
    // The cursor is read BEFORE the scan: a row that lands during it is read
    // again by the next incremental pass, which finds nothing left to delete.
    const [m] = await db.execute(sql`SELECT COALESCE(max(id), 0)::bigint AS id FROM sandbox_deletions`) as any[];
    const rows = await db.execute(fullSweepQuery()) as any[];
    state.cursor = Number(m?.id ?? 0);
    state.fullAt = now;
    return { deleted: rows.length, full: true };
  }
  const [r] = await db.execute(ghostIncrementalQuery(state.cursor, GHOST_LEDGER_BATCH, state.settleS)) as any[];
  if (r?.upto != null) state.cursor = Number(r.upto);
  return { deleted: Number(r?.deleted ?? 0), full: false };
}
