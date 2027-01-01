// Fast-acked commits (flags.vol_fast_commit_ack): the commit is acked once its
// blocks sit on the writer's NVMe and the L2 node, and the S3 PUTs follow.
// The CP keeps the books so an ack is never silently lost:
//
//   volume_pending_commits one row per (commit, writer) naming the blocks
//                          not yet in S3; a flush report takes its blocks out
//                          (the writer's, or a volume.flush_l2 elsewhere), and
//                          the row goes with the last one. Read, with the
//                          legacy per-block volume_pending_blocks, through the
//                          volume_pending_rows view (one row per block);
//   volumes.durable_seq    the highest head seq whose blocks are all in S3;
//   volume.flush_l2        when the writer goes silent for 30 s, another host
//                          copies its pending blocks from the L2 node to S3
//                          (rehashing each);
//   rewind                 when neither copy survived, the head goes back to
//                          the last durable commit with a restore-style
//                          commit, the writer's mounts are marked lost, and
//                          vol_fast_ack_lost pages.
//
// Merges wait for a side commit's pending blocks (at most MERGE_PENDING_WAIT_MS,
// then the gateway reads through L2; a gateway without the L2 waits until they
// are in S3). Only that job waits: the batch goes up to it (pendingBlockWaits).

import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { retentionDb } from '../retentionDb';
import { volSettleUploadsEnabled } from '../config';
import { hosts, volumes, volumeCommits, volumeMergeJobs, volumeMounts, volumePendingCommits } from '../db/schema';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { captureMessage } from '../observability';
import { notifyVol, headKey, mountKey } from './events';
import { VOL_V_INLINE_META } from './meta';
import { BLOCK_SIZE } from './format';

/** A writer silent this long has its pending blocks copied from L2 by another host. */
const FAST_ACK_SILENT_MS = 30_000;
/**
 * A merge waits at most this long for a side commit's blocks to reach S3,
 * when its gateway can read them through the L2. A gateway without one waits
 * for them, looking again this often (blocksFlushed redispatches sooner).
 */
const MERGE_PENDING_WAIT_MS = 5_000;

/**
 * Whether host hostId reads the L2: the control plane hands it the regional
 * cache only when hosts.regional_cache_enabled is on (hosts.ts heartbeat).
 * A gateway without it reads a block not yet in S3 only from its own L1,
 * which never holds another host's fast-acked blocks.
 */
export async function hostReadsL2(hostId: string, ex: Tx = db): Promise<boolean> {
  const [h] = await ex.select({ on: hosts.regionalCacheEnabled }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
  return h?.on === true;
}

/** When a job whose side commit (created at createdAt) has blocks in flight may merge. */
function pendingUntil(createdAt: string | Date, throughL2: boolean, now: number): number {
  const capped = new Date(createdAt).getTime() + MERGE_PENDING_WAIT_MS;
  return throughL2 ? capped : Math.max(capped, now + MERGE_PENDING_WAIT_MS);
}
/** A text[] literal, sent as one parameter (each element quoted). */
export const pgTextArray = (xs: string[]) => `{${xs.map((x) => `"${x.replace(/[\\"]/g, '\\$&')}"`).join(',')}}`;

/** Most pending blocks one commit may name. */
export const PENDING_BLOCKS_MAX = 65_536;
/** Most blocks one volume.flush_l2 command carries. */
const FLUSH_L2_BATCH = 4096;

type Tx = any;


/**
 * The statement that records a fast-acked commit's pending blocks, unsent, for
 * a batch: one row for the commit, its blocks in an array (each block once, at
 * the node it was first named with). The node array is kept only when some
 * block went elsewhere than c.l2Node. c.settles: the writer may report what
 * the blocks really stored (settledSql; the commit's stats.settles_behind), if
 * the org has that on.
 */
export function pendingBlockQueries(tx: Tx, c: { commitId: string; volumeId: string; orgId: string; hostId: string; l2Node: string | null; settles?: boolean }, shas: string[], nodes?: string[]) {
  const node = new Map<string, string | null>();
  shas.forEach((sha, i) => { if (!node.has(sha)) node.set(sha, nodes?.[i] || c.l2Node); });
  const uniq = [...node.keys()];
  const perBlock = uniq.map((sha) => node.get(sha) ?? null);
  const spread = perBlock.some((n) => n !== c.l2Node);
  return [tx.insert(volumePendingCommits).values({
    commitId: c.commitId, hostId: c.hostId, orgId: c.orgId, volumeId: c.volumeId, l2Node: c.l2Node,
    shas: uniq, nodes: spread ? perBlock : null,
    provisionalBytes: c.settles && volSettleUploadsEnabled(c.orgId) ? uniq.length * BLOCK_SIZE : null,
  }).onConflictDoNothing()];
}

/**
 * Every pending block, one row each (commit_id, sha, org_id, volume_id,
 * host_id, l2_node, created_at, lost_at): the per-commit rows unnested, and
 * the legacy per-block rows written before them (migration 0210).
 */
export const PENDING_ROWS = sql.raw('volume_pending_rows');

/** Most side commits a fork point's chain is walked through (as commits.ts GIVEN_CHAIN_MAX). */
let FORK_CHAIN_MAX = 64;
/** Tests: a shorter cap on the fork point's chain walk (null: the default). */
export function __setForkChainMax(n: number | null): void { FORK_CHAIN_MAX = n ?? 64; }

/**
 * A fork of a commit whose blocks are not all in S3 yet shares them: its own
 * head names the same blocks. The source's pending rows that the fork point
 * reaches (an on-head commit at or below it, a side commit merged at or below
 * it, the side commits it is built on) are copied to the fork's head commit, keeping
 * their writer, L2 node and age. So the fork's durable_seq waits for them,
 * the reconciler copies them from L2 for the fork too when the writer goes
 * silent, and a loss pages and marks the fork's mounts lost (fastAckLost per
 * volume), instead of the fork reading durable over blocks in no store. No
 * wait is added to the fork. In the fork's transaction; nothing to copy is
 * one index probe.
 */
export async function copyPendingToFork(tx: Tx, srcVolumeId: string, at: { id: string }, fork: { volumeId: string; commitId: string }): Promise<number> {
  // The fork point's chain: itself, and while it is off the head (a side
  // commit, no seq) its base, and so on: a mount's next side commit is based
  // on its own earlier one until that merges (commits.ts newestGiven). It
  // holds the blocks of every side commit in the chain and of the head up to
  // the furthest of: the first on-head base's seq, and the seq of any merge
  // that folded a chain member in. For an on-head fork point the chain is
  // itself and the reach its own seq.
  const copied = await tx.execute(sql`
    WITH RECURSIVE chain(id, seq, base_id, depth) AS (
      SELECT id, seq, base_id, 0 FROM volume_commits WHERE id = ${at.id} AND volume_id = ${srcVolumeId}
      UNION ALL
      SELECT p.id, p.seq, p.base_id, chain.depth + 1 FROM volume_commits p JOIN chain ON p.id = chain.base_id
       WHERE chain.seq IS NULL AND chain.depth < ${FORK_CHAIN_MAX} AND p.volume_id = ${srcVolumeId}
    ), reach AS (
      SELECT GREATEST(
        (SELECT max(seq) FROM chain),
        (SELECT max(mc.seq) FROM chain JOIN volume_merge_jobs j ON j.side_commit_id = chain.id AND j.state = 'done'
           JOIN volume_commits mc ON mc.id = j.result_commit_id)) AS seq,
        -- The walk did not reach the head (past the cap, or a base that is
        -- gone): what the fork point holds is not known, so every pending
        -- row of the source is copied.
        NOT EXISTS (SELECT 1 FROM chain WHERE seq IS NOT NULL) AS unknown
    )
    , picked AS (
      SELECT DISTINCT ON (b.sha) b.sha, b.org_id, b.host_id, b.l2_node, b.created_at
        FROM ${PENDING_ROWS} b
        JOIN volume_commits c ON c.id = b.commit_id
        LEFT JOIN volume_merge_jobs j ON j.side_commit_id = c.id AND j.state = 'done'
        LEFT JOIN volume_commits mc ON mc.id = j.result_commit_id
       WHERE b.volume_id = ${srcVolumeId} AND b.lost_at IS NULL
         AND ((SELECT unknown FROM reach) OR b.commit_id IN (SELECT id FROM chain) OR COALESCE(c.seq, mc.seq) <= (SELECT seq FROM reach))
       ORDER BY b.sha, b.created_at
    )
    -- One row per writer of the copied blocks, aged as its oldest block: the
    -- reconciler and the S3 check take a fork's row no later than the
    -- source's.
    INSERT INTO volume_pending_commits (commit_id, host_id, org_id, volume_id, l2_node, shas, nodes, created_at)
    SELECT ${fork.commitId}, host_id, min(org_id), ${fork.volumeId}, NULL, array_agg(sha ORDER BY sha), array_agg(l2_node ORDER BY sha), min(created_at)
      FROM picked GROUP BY host_id
    ON CONFLICT DO NOTHING
    RETURNING cardinality(shas) AS n
  `) as Array<{ n: number }>;
  const n = copied.reduce((a, r) => a + Number(r.n), 0);
  if (n) await recomputeDurableSeq(fork.volumeId, tx);
  return n;
}

/**
 * The rows a writer's report for one commit also clears: the same bytes from
 * the same writer pending on a fork (at any depth) of that commit's volume,
 * copied there by copyPendingToFork. The block is in S3 under the org's
 * prefix in the source's format, which is all such a row waits for: a fork
 * of the same format reads it as stored, and a format 2 fork of a format 1
 * source (every fork is made format 2) reads a whole block as well.
 */
const forkCopyOf = (commitId: string, t: 'volume_pending_blocks' | 'volume_pending_commits') => {
  const r = sql.raw(t);
  return sql`EXISTS (
  SELECT 1 FROM volume_commits fc
    JOIN volumes cv ON cv.id = fc.volume_id
    JOIN volumes bv ON bv.id = ${r}.volume_id
   WHERE fc.id = ${commitId} AND bv.forked_from_volume_id IS NOT NULL
     AND ${r}.volume_id <> fc.volume_id AND ${r}.org_id = fc.org_id
     AND (COALESCE(bv.vol_format, 1) = COALESCE(cv.vol_format, 1) OR (COALESCE(bv.vol_format, 1) = 2 AND COALESCE(cv.vol_format, 1) = 1))
     AND fc.volume_id IN (WITH RECURSIVE up(id, d) AS (
           SELECT bv.forked_from_volume_id, 1
           UNION ALL SELECT v.forked_from_volume_id, up.d + 1 FROM volumes v JOIN up ON v.id = up.id
            WHERE up.d < 32 AND v.forked_from_volume_id IS NOT NULL)
         SELECT id FROM up))`;
};

/** The commits of a volume with a block still pending (not lost), from both tables, each once. */
const pendingCommitsOf = (volumeId: string) => sql`(
  SELECT commit_id FROM volume_pending_blocks WHERE volume_id = ${volumeId} AND lost_at IS NULL
  UNION SELECT commit_id FROM volume_pending_commits WHERE volume_id = ${volumeId} AND lost_at IS NULL AND cardinality(shas) > 0)`;

/** Whether a commit has a block still pending (not lost): two primary-key range probes. */
export const commitHasPending = (commitId: SQL) => sql`(EXISTS (SELECT 1 FROM volume_pending_blocks WHERE commit_id = ${commitId} AND lost_at IS NULL)
  OR EXISTS (SELECT 1 FROM volume_pending_commits WHERE commit_id = ${commitId} AND lost_at IS NULL AND cardinality(shas) > 0))`;

/**
 * The lowest head seq a pending block of the volume holds back, or NULL.
 *
 * The pending rows collapse to their distinct commits first, and each commit's
 * seq (or its merge's) is one index probe: every lookup is a scalar subquery,
 * so there is no join for the planner to turn into a hash over a whole table.
 * The join this replaces did exactly that on prod 2026-11-10: a Kortix volume
 * with 75k pending blocks (1,899 commits) made the plan seq-scan all 383k
 * volume_merge_jobs and probe volume_commits for each, twice per UPDATE; every
 * flush report then held a request-pool connection ~14 s, they queued on the
 * volume's row lock (54-74 s transactions, flush reports 503 at 60 s), and
 * GET /v1/sandboxes/:id went to a p90 of 1.8 s.
 * volume_merge_jobs.side_commit_id is unique, so the merge lookup is one row.
 */
const PENDING_MIN_SEQ_SQL = (volumeId: string) => sql`(SELECT min(p.seq) FROM (
    SELECT (SELECT COALESCE(c.seq, (SELECT (SELECT mc.seq FROM volume_commits mc WHERE mc.id = j.result_commit_id)
                                      FROM volume_merge_jobs j WHERE j.side_commit_id = c.id AND j.state = 'done'))
              FROM volume_commits c WHERE c.id = b.commit_id) AS seq
      FROM ${pendingCommitsOf(volumeId)} b) p)`;

/**
 * Sets the durable_seq a volume should have now: one below the lowest head seq
 * still waiting on a block (an on-head commit's own seq, or the seq of the
 * merge that folded a side commit in), else the head seq. A side commit not
 * merged yet is not on the head and holds nothing back. The pending minimum is
 * read once: a CTE named twice is materialized.
 */
const durableSeqUpdateSql = (volumeId: string) => sql`WITH p AS (SELECT ${PENDING_MIN_SEQ_SQL(volumeId)} AS seq)
  UPDATE volumes SET durable_seq = LEAST(commit_seq, COALESCE((SELECT seq FROM p) - 1, commit_seq))
   WHERE id = ${volumeId} AND durable_seq IS DISTINCT FROM LEAST(commit_seq, COALESCE((SELECT seq FROM p) - 1, commit_seq))`;

export async function recomputeDurableSeq(volumeId: string, ex: Tx = db): Promise<void> {
  // The row lock first: a commit that is inserting its own pending rows holds
  // it, so the pending-rows read below sees them once that commit is done
  // (otherwise the recompute could count its seq as durable). NO KEY UPDATE,
  // as every head mover takes it (commits.ts submitCommit): child-row inserts
  // of the volume do not wait on it.
  const run = async (tx: Tx) => {
    await tx.execute(sql`SELECT 1 FROM volumes WHERE id = ${volumeId} FOR NO KEY UPDATE`);
    await tx.execute(durableSeqUpdateSql(volumeId));
  };
  if (ex === db) await db.transaction(run);
  else await run(ex);
}

/**
 * Per key, at most one run in progress and one waiting. A call while a run is
 * in progress joins the waiting run, which starts after the current one ends,
 * so it still starts after the caller's own writes; a call while one is
 * waiting shares it. N reports for one volume cost at most 2 recomputes in a
 * row, not N queued on its row lock, each holding a pool connection.
 */
export function rerunPerKey() {
  const state = new Map<string, { tail: Promise<void>; next: Promise<void> | null }>();
  return (key: string, fn: () => Promise<void>): Promise<void> => {
    let s = state.get(key);
    if (!s) state.set(key, s = { tail: Promise.resolve(), next: null });
    if (s.next) return s.next;
    const st = s;
    const run: Promise<void> = st.tail.catch(() => {}).then(() => { st.next = null; return fn(); });
    st.next = run;
    st.tail = run;
    run.catch(() => {}).finally(() => { if (st.tail === run && state.get(key) === st) state.delete(key); });
    return run;
  };
}

const durableRecompute = rerunPerKey();
/** recomputeDurableSeq in its own transaction, coalesced per volume (rerunPerKey). */
const recomputeDurableSeqSoon = (volumeId: string) => durableRecompute(volumeId, () => recomputeDurableSeq(volumeId));

/**
 * The durable_seq to store with a head that just moved to `seq`, in the same
 * UPDATE: `seq` itself when nothing of the volume is pending, else unchanged.
 * Costs an index probe on each table, both empty unless fast ack is on.
 */
export const durableSeqOnAdvance = (volumeId: string, seq: number | SQL, ownPending: boolean) => ownPending
  ? sql`durable_seq`
  : sql`CASE WHEN EXISTS (SELECT 1 FROM volume_pending_blocks WHERE volume_id = ${volumeId} AND lost_at IS NULL)
      OR EXISTS (SELECT 1 FROM volume_pending_commits WHERE volume_id = ${volumeId} AND lost_at IS NULL AND cardinality(shas) > 0)
      THEN durable_seq ELSE ${seq}::bigint END`;

/**
 * A host reports blocks in S3. Only its own rows go (the writer's, or the
 * rows a volume.flush_l2 on it was asked to copy); durable_seq advances and a
 * merge that was waiting on them is dispatched. With `settle`, the volumes
 * are added to it instead, for the caller to settle once after several
 * reports (settleFlushed). `storedBytes`: what the writer's whole write of
 * commitId uploaded (settledSql).
 */
export async function blocksFlushed(hostId: string, shas: string[], commitId?: string | null, fromHostId?: string | null,
  scope?: { volumeId: string; orgId: string }, settle?: Set<string>, storedBytes?: number): Promise<number> {
  if (!shas.length) return 0;
  const owner = fromHostId ?? hostId;
  const vols = new Set<string>();
  let n = 0;
  for (let i = 0; i < shas.length; i += 5000) {
    const part = [...new Set(shas.slice(i, i + 5000))];
    const emptied: Array<{ commit_id: string; host_id: string }> = [];
    for (const r of await db.execute(flushedSql(owner, part, commitId ?? null, scope ?? null, storedBytes ?? null)) as Array<{ volume_id: string; n: number; commit_id: string | null; host_id: string | null; remaining: number | null } & Ended>) {
      vols.add(r.volume_id);
      n += Number(r.n);
      countSettled(r);
      if (r.remaining === 0 && r.commit_id && r.host_id) emptied.push({ commit_id: r.commit_id, host_id: r.host_id });
    }
    // A row a concurrent report had already shrunk when this one took the
    // rest is left empty (readers skip it, see volume_pending_rows): it goes
    // now, and as the commit's last row it settles the commit as `done` does.
    for (const e of emptied) {
      const settles = e.commit_id === commitId && storedBytes !== undefined;
      const [r] = await db.execute(sql`WITH done AS (
          DELETE FROM volume_pending_commits WHERE commit_id = ${e.commit_id} AND host_id = ${e.host_id} AND cardinality(shas) = 0
          RETURNING commit_id, provisional_bytes
        )${settles ? settledSql(e.commit_id, storedBytes) : sql``}
        SELECT ${endedSql(settles)} FROM done`) as Ended[];
      if (r) countSettled(r);
    }
  }
  if (settle) for (const v of vols) settle.add(v);
  else await settleFlushed(vols);
  return n;
}

/** After blocks of these volumes were cleared: durable_seq moves on, and a merge waiting on them goes. */
export async function settleFlushed(vols: Iterable<string>): Promise<void> {
  for (const v of vols) {
    await recomputeDurableSeqSoon(v);
    const { dispatchMerge } = await import('./commits');
    void dispatchMerge(v).catch((e) => console.warn(`[vol] merge dispatch ${v}: ${e?.message ?? e}`));
  }
}

/** Of a deleted pending row: whether its commit could settle, and the bytes its count gave back (null: it kept the whole count). */
type Ended = { could_settle: boolean | null; freed: number | string | null };
const endedSql = (settles: boolean) => sql`done.provisional_bytes IS NOT NULL AS could_settle,
      ${settles ? sql`(SELECT s.freed FROM settled s WHERE s.commit_id = done.commit_id)` : sql`NULL::bigint`} AS freed`;

/**
 * Commits recorded as able to settle whose last block was reported, and how
 * they ended (this process, for /metrics). One an L2 copy took over is in
 * neither: it stopped being able to settle before that.
 */
export const settledUploads = { settled: 0, keptWhole: 0, freedBytes: 0 };
function countSettled(r: Ended): void {
  if (!r.could_settle) return;
  if (r.freed === null) { settledUploads.keptWhole++; return; }
  settledUploads.settled++;
  settledUploads.freedBytes += Number(r.freed);
}

/**
 * The commit's uploads, counted whole when it was recorded, become what its
 * write uploaded: for the row the statement's `done` deletes, in the same
 * statement. Deleting the commit's last pending row is what proves every one
 * of its blocks is in S3, and it happens once, so a repeated, late or
 * concurrent report finds no row and changes nothing.
 *
 * Only volume_commit_uploads changes, the budgets' number: the bill reads
 * volume_commits.stats (recordSweep). The row keeps its created_at, so a
 * sweep whose cutoff passed it has dropped it from the sum either way. It
 * only ever goes down, so a growth snapshot taken before stays an upper bound.
 */
const settledSql = (commitId: string, storedBytes: number) => sql`, settled AS (
      UPDATE volume_commit_uploads u SET uploaded_bytes = u.uploaded_bytes - done.provisional_bytes + ${storedBytes}::bigint
        FROM done WHERE done.commit_id = ${commitId} AND u.commit_id = done.commit_id
         AND done.provisional_bytes <= u.uploaded_bytes AND done.provisional_bytes > ${storedBytes}::bigint
      RETURNING u.commit_id, done.provisional_bytes - ${storedBytes}::bigint AS freed
    )`;

/**
 * One statement for one report: the legacy rows of these blocks go, a
 * per-commit row whose blocks are all named goes, and every other row naming
 * any of them has them taken out of its arrays. The arrays are recomputed
 * from the row as it is when a concurrent report changed it first, so two
 * reports of one commit never bring back each other's blocks; such a row can
 * end empty (remaining = 0), and the caller deletes it. Answers (volume_id, blocks
 * cleared, for a shrunk row its key and what is left, for a deleted one how
 * its count ended) per row touched.
 */
function flushedSql(owner: string, part: string[], commitId: string | null, scope: { volumeId: string; orgId: string } | null, storedBytes: number | null): SQL {
  const arr = sql`${pgTextArray(part)}::text[]`;
  const which = (t: 'volume_pending_blocks' | 'volume_pending_commits') => {
    const r = sql.raw(t);
    const w: SQL[] = [sql`${r}.host_id = ${owner}`, sql`${r}.lost_at IS NULL`];
    if (commitId) w.push(sql`(${r}.commit_id = ${commitId} OR ${forkCopyOf(commitId, t)})`);
    // A volume.flush_l2 speaks for one volume of one org: the same bytes
    // pending for another org (or volume) of that writer are not its to clear.
    if (scope) w.push(sql`${r}.volume_id = ${scope.volumeId}`, sql`${r}.org_id = ${scope.orgId}`);
    return sql.join(w, sql` AND `);
  };
  return sql`WITH before AS (
      SELECT commit_id, host_id, cardinality(shas) AS n FROM volume_pending_commits
       WHERE ${which('volume_pending_commits')} AND volume_pending_commits.shas && ${arr} AND NOT volume_pending_commits.shas <@ ${arr}
    ), legacy AS (
      DELETE FROM volume_pending_blocks WHERE ${which('volume_pending_blocks')} AND volume_pending_blocks.sha = ANY(${arr})
      RETURNING volume_id
    ), done AS (
      DELETE FROM volume_pending_commits WHERE ${which('volume_pending_commits')} AND volume_pending_commits.shas <@ ${arr}
      RETURNING commit_id, host_id, volume_id, cardinality(shas) AS n, provisional_bytes
    ), part AS (
      UPDATE volume_pending_commits SET
        nodes = CASE WHEN volume_pending_commits.nodes IS NULL THEN NULL ELSE
          (SELECT array_agg(u.node ORDER BY u.o) FROM unnest(volume_pending_commits.shas, volume_pending_commits.nodes) WITH ORDINALITY AS u(sha, node, o) WHERE u.sha <> ALL(${arr})) END,
        shas = (SELECT COALESCE(array_agg(u.sha ORDER BY u.o), '{}') FROM unnest(volume_pending_commits.shas) WITH ORDINALITY AS u(sha, o) WHERE u.sha <> ALL(${arr}))
       WHERE ${which('volume_pending_commits')} AND volume_pending_commits.shas && ${arr}
         AND (volume_pending_commits.commit_id, volume_pending_commits.host_id) NOT IN (SELECT commit_id, host_id FROM done)
      RETURNING commit_id, host_id, volume_id, cardinality(shas) AS n
    )${commitId !== null && storedBytes !== null ? settledSql(commitId, storedBytes) : sql``}
    SELECT volume_id, 1 AS n, NULL::text AS commit_id, NULL::text AS host_id, NULL::int AS remaining, NULL::boolean AS could_settle, NULL::bigint AS freed FROM legacy
    UNION ALL SELECT volume_id, n, NULL, NULL, NULL, ${endedSql(commitId !== null && storedBytes !== null)} FROM done
    UNION ALL SELECT part.volume_id, GREATEST(COALESCE(before.n, 0) - part.n, 0), part.commit_id, part.host_id, part.n, NULL, NULL FROM part
      LEFT JOIN before ON before.commit_id = part.commit_id AND before.host_id = part.host_id`;
}

/** S3 checks in flight at once (confirmInS3). */
const CONFIRM_PARALLEL = 32;
const s3Key = (org: string, sha: string, chunked: boolean) => `${org}\n${sha}\n${chunked ? 2 : 1}`;

/**
 * Which (org, sha, format) copies are in S3: a whole block under the org's
 * prefix, or for a chunked volume its recipe. Each distinct one is checked
 * once, CONFIRM_PARALLEL at a time, at most `max` of them (the rest count as
 * not found). A check that errs counts as not found. Null when S3 is not
 * configured.
 */
async function confirmInS3(items: Array<{ org: string; sha: string; chunked: boolean }>,
  stat?: (key: string) => Promise<unknown | null>, max = Infinity): Promise<Set<string> | null> {
  const { volS3, statObject, objKey } = await import('./s3');
  const s3 = volS3();
  if (!s3) return null;
  const look = stat ?? ((key: string) => statObject(s3, key));
  const todo = new Map<string, { org: string; sha: string; chunked: boolean }>();
  for (const it of items) {
    if (todo.size >= max) break;
    todo.set(s3Key(it.org, it.sha, it.chunked), it);
  }
  const queue = [...todo];
  const found = new Set<string>();
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [k, { org, sha, chunked }] = next;
      const hit = await look(objKey(s3.cfg, org, 'blocks', sha)).catch(() => null)
        ?? (chunked ? await look(objKey(s3.cfg, org, 'recipes', sha)).catch(() => null) : null);
      if (hit) found.add(k);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONFIRM_PARALLEL, queue.length) }, worker));
  return found;
}

/** Most S3 HEADs one commit-less report spends; the rest is left to healStalePending. */
const UNSCOPED_FLUSH_HEADS = 4096;

/**
 * A writer's report that names no commit (its vold lost track of it). The
 * same bytes can be pending from this host for several orgs, and the report
 * does not say which org's copy it stored, so no row is cleared on the host's
 * word alone: each (org, sha) is checked by HEAD under that org's prefix (a
 * whole block, or a recipe for a chunked volume) and only the rows of orgs
 * whose copy exists go, scoped to their volume. A row not confirmed (S3
 * unreachable, past the HEAD budget) stays for healStalePending.
 */
export async function blocksFlushedUnscoped(hostId: string, shas: string[], stat?: (key: string) => Promise<unknown | null>, settle?: Set<string>): Promise<number> {
  if (!shas.length) return 0;
  const rows: Array<{ org_id: string; volume_id: string; sha: string; chunked: boolean }> = [];
  for (let i = 0; i < shas.length; i += 5000) {
    const part = shas.slice(i, i + 5000);
    rows.push(...await db.execute(sql`
      SELECT DISTINCT p.org_id, p.volume_id, p.sha, COALESCE(v.vol_format, 1) >= 2 AS chunked
        FROM ${PENDING_ROWS} p LEFT JOIN volumes v ON v.id = p.volume_id
       WHERE p.host_id = ${hostId} AND p.lost_at IS NULL
         AND p.sha = ANY(${pgTextArray(part)}::text[])
    `) as any[]);
  }
  if (!rows.length) return 0;
  // One answer per (org, sha, format): every volume of that org shares the copy.
  const found = await confirmInS3(rows.map((r) => ({ org: r.org_id, sha: r.sha, chunked: !!r.chunked })), stat, UNSCOPED_FLUSH_HEADS);
  if (!found) return 0;
  const groups = new Map<string, { volumeId: string; orgId: string; shas: string[] }>();
  for (const r of rows) {
    if (!found.has(s3Key(r.org_id, r.sha, !!r.chunked))) continue;
    const k = `${r.org_id}\n${r.volume_id}`;
    const g = groups.get(k) ?? { volumeId: r.volume_id, orgId: r.org_id, shas: [] };
    g.shas.push(r.sha);
    groups.set(k, g);
  }
  let n = 0;
  for (const g of groups.values()) n += await blocksFlushed(hostId, g.shas, null, null, { volumeId: g.volumeId, orgId: g.orgId }, settle);
  return n;
}

/**
 * The merge gate, per job: for each pending job of the volume whose side
 * commit still has blocks only on its writer and L2, the time until it merges
 * anyway (then the gateway reads through L2). A job absent from the map need
 * not wait.
 *
 * Per job, not per volume: the gate used to hold every pending job until the
 * oldest one with blocks in flight was MERGE_PENDING_WAIT_MS old, and under a
 * steady stream of fast-acked commits there is nearly always a young one, so
 * nearly every batch waited out most of the 5 s. The batch now goes up to the
 * first job that must still wait (selectMergeBatch stops there, as it stops
 * at a job backing off), so FIFO holds and the later commit still wins.
 */
export async function pendingBlockWaits(volumeId: string, now = Date.now(), ex: Tx = db, throughL2 = true): Promise<Map<string, number>> {
  const rows = await ex.execute(sql`
    SELECT j.id, c.created_at FROM volume_merge_jobs j
      JOIN volume_commits c ON c.id = j.side_commit_id
     WHERE j.volume_id = ${volumeId} AND j.state = 'pending'
       AND ${commitHasPending(sql`j.side_commit_id`)}
  `) as Array<{ id: string; created_at: string | Date }>;
  const out = new Map<string, number>();
  for (const r of rows) {
    const until = pendingUntil(r.created_at, throughL2, now);
    if (until > now) out.set(r.id, until);
  }
  return out;
}

/**
 * The gate of the FIFO's first pending job alone (pendingBlockWaits): when
 * its side commit still has blocks only on its writer and L2, the time until
 * it merges anyway, else null. Nothing can be sent before then; the jobs
 * behind it never overtake it.
 */
export async function mergeWaitUntil(volumeId: string, now = Date.now(), throughL2 = true): Promise<number | null> {
  const [r] = await db.execute(sql`
    SELECT c.created_at FROM (
      SELECT side_commit_id FROM volume_merge_jobs WHERE volume_id = ${volumeId} AND state = 'pending' ORDER BY seq LIMIT 1) j
      JOIN volume_commits c ON c.id = j.side_commit_id
     WHERE ${commitHasPending(sql`j.side_commit_id`)}
  `) as Array<{ created_at: string | Date }>;
  if (!r) return null;
  const until = pendingUntil(r.created_at, throughL2, now);
  return until > now ? until : null;
}

// ── the reconciler (every few seconds on the leader) ──────────────────────

/** The fleet's newest heartbeat younger than this: beats are being received. */
const BEATS_FRESH_S = 20;
/** Since when this process has seen beats received on every check (null: not now). */
let beatsFlowingSince: number | null = null;
let beatsCheckedAt = 0;
/** A gap between checks this long (a stall, a spell not leading) starts the count again. */
const BEATS_RESET_GAP_MS = 5 * 60_000;

/** Whether a stale heartbeat can be read as a silent host (reconcileFastAck). */
async function heartbeatsJudgeable(now: number): Promise<boolean> {
  const [r] = await db.execute(sql`
    SELECT EXTRACT(EPOCH FROM now() - max(last_heartbeat))::float8 AS age FROM hosts WHERE state <> 'gone'
  `) as Array<{ age: number | null }>;
  const fresh = r?.age !== null && r?.age !== undefined && Number(r.age) < BEATS_FRESH_S;
  // The count starts at this process's first check (its start, or its first
  // tick as leader), and again after a check that found no fresh beat or a
  // gap of BEATS_RESET_GAP_MS (this process stalled, or was not leader). Not
  // after an ordinary slow tick: one cycle taking longer than the writer's
  // 30 s must not keep the gate shut through a real writer loss.
  if (!fresh || now - beatsCheckedAt > BEATS_RESET_GAP_MS) beatsFlowingSince = fresh ? now : null;
  else beatsFlowingSince ??= now;
  beatsCheckedAt = now;
  return beatsFlowingSince !== null && now - beatsFlowingSince >= FAST_ACK_SILENT_MS;
}

/** Tests: what this process has seen of the fleet's heartbeats (null: nothing yet). */
export function __setHeartbeatWatch(since: number | null): void { beatsFlowingSince = since; beatsCheckedAt = since === null ? 0 : Date.now(); }

/**
 * Pending blocks of a writer that went silent: copy them from L2 on another
 * vol host that can (vol_v >= VOL_V_INLINE_META, same object store), one
 * command per (volume, writer) in flight at a time.
 */
export async function reconcileFastAck(opts: { now?: number } = {}): Promise<{ dispatched: number }> {
  // A heartbeat older than FAST_ACK_SILENT_MS says the writer is gone only
  // while heartbeats are being received at all: through a control-plane
  // outage or restart every host's last beat ages past it, and a live writer
  // whose blocks the L2 node no longer has would be rewound. Until this
  // process has seen the fleet's beats arrive for that long, only a host
  // that is deleted or gone counts as silent.
  const judged = await heartbeatsJudgeable(opts.now ?? Date.now());
  // Every read here is the reconciler's, on the background client, never the request pool: the
  // groups scan of volume_pending_blocks took 2,350 ms on a request connection on prod
  // (2026-11-09 16:40, '[db.background.slow] … on the request pool, outside any request'), and
  // the statements pipelined behind it waited, then hit the 5 s hedge: 22 Kortix GETs at 5-9.6 s.
  // The command it enqueues is a write and stays where enqueueHostCommand puts it.
  const bg = retentionDb();
  const groups = await bg.execute(sql`
    SELECT b.volume_id, b.org_id, b.host_id, b.l2_node, count(*)::int AS n
      FROM ${PENDING_ROWS} b
      LEFT JOIN hosts h ON h.id = b.host_id
     WHERE b.lost_at IS NULL AND b.created_at < now() - make_interval(secs => ${FAST_ACK_SILENT_MS / 1000})
       AND (h.id IS NULL OR h.state = 'gone' OR (${judged}::boolean AND (h.state = 'lost' OR h.last_heartbeat IS NULL
            OR h.last_heartbeat < now() - make_interval(secs => ${FAST_ACK_SILENT_MS / 1000}))))
     GROUP BY 1, 2, 3, 4 LIMIT 200
  `) as Array<{ volume_id: string; org_id: string; host_id: string; l2_node: string | null; n: number }>;
  let dispatched = 0;
  for (const g of groups) {
    const [busy] = await bg.execute(sql`
      SELECT 1 FROM host_commands WHERE op = 'volume.flush_l2' AND status IN ('pending', 'in_progress') AND finished_at IS NULL
         AND payload->>'volumeId' = ${g.volume_id} AND payload->>'fromHostId' = ${g.host_id}
         AND payload->>'l2Node' IS NOT DISTINCT FROM ${g.l2_node} LIMIT 1
    `) as any[];
    if (busy) continue;
    const [vol] = await bg.select({ fp: volumes.storageConfigFingerprint }).from(volumes).where(eq(volumes.id, g.volume_id)).limit(1);
    if (!vol) continue;
    // The copy must come from the writer's own L2 ring: a host with the
    // regional cache on, in the writer's region (the host's own node list is
    // checked on the host, which fails the command retryably if the node is
    // not in it).
    const [target] = await bg.execute(sql`
      SELECT id FROM hosts WHERE state = 'ready' AND vol_v >= ${VOL_V_INLINE_META} AND id <> ${g.host_id}
         AND last_heartbeat > now() - interval '30 seconds'
         AND regional_cache_enabled
         AND region IS NOT DISTINCT FROM (SELECT region FROM hosts WHERE id = ${g.host_id})
         AND (${vol.fp}::text IS NULL OR vol_config_fingerprint = ${vol.fp})
       ORDER BY random() LIMIT 1
    `) as Array<{ id: string }>;
    if (!target) continue; // vol_fast_ack_pending_age pages if this lasts
    // Another host is about to store this writer's blocks whole, which the
    // writer's own figure would not count: its commits keep the whole count
    // (settledSql). Before the read below, so a commit that settled first is
    // no longer pending there and nothing of it is copied.
    await bg.execute(sql`UPDATE volume_pending_commits SET provisional_bytes = NULL
      WHERE host_id = ${g.host_id} AND org_id = ${g.org_id} AND lost_at IS NULL AND provisional_bytes IS NOT NULL`);
    const rows = await blocksToCopy(g);
    if (!rows.length) continue; // the writer came back and reported them
    const { s3PrefixFor } = await import('./mounts');
    await enqueueHostCommand({
      hostId: target.id, sandboxId: null, op: 'volume.flush_l2',
      payload: { volumeId: g.volume_id, orgId: g.org_id, fromHostId: g.host_id, l2Node: g.l2_node, s3Prefix: s3PrefixFor(g.org_id), blocks: rows.map((r) => r.sha) },
    });
    wakeHost(target.id);
    dispatched++;
  }
  return { dispatched };
}

/**
 * The pending blocks of a silent writer that another host may store whole:
 * none of a commit that may still settle (one the writer landed just now).
 */
export async function blocksToCopy(g: { volume_id: string; host_id: string; l2_node: string | null }): Promise<Array<{ sha: string }>> {
  return await retentionDb().execute(sql`
    SELECT DISTINCT b.sha FROM ${PENDING_ROWS} b
     WHERE b.volume_id = ${g.volume_id} AND b.host_id = ${g.host_id} AND b.lost_at IS NULL AND b.l2_node IS NOT DISTINCT FROM ${g.l2_node}
       AND NOT EXISTS (SELECT 1 FROM volume_pending_commits c WHERE c.commit_id = b.commit_id AND c.host_id = b.host_id AND c.provisional_bytes IS NOT NULL)
     LIMIT ${FLUSH_L2_BATCH}`) as Array<{ sha: string }>;
}

/**
 * volume.flush_l2 finished. Result `{flushed: [sha], missing: [sha]}`:
 * flushed rows go; a missing block (on neither the writer, which is gone,
 * nor the L2 node) is lost, and the volume is rewound. A command that failed
 * without naming missing blocks (the L2 node unreachable) changes nothing:
 * the next reconciler tick sends another.
 */
export async function onFlushL2Complete(cmd: { id: string; hostId: string; payload: unknown }, status: 'done' | 'failed', result: any): Promise<void> {
  const p = (cmd.payload ?? {}) as { volumeId?: string; orgId?: string; fromHostId?: string; blocks?: unknown[] };
  if (!p.volumeId || !p.orgId || !p.fromHostId) return;
  // Only the blocks this command asked for count, whatever the host answered.
  const asked = new Set((p.blocks ?? []).map((b: any) => (typeof b === 'string' ? b : b?.sha)));
  const sha = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x) && asked.has(x);
  const flushed = Array.isArray(result?.flushed) ? result.flushed.filter(sha) : [];
  const missing = Array.isArray(result?.missing) ? result.missing.filter(sha) : [];
  if (flushed.length) await blocksFlushed(cmd.hostId, flushed, null, p.fromHostId, { volumeId: p.volumeId, orgId: p.orgId });
  if (missing.length) await fastAckLost(p.volumeId, p.fromHostId, missing);
  else if (status === 'failed') console.warn(`[vol] volume.flush_l2 ${cmd.id} for ${p.volumeId} failed without naming lost blocks; retried`);
}

/**
 * Blocks a fast ack promised are gone from both copies. Park any unmerged
 * side commit that needed them, rewind the head to the newest commit below
 * the first one that needed them, mark the writer's mounts on that volume
 * lost (their devices hold a head that no longer exists), and mark the rows
 * lost: all in ONE transaction, which is what claims the loss. The claim
 * used to be its own statement before a rewind of separate statements, given
 * back only if the rewind threw in this process: a control plane that died
 * or was deployed in between left the rows lost with the head never rewound,
 * and every later report found nothing left to claim. Now a rewind that does
 * not finish (S3 down, a refusal, a crash) leaves the rows pending, and the
 * next reconciler tick finds them missing again and retries it.
 */
export async function fastAckLost(volumeId: string, fromHostId: string, missing: string[]): Promise<{ rewoundTo: string | null }> {
  const rows = await db.execute(sql`
    SELECT DISTINCT commit_id FROM ${PENDING_ROWS}
     WHERE volume_id = ${volumeId} AND host_id = ${fromHostId} AND lost_at IS NULL AND sha = ANY(${pgTextArray(missing)}::text[])`) as Array<{ commit_id: string }>;
  const asked = rows.map((l) => l.commit_id);
  if (!asked.length) return { rewoundTo: null };
  for (let attempt = 0; ; attempt++) {
    // The restore commit's files are copied from the planned target first,
    // outside the transaction (S3 is slow and can be down; no lock is held
    // across it). The transaction plans again under the volume lock and uses
    // the copy only for the same target; if the head moved meanwhile, it
    // rolls back and the whole thing is planned again.
    const plan = await planRewind(db, volumeId, asked);
    const svc = await import('./service');
    const prepared = plan.target && plan.vol
      ? { targetId: plan.target.id, commitId: await svc.prepareRestore(plan.vol, plan.target) }
      : null;
    // Whether the transaction's own work threw: then no COMMIT was ever sent
    // and the copy is known to be unused. An error anywhere else (the COMMIT
    // itself, its answer lost with the connection) may leave the restore
    // landed, its row not visible yet: its files are then never touched, an
    // orphan costs only storage.
    let rolledBack = false;
    try {
      const out = await db.transaction(async (tx: Tx) => {
        try { return await claimAndRewind(tx, volumeId, fromHostId, asked, prepared); } catch (e) { rolledBack = true; throw e; }
      });
      if (!out) return { rewoundTo: null };
      if (out.restore) (await import('./service')).restored(out.restore);
      for (const m of out.mounts) notifyVol(mountKey(m.id));
      notifyVol(headKey(volumeId));
      if (out.rewoundTo) {
        console.error(`[vol] ALERT fast-acked commit(s) ${out.commitIds.join(',')} of ${volumeId} lost with host ${fromHostId} and L2; head rewound to ${out.rewoundTo} as ${out.restore?.id}`);
      }
      captureMessage('volume fast-acked commit lost', 'error', {
        alertKey: 'vol_fast_ack_lost', volumeId, hostId: fromHostId, commits: out.commitIds.slice(0, 20), blocks: out.lostRows, rewoundTo: out.rewoundTo,
      });
      return { rewoundTo: out.rewoundTo };
    } catch (e) {
      // The copied restore never became a commit: its files go, so a rewind
      // retried tick after tick leaves no trail of copies behind.
      if (rolledBack && prepared && plan.vol) await svc.discardPreparedRestore(plan.vol, prepared.commitId);
      if (e instanceof Replan && attempt < 2) continue;
      throw e;
    }
  }
}

/** The head moved between the plan and the transaction: the copied restore is for another target. */
class Replan extends Error {}

type CommitRow = typeof volumeCommits.$inferSelect;
type RewindPlan = { vol: typeof volumes.$inferSelect | null; target: CommitRow | null; commits: CommitRow[]; jobs: Array<typeof volumeMergeJobs.$inferSelect> };

/**
 * Where a loss of these commits rewinds the head to: the newest on-head
 * commit below the lowest head seq that needed them (their own, or the merge
 * that folded a side commit in), when the head is at or past it.
 */
async function planRewind(ex: Tx, volumeId: string, commitIds: string[]): Promise<RewindPlan> {
  const commits: CommitRow[] = await ex.select().from(volumeCommits).where(inArray(volumeCommits.id, commitIds));
  const jobs: RewindPlan['jobs'] = await ex.select().from(volumeMergeJobs).where(inArray(volumeMergeJobs.sideCommitId, commitIds));
  const seqs: number[] = [];
  for (const c of commits) {
    if (c.seq !== null) { seqs.push(Number(c.seq)); continue; }
    const job = jobs.find((j) => j.sideCommitId === c.id);
    if (job?.state === 'done' && job.resultCommitId) {
      const [m] = await ex.select({ seq: volumeCommits.seq }).from(volumeCommits).where(eq(volumeCommits.id, job.resultCommitId)).limit(1);
      if (m?.seq !== null && m?.seq !== undefined) seqs.push(Number(m.seq));
    }
  }
  const [vol] = await ex.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1);
  if (!vol || vol.deletedAt || !seqs.length) return { vol: vol ?? null, target: null, commits, jobs };
  const bad = Math.min(...seqs);
  const [target] = await ex.select().from(volumeCommits)
    .where(and(eq(volumeCommits.volumeId, volumeId), eq(volumeCommits.onHead, true), sql`${volumeCommits.seq} < ${bad}`, isNull(volumeCommits.purgedAt)))
    .orderBy(sql`${volumeCommits.seq} DESC`).limit(1);
  return { vol, target: target && Number(vol.commitSeq) >= bad ? target : null, commits, jobs };
}

/**
 * The claim and the rewind, in the caller's transaction. The volume row lock
 * first (every head mover's), then the claim: every pending row of those
 * commits is marked lost at one instant, and only the transaction that marked
 * some rewinds. A second report for the same commits (another command,
 * another node's group, a retried completion) finds nothing left and rewinds
 * nothing, so commits acknowledged after the first rewind are never thrown
 * away by a later one.
 */
async function claimAndRewind(tx: Tx, volumeId: string, fromHostId: string, asked: string[], prepared: { targetId: string; commitId: string } | null) {
  await tx.execute(sql`SELECT 1 FROM volumes WHERE id = ${volumeId} FOR UPDATE`);
  const ids = sql`${pgTextArray(asked)}::text[]`;
  const claimed = await tx.execute(sql`
    WITH legacy AS (
      UPDATE volume_pending_blocks SET lost_at = now()
       WHERE volume_id = ${volumeId} AND commit_id = ANY(${ids}) AND lost_at IS NULL
      RETURNING commit_id, 1 AS n
    ), sets AS (
      UPDATE volume_pending_commits SET lost_at = now()
       WHERE volume_id = ${volumeId} AND commit_id = ANY(${ids}) AND lost_at IS NULL AND cardinality(shas) > 0
      RETURNING commit_id, cardinality(shas) AS n
    )
    SELECT commit_id, n FROM legacy UNION ALL SELECT commit_id, n FROM sets`) as Array<{ commit_id: string; n: number }>;
  const commitIds = [...new Set(claimed.map((c) => c.commit_id))];
  if (!commitIds.length) return null;
  const { vol, target, commits, jobs } = await planRewind(tx, volumeId, commitIds);
  for (const c of commits) {
    const job = c.seq === null ? jobs.find((j) => j.sideCommitId === c.id) : undefined;
    if (job && job.state !== 'done' && job.state !== 'failed') {
      // Never merged: it cannot be, its blocks are gone. Parked and marked
      // superseded so it neither pins nor pages as a merge failure; the
      // fast-ack alert is the page.
      await tx.update(volumeMergeJobs).set({ state: 'failed', error: 'fast-acked blocks lost with the writer and the L2 node', finishedAt: new Date(), supersededAt: new Date(), commandId: null })
        .where(and(eq(volumeMergeJobs.id, job.id), inArray(volumeMergeJobs.state, ['pending', 'running'])));
    }
  }
  if (target && vol && (!prepared || prepared.targetId !== target.id)) throw new Replan('the rewind target moved');
  // The writer's mounts hold a head that no longer exists; so does any other
  // mount whose base (or mounted commit) was made from the lost commits on:
  // their next commit would bring the lost blocks' references back. Marked
  // BEFORE the restore: the writer's root disk or exclusive mount is still
  // live here, and the restore's guard (assertRootRestorable) used to refuse
  // the rewind under it, so the transaction rolled back on every tick, the
  // loss never paged, and a sandbox restarted elsewhere stacked commits on a
  // head naming a block in no store.
  // A rewind also ends every live root or exclusive mount of the volume,
  // wherever it runs: a sole writer commits only on the head it holds
  // (commits.ts checkRootWriter), so after the head moves under it each of
  // its commits would be refused while it still read as mounted.
  const lostFrom = new Date(Math.min(...commits.map((c) => new Date(c.createdAt as any).getTime())));
  const rewinding = !!(target && vol);
  const mounts: Array<{ id: string }> = await tx.update(volumeMounts).set({ state: 'lost', error: 'a fast-acked commit was lost with its writer and the L2 node', updatedAt: new Date() })
    .where(and(eq(volumeMounts.volumeId, volumeId), isNull(volumeMounts.unmountedAt),
      sql`${volumeMounts.state} NOT IN ('lost','failed','unmounted')`,
      sql`(${volumeMounts.hostId} = ${fromHostId} OR EXISTS (
        SELECT 1 FROM volume_commits c WHERE c.id IN (${volumeMounts.baseCommitId}, ${volumeMounts.mountedCommitId})
           AND c.created_at >= ${lostFrom.toISOString()}::timestamptz)
        OR (${rewinding}::boolean AND (${volumeMounts.mountPath} = '/' OR ${volumeMounts.exclusive})))`))
    .returning({ id: volumeMounts.id });
  let restore: CommitRow | null = null;
  if (target && vol) {
    // The system's rewind is not a user's restore: it is not refused by a
    // live single-writer mount (the ones just marked lost, or any other).
    restore = await (await import('./service')).appendRestore(tx, vol, target, prepared!.commitId, { kind: 'system', id: null }, { rewind: true });
  }
  await recomputeDurableSeq(volumeId, tx);
  return { rewoundTo: restore ? target!.id : null, restore, mounts, commitIds, lostRows: claimed.reduce((a, c) => a + Number(c.n), 0) };
}

/** A pending row this old is checked against S3 directly (see healStalePending). */
const FAST_ACK_HEAL_AFTER_MS = 120_000;

/**
 * Pending rows whose block is in S3 already: the writer's flushed report was
 * lost (it crashed between its PUT and the report, or reported before the
 * commit recorded the row). Checked by HEAD, a bounded batch per tick; the
 * rows go the way a report would take them.
 */
export async function healStalePending(stat?: (key: string) => Promise<unknown | null>): Promise<number> {
  // A block of a chunked volume (format 2) lands as a recipe when its chunk
  // write ends, not as a whole block: the HEAD looks for either.
  //
  // Per (org, volume): a HEAD of one org's copy says nothing of another org's
  // (each stores the block under its own prefix), so only the rows of the org
  // and volume whose copy was found go. Clearing by host and sha alone took
  // another org's row for the same bytes (a shared template or zero block)
  // with it, and that org's durable_seq and sweep live set moved on a block it
  // never stored.
  const rows = await db.execute(sql`
    SELECT p.org_id, p.volume_id, p.sha, p.host_id, COALESCE(v.vol_format, 1) >= 2 AS chunked
      FROM ${PENDING_ROWS} p LEFT JOIN volumes v ON v.id = p.volume_id
     WHERE p.lost_at IS NULL AND p.created_at < now() - make_interval(secs => ${FAST_ACK_HEAL_AFTER_MS / 1000})
     GROUP BY p.org_id, p.volume_id, p.sha, p.host_id, v.vol_format
     ORDER BY p.org_id, p.sha LIMIT 200
  `) as Array<{ org_id: string; volume_id: string; sha: string; host_id: string; chunked: boolean }>;
  if (!rows.length) return 0;
  // One check per (org, sha, format), however many volumes or writers hold
  // it, CONFIRM_PARALLEL at a time: the tick this runs in also gates the
  // writer-loss reconcile, and must stay short.
  const found = await confirmInS3(rows.map((r) => ({ org: r.org_id, sha: r.sha, chunked: !!r.chunked })), stat);
  if (!found) return 0;
  const groups = new Map<string, { host: string; volumeId: string; orgId: string; shas: string[] }>();
  for (const r of rows) {
    if (!found.has(s3Key(r.org_id, r.sha, !!r.chunked))) continue;
    const k = `${r.host_id}\n${r.org_id}\n${r.volume_id}`;
    const g = groups.get(k) ?? { host: r.host_id, volumeId: r.volume_id, orgId: r.org_id, shas: [] };
    g.shas.push(r.sha);
    groups.set(k, g);
  }
  let n = 0;
  for (const g of groups.values()) n += await blocksFlushed(g.host, g.shas, null, null, { volumeId: g.volumeId, orgId: g.orgId });
  return n;
}

/** Lost rows are kept a week for the alert and forensics. */
export async function reapLostPendingBlocks(): Promise<void> {
  await db.execute(sql`DELETE FROM volume_pending_blocks WHERE lost_at IS NOT NULL AND lost_at < now() - interval '7 days'`);
  await db.execute(sql`DELETE FROM volume_pending_commits WHERE lost_at IS NOT NULL AND lost_at < now() - interval '7 days'`);
  // Rows a report emptied and did not get to delete (it died in between).
  await db.execute(sql`DELETE FROM volume_pending_commits WHERE cardinality(shas) = 0 AND created_at < now() - interval '10 minutes'`);
}

/** Pending block shas of an org (the sweep's live set). */
export async function pendingBlockShas(orgId: string): Promise<Set<string>> {
  const rows = await db.execute(sql`SELECT sha FROM ${PENDING_ROWS} WHERE org_id = ${orgId} AND lost_at IS NULL`) as Array<{ sha: string }>;
  return new Set(rows.map((r) => r.sha));
}

/** The host's vol capability version (hosts.vol_v), 0 when unknown. */
export async function hostVolV(hostId: string | null | undefined, ex: Tx = db): Promise<number> {
  if (!hostId) return 0;
  const [h] = await ex.select({ v: hosts.volV }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
  return Number(h?.v ?? 0);
}
